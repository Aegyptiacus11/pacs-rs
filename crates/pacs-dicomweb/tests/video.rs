//! A real video rendered (PS3.18 10.4, 8.6.1.1, Table 8.7.4-1): its MP4 as stored, whole or
//! a range at a time, and copies of it altered on disk refused as they should be. The file
//! is the one `scripts/fetch-video-sample.sh` fetches (see `pacs-core/tests/video.rs`);
//! `PACS_TEST_VIDEO` names it, and the tests run when it is set.

use std::path::{Path, PathBuf};

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use bytes::Bytes;
use http_body_util::BodyExt;
use pacs_archive::{Archive, Compression};
use pacs_core::Instance;
use pacs_core::wire::{PixelDataSearch, pixel_data_at};
use pacs_dicomweb::{Config, multipart, router};
use pacs_index::Index;
use pacs_store::Store;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tower::ServiceExt;

const H264_BD: &str = "1.2.840.10008.1.2.4.103";
/// What pydicom finds in the file: the fragments joined.
const STREAM_LEN: u64 = 47_363_258;
const STREAM_SHA256: &str = "2f4b81a73729dde88f237c14ede052aad064078af6fe9757e310fc6676eff6b1";
/// What a browser's video element sends.
const BROWSER: &str =
    "video/webm,video/ogg,video/*;q=0.9,application/ogg;q=0.7,audio/*;q=0.6,*/*;q=0.5";

struct Reply {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    body: Bytes,
}

impl Reply {
    fn header(&self, name: &str) -> &str {
        self.headers
            .get(name)
            .map(|h| h.to_str().unwrap())
            .unwrap_or_default()
    }
}

fn video() -> Option<Vec<u8>> {
    let Ok(path) = std::env::var("PACS_TEST_VIDEO") else {
        eprintln!("PACS_TEST_VIDEO not set (scripts/fetch-video-sample.sh); skipping");
        return None;
    };
    Some(std::fs::read(&path).unwrap_or_else(|e| panic!("PACS_TEST_VIDEO names {path:?}: {e}")))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

async fn send(
    app: &Router,
    uri: &str,
    headers: &[(&str, &str)],
    body: Bytes,
    method: &str,
) -> Reply {
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header("host", "pacs.test");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body)).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    Reply {
        status,
        headers,
        body,
    }
}

async fn get(app: &Router, uri: &str, headers: &[(&str, &str)]) -> Reply {
    send(app, uri, headers, Bytes::new(), "GET").await
}

