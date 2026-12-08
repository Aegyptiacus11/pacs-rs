//! The video stream of a stored instance, read from the store a range at a time
//! ([`pacs_core::video`]): what a rendered video is served from, without the whole file
//! held in memory.

use std::ops::Range;
use std::sync::Arc;

use bytes::Bytes;
use pacs_core::video::{self, VideoLayout, VideoPlan};
use pacs_index::InstanceEntry;

use crate::Archive;

#[derive(Debug, thiserror::Error)]
pub enum VideoError {
    /// The instance's transfer syntax is not a video one.
    #[error("transfer syntax {0} is not a video")]
    NotVideo(String),
    /// Its pixel data is not a video stream as the transfer syntax says.
    #[error("the pixel data is not a video stream: {0}")]
    Unreadable(String),
    #[error(transparent)]
    Store(#[from] pacs_store::Error),
}

impl Archive {
    /// Where the video stream of `entry`'s file is. The layout is kept for the next request
    /// of the same file, as a browser playing a video asks for it in many ranges.
    pub async fn video_layout(
        &self,
        entry: &InstanceEntry,
    ) -> Result<Arc<VideoLayout>, VideoError> {
        let ts = &entry.transfer_syntax_uid;
        if video::codec(ts).is_none() {
            return Err(VideoError::NotVideo(ts.clone()));
        }
        let stamp = (entry.received_ms, entry.size_bytes);
        let known = self
            .video_layouts
            .lock()
            .expect("no holder of the layouts panics")
            .get(&entry.object_key, stamp);
        let layout = match known {
            Some(layout) => layout,
            None => {
                // A store that fails is not remembered: it may answer the next time.
                let layout = self.find_video(entry).await?.map(Arc::new);
                self.video_layouts
                    .lock()
                    .expect("no holder of the layouts panics")
                    .put(&entry.object_key, stamp, layout.clone());
                layout
            }
        };
        layout.ok_or_else(|| {
            VideoError::Unreadable(format!(
                "no fragments of a {ts} stream found in the stored file"
            ))
        })
    }

    async fn find_video(
        &self,
        entry: &InstanceEntry,
    ) -> Result<Option<VideoLayout>, pacs_store::Error> {
        let key = &entry.object_key;
        let Ok(size) = u64::try_from(entry.size_bytes) else {
            return Ok(None);
        };
        let Some((start, at)) = self.pixel_data_start(key, size).await? else {
            return Ok(None);
        };
        let Some(mut plan) = VideoLayout::plan(&entry.transfer_syntax_uid, at, size) else {
            return Ok(None);
        };
        loop {
            let search = match plan {
                VideoPlan::Ready(layout) => return Ok(Some(layout)),
                VideoPlan::Read(search) => search,
            };
            let wanted = search.wants();
            let bytes = if wanted.end <= start.len() as u64 {
                start.slice(wanted.start as usize..wanted.end as usize)
            } else {
                self.store.get_range(key, wanted).await?
            };
            match search.give(&bytes) {
                Some(next) => plan = next,
                None => return Ok(None),
            }
        }
    }

    /// Bytes `range` of `entry`'s stored file, as they are; see [`pacs_store::Store::get_range`].
    pub async fn file_range(
        &self,
        entry: &InstanceEntry,
        range: Range<u64>,
    ) -> Result<Bytes, pacs_store::Error> {
        self.store.get_range(&entry.object_key, range).await
    }
}
