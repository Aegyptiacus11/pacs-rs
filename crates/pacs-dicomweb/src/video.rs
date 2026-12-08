//! A video instance rendered (PS3.18 10.4, Table 8.7.4-1): its stream as it is stored, an
//! MP4 as `video/mp4`, MPEG-2 video as `video/mpeg` ([`pacs_core::video`]). Single part, so
//! a range of it may be asked for (8.6.1.1): one range is answered with 206 Partial
//! Content, as RFC 9110 section 14 has it, and is read from the store alone; a request of
//! several ranges gets the whole stream, which RFC 9110 14.2 allows.

use std::ops::Range;

use axum::body::Body;
use axum::http::header::{
    ACCEPT, ACCEPT_RANGES, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, IF_RANGE, RANGE,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use futures::StreamExt;
use pacs_archive::video::VideoError;
use pacs_core::video::VideoLayout;
use pacs_index::InstanceEntry;

use crate::cache::Validator;
use crate::media::{Accept, MediaType};
use crate::{ApiError, AppState};

/// How much of the stream one read from the store takes at the most.
const CHUNK: u64 = 1 << 20;

/// Whether `accept` takes `media_type`, a video type (PS3.18 8.7.8.1): named, or by
/// `video/*` or `*/*`, with a quality above 0 ([`Accept::parse`] leaves out the others). No
/// Accept header takes it, as this server's other rendered resources answer such a request.
pub(crate) fn accepts(accept: &Accept, media_type: &str) -> bool {
    let Some(ranges) = accept.ranges() else {
        return true;
    };
    ranges.iter().any(|range: &MediaType| {
        range.essence == media_type || range.essence == "video/*" || range.essence == "*/*"
    })
}

/// What a Range header asks of a stream of `len` bytes (RFC 9110 14.1.2, 14.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Asked {
    /// The whole stream: no Range, one this server does not read, or several ranges.
    Whole,
    /// These bytes.
    Part(Range<u64>),
    /// A range that starts past the end: 416.
    Unsatisfiable,
}

pub(crate) fn asked(range: Option<&str>, len: u64) -> Asked {
    let Some(range) = range else {
        return Asked::Whole;
    };
    let Some((unit, set)) = range.split_once('=') else {
        return Asked::Whole;
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") || set.contains(',') {
        return Asked::Whole;
    }
    let Some((first, last)) = set.trim().split_once('-') else {
        return Asked::Whole;
    };
    let number = |s: &str| {
        (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse::<u64>().ok())
            .flatten()
    };
    match (first.trim(), last.trim()) {
        // the last bytes of the stream
        ("", suffix) => match number(suffix) {
            Some(0) => Asked::Unsatisfiable,
            Some(n) if len > 0 => Asked::Part(len.saturating_sub(n)..len),
            Some(_) => Asked::Unsatisfiable,
            None => Asked::Whole,
        },
        (first, last) => {
            let Some(first) = number(first) else {
                return Asked::Whole;
            };
            let end = match last {
                "" => len,
                last => match number(last) {
                    Some(last) if last >= first => last.saturating_add(1).min(len),
                    // not a valid range: ignored
                    _ => return Asked::Whole,
                },
            };
            if first >= len {
                Asked::Unsatisfiable
            } else {
                Asked::Part(first..end)
            }
        }
    }
}

/// The stored stream of `entry`, rendered.
pub(crate) async fn rendered(
    state: AppState,
    headers: &HeaderMap,
    entry: InstanceEntry,
) -> Result<Response, ApiError> {
    let layout = state
        .archive
        .video_layout(&entry)
        .await
        .map_err(|e| match e {
            VideoError::Store(e) => ApiError::internal(e),
            // what cannot be rendered of this instance
            e => ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()),
        })?;
    let Some(media_type) = layout.media_type() else {
        return Err(ApiError::not_acceptable(format!(
            "the video is stored as {:?} in {:?}, which this server does not render; \
             retrieve the instance itself",
            layout.codec(),
            layout.container()
        )));
    };
    let accept = Accept::parse(headers.get(ACCEPT).and_then(|h| h.to_str().ok()));
    if !accepts(&accept, media_type) {
        return Err(ApiError::not_acceptable(format!(
            "this video is rendered as {media_type} only"
        )));
    }
    // One representation whatever the Accept header: the tag is of the stored file alone,
    // so that a browser's If-Range matches whichever Accept it sent first.
    let validator = Validator::for_entries(
        &HeaderMap::new(),
        std::slice::from_ref(&entry),
        "rendered video",
        !state.archive.overwrites(),
    )
    .strong();
    if validator.matches(headers) {
        return Ok(validator.not_modified());
    }
    let len = layout.len();
    // A Range for another copy of the stream than this one is ignored (RFC 9110 13.1.5);
    // only an entity tag is compared, as no Last-Modified is sent.
    let same = headers
        .get(IF_RANGE)
        .is_none_or(|tag| tag.to_str().is_ok_and(|tag| tag.trim() == validator.etag()));
    let range = headers.get(RANGE).and_then(|h| h.to_str().ok());
    let asked = if same {
        asked(range, len)
    } else {
        Asked::Whole
    };
    let (status, bytes) = match asked {
        Asked::Whole => (StatusCode::OK, 0..len),
        Asked::Part(bytes) => (StatusCode::PARTIAL_CONTENT, bytes),
        Asked::Unsatisfiable => {
            let mut response = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            let unsatisfied = HeaderValue::from_str(&format!("bytes */{len}")).expect("digits");
            response.headers_mut().insert(CONTENT_RANGE, unsatisfied);
            return Ok(response);
        }
    };
    let body = Body::from_stream(stream(state, entry, &layout, bytes.clone()));
    let mut response = (status, body).into_response();
    validator.apply(&mut response);
    let set = response.headers_mut();
    set.insert(CONTENT_TYPE, HeaderValue::from_static(media_type));
    set.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    set.insert(CONTENT_LENGTH, HeaderValue::from(bytes.end - bytes.start));
    if status == StatusCode::PARTIAL_CONTENT {
        let content_range = format!("bytes {}-{}/{len}", bytes.start, bytes.end - 1);
        set.insert(
            CONTENT_RANGE,
            HeaderValue::from_str(&content_range).expect("digits"),
        );
    }
    Ok(response)
}