/// An archive on disk in `dir` holding `file`; the path of the stored copy.
async fn stored(dir: &Path, file: &[u8]) -> (Router, PathBuf) {
    let app = router(
        Archive::new(
            Store::local(dir, "").unwrap(),
            Index::in_memory().await.unwrap(),
        )
        .with_compression(Compression::Off),
        Config::default(),
    );
    let boundary = multipart::new_boundary();
    let body = multipart::body(
        &boundary,
        [("application/dicom".to_owned(), Bytes::copy_from_slice(file))],
    );
    let content_type =
        format!(r#"multipart/related; type="application/dicom"; boundary={boundary}"#);
    let reply = send(
        &app,
        "/studies",
        &[("content-type", &content_type)],
        body,
        "POST",
    )
    .await;
    assert_eq!(
        reply.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    let key = Instance::from_bytes(file).unwrap().key;
    let folder = dir
        .join(&key.study_instance_uid)
        .join(&key.series_instance_uid);
    let mut files: Vec<_> = std::fs::read_dir(&folder)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(files.len(), 1, "{files:?}");
    (app, files.remove(0))
}

fn rendered_uri(file: &[u8]) -> String {
    let key = Instance::from_bytes(file).unwrap().key;
    format!(
        "/studies/{}/series/{}/instances/{}/rendered",
        key.study_instance_uid, key.series_instance_uid, key.sop_instance_uid
    )
}

/// Where the stream starts in the file: after the Pixel Data element's head and the empty
/// Basic Offset Table, the head of the one fragment.
fn stream_start(file: &[u8]) -> usize {
    let PixelDataSearch::Found(at) = pixel_data_at(file) else {
        panic!("no pixel data");
    };
    at.value + 8 + 8
}

#[tokio::test]
async fn a_real_video_is_rendered_as_its_mp4_whole_or_by_range() {
    let Some(file) = video() else { return };
    let dir = tempfile::tempdir().unwrap();
    let (app, _) = stored(dir.path(), &file).await;
    let uri = rendered_uri(&file);

    // the instance says how it can be retrieved (PS3.18 10.6.3.3.3)
    let key = Instance::from_bytes(&file).unwrap().key;
    let search = get(
        &app,
        &format!(
            "/studies/{}/series/{}/instances",
            key.study_instance_uid, key.series_instance_uid
        ),
        &[("accept", "application/dicom+json")],
    )
    .await;
    let found: Value = serde_json::from_slice(&search.body).unwrap();
    assert_eq!(found[0]["00083002"]["Value"][0], H264_BD);

    let whole = get(&app, &uri, &[("accept", BROWSER)]).await;
    assert_eq!(whole.status, StatusCode::OK);
    assert_eq!(whole.header("content-type"), "video/mp4");
    assert_eq!(whole.header("accept-ranges"), "bytes");
    assert_eq!(whole.header("content-length"), STREAM_LEN.to_string());
    assert_eq!(whole.body.len() as u64, STREAM_LEN);
    assert_eq!(hex(&Sha256::digest(&whole.body)), STREAM_SHA256);
    let etag = whole.header("etag").to_owned();
    assert!(
        !etag.starts_with("W/"),
        "a strong tag, for If-Range: {etag}"
    );

    let part = |range: &str| {
        let (app, uri) = (app.clone(), uri.clone());
        let range = range.to_owned();
        async move { get(&app, &uri, &[("accept", "video/mp4"), ("range", &range)]).await }
    };
    let head = part("bytes=0-11").await;
    assert_eq!(head.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        head.header("content-range"),
        format!("bytes 0-11/{STREAM_LEN}")
    );
    assert_eq!(head.header("content-length"), "12");
    assert_eq!(&head.body[4..8], b"ftyp");
    assert_eq!(head.body, whole.body.slice(0..12));
    // where a browser finds the moov box: the end of the stream
    let tail = part("bytes=-84201").await;
    assert_eq!(tail.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        tail.header("content-range"),
        format!(
            "bytes {}-{}/{STREAM_LEN}",
            STREAM_LEN - 84_201,
            STREAM_LEN - 1
        )
    );
    assert_eq!(
        tail.body,
        whole.body.slice((STREAM_LEN - 84_201) as usize..)
    );
    let middle = part("bytes=20000000-20999999").await;
    assert_eq!(middle.body, whole.body.slice(20_000_000..21_000_000));
    let open = part(&format!("bytes={}-", STREAM_LEN - 5)).await;
    assert_eq!(open.body, whole.body.slice((STREAM_LEN - 5) as usize..));

    // past the end: 416, and how long the stream is
    let past = part(&format!("bytes={STREAM_LEN}-")).await;
    assert_eq!(past.status, StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        past.header("content-range"),
        format!("bytes */{STREAM_LEN}")
    );
    // several ranges: the whole stream
    let several = part("bytes=0-1,5-9").await;
    assert_eq!(several.status, StatusCode::OK);
    assert_eq!(several.body.len() as u64, STREAM_LEN);

    // a range of the copy the client holds, or of another (RFC 9110 13.1.5)
    let same = get(
        &app,
        &uri,
        &[
            ("accept", "video/mp4"),
            ("range", "bytes=0-11"),
            ("if-range", &etag),
        ],
    )
    .await;
    assert_eq!(same.status, StatusCode::PARTIAL_CONTENT);
    let other = get(
        &app,
        &uri,
        &[
            ("accept", "video/mp4"),
            ("range", "bytes=0-11"),
            ("if-range", "\"0\""),
        ],
    )
    .await;
    assert_eq!(other.status, StatusCode::OK);
    assert_eq!(other.body.len() as u64, STREAM_LEN);
    let held = get(
        &app,
        &uri,
        &[("accept", "video/mp4"), ("if-none-match", &etag)],
    )
    .await;
    assert_eq!(held.status, StatusCode::NOT_MODIFIED);

    // what it cannot be: a picture, or a video changed on the way
    let picture = get(&app, &uri, &[("accept", "image/*")]).await;
    assert_eq!(picture.status, StatusCode::NOT_ACCEPTABLE);
    let other_type = get(&app, &uri, &[("accept", "video/mpeg")]).await;
    assert_eq!(other_type.status, StatusCode::NOT_ACCEPTABLE);
    for parameter in ["window=40,400,linear", "viewport=640,360", "quality=50"] {
        let reply = get(
            &app,
            &format!("{uri}?{parameter}"),
            &[("accept", "video/mp4")],
        )
        .await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{parameter}");
    }
}

#[tokio::test]
async fn a_range_of_a_video_is_read_from_the_store_alone() {
    let Some(file) = video() else { return };
    let dir = tempfile::tempdir().unwrap();
    let (app, path) = stored(dir.path(), &file).await;
    let uri = rendered_uri(&file);
    // the stored copy with nothing left of its stream but its head and bytes 30,000,000 to
    // 30,999,999
    let start = stream_start(&file);
    let kept = start + 30_000_000..start + 31_000_000;
    let mut holed = file.clone();
    // its first bytes kept: they say it is an MP4
    holed[start + 189..kept.start].fill(0);
    holed[kept.end..].fill(0);
    // the layout is read again from what is on disk: its sequence delimiter kept
    let end = file.len() - 8;
    holed[end..].copy_from_slice(&file[end..]);
    std::fs::write(&path, &holed).unwrap();

    let reply = get(
        &app,
        &uri,
        &[
            ("accept", "video/mp4"),
            ("range", "bytes=30000000-30999999"),
        ],
    )
    .await;
    assert_eq!(reply.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(&reply.body[..], &file[kept]);
}

#[tokio::test]
async fn an_altered_video_is_refused_as_the_standard_says() {
    let Some(file) = video() else { return };
    let start = stream_start(&file);

    // H.264 in a transport stream, as PS3.5 8.2.8 allows: not rendered, 406
    // its first packet's sync byte, and the next's, where the MP4's first box was
    let mut transport = file.clone();
    transport[start..start + 189].fill(0);
    transport[start] = 0x47;
    transport[start + 188] = 0x47;
    let dir = tempfile::tempdir().unwrap();
    let (app, _) = stored(dir.path(), &transport).await;
    let reply = get(&app, &rendered_uri(&transport), &[("accept", BROWSER)]).await;
    assert_eq!(reply.status, StatusCode::NOT_ACCEPTABLE);

    // the stored file's fragment no longer an item: not the video its transfer syntax says
    let dir = tempfile::tempdir().unwrap();
    let (app, path) = stored(dir.path(), &file).await;
    let mut broken = file.clone();
    broken[start - 8] = 0;
    std::fs::write(&path, &broken).unwrap();
    let reply = get(&app, &rendered_uri(&file), &[("accept", BROWSER)]).await;
    assert_eq!(reply.status, StatusCode::UNPROCESSABLE_ENTITY);
}