/// Bytes `range` of the stream, read from the store [`CHUNK`] at a time.
fn stream(
    state: AppState,
    entry: InstanceEntry,
    layout: &VideoLayout,
    range: Range<u64>,
) -> impl futures::Stream<Item = Result<bytes::Bytes, pacs_store::Error>> + use<> {
    let chunks: Vec<Range<u64>> = layout
        .file_ranges(range)
        .into_iter()
        .flat_map(|r| {
            (r.start..r.end)
                .step_by(CHUNK as usize)
                .map(move |from| from..(from + CHUNK).min(r.end))
        })
        .collect();
    futures::stream::iter(chunks).then(move |chunk| {
        let (state, entry) = (state.clone(), entry.clone());
        async move {
            let read = state.archive.file_range(&entry, chunk).await;
            if let Err(e) = &read {
                // the status is sent already: the connection is cut, and this says why
                tracing::warn!(sop_instance_uid = entry.sop_instance_uid, error = %e, "a video stopped: the store failed");
            }
            read
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_range_header_is_read_as_rfc_9110_has_it() {
        let len = 1000;
        assert_eq!(asked(None, len), Asked::Whole);
        assert_eq!(asked(Some("bytes=0-499"), len), Asked::Part(0..500));
        assert_eq!(asked(Some("bytes=500-"), len), Asked::Part(500..1000));
        assert_eq!(asked(Some("bytes=900-5000"), len), Asked::Part(900..1000));
        assert_eq!(asked(Some("bytes=-100"), len), Asked::Part(900..1000));
        assert_eq!(asked(Some("bytes=-5000"), len), Asked::Part(0..1000));
        assert_eq!(asked(Some("BYTES = 0-0"), len), Asked::Part(0..1));
        // past the end, or nothing at the end
        assert_eq!(asked(Some("bytes=1000-"), len), Asked::Unsatisfiable);
        assert_eq!(asked(Some("bytes=-0"), len), Asked::Unsatisfiable);
        // several ranges: the whole stream
        assert_eq!(asked(Some("bytes=0-1, 5-9"), len), Asked::Whole);
        // not ranges this server reads: ignored
        assert_eq!(asked(Some("bytes=9-5"), len), Asked::Whole);
        assert_eq!(asked(Some("items=0-5"), len), Asked::Whole);
        assert_eq!(asked(Some("bytes=a-5"), len), Asked::Whole);
        assert_eq!(asked(Some("bytes=+1-5"), len), Asked::Whole);
        assert_eq!(asked(Some("bytes"), len), Asked::Whole);
    }

    #[test]
    fn the_accept_header_takes_the_video_type_by_name_or_wildcard() {
        let accept = |h: &str| Accept::parse(Some(h));
        assert!(accepts(&accept("video/mp4"), "video/mp4"));
        assert!(accepts(&accept("video/*"), "video/mp4"));
        assert!(accepts(&accept("*/*"), "video/mp4"));
        assert!(accepts(&Accept::parse(None), "video/mp4"));
        // what a browser's video element sends
        assert!(accepts(
            &accept(
                "video/webm,video/ogg,video/*;q=0.9,application/ogg;q=0.7,audio/*;q=0.6,*/*;q=0.5"
            ),
            "video/mp4"
        ));
        assert!(!accepts(&accept("image/*"), "video/mp4"));
        assert!(!accepts(&accept("image/jpeg, video/mpeg"), "video/mp4"));
        assert!(!accepts(&accept("video/mp4;q=0"), "video/mp4"));
    }
}
