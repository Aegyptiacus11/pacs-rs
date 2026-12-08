//! The stream of a real video file, found where it is and joined as pydicom joins it, and
//! altered copies of the file refused. The file is a horse's eye filmed by an ESCAPE
//! CX-PRIME (Freie Universität Berlin), from OHIF's test data: H.264 BD-compatible High
//! Profile / Level 4.1, 1920 x 1080, 3360 frames, one fragment holding an MP4. It is 47 MB,
//! so it is fetched, not kept here: `scripts/fetch-video-sample.sh` downloads it and checks
//! its digest, and `PACS_TEST_VIDEO` names it. The tests run when it is set.

use std::ops::Range;

use pacs_core::Instance;
use pacs_core::video::{Codec, Container, VideoLayout, VideoPlan, codec};
use pacs_core::wire::{PixelDataSearch, pixel_data_at};
use sha2::{Digest, Sha256};

const H264_BD: &str = "1.2.840.10008.1.2.4.103";

/// What pydicom finds in the file: the fragments joined.
const STREAM_LEN: u64 = 47_363_258;
const STREAM_SHA256: &str = "2f4b81a73729dde88f237c14ede052aad064078af6fe9757e310fc6676eff6b1";

fn video() -> Option<Vec<u8>> {
    let Ok(path) = std::env::var("PACS_TEST_VIDEO") else {
        eprintln!("PACS_TEST_VIDEO not set (scripts/fetch-video-sample.sh); skipping");
        return None;
    };
    Some(std::fs::read(&path).unwrap_or_else(|e| panic!("PACS_TEST_VIDEO names {path:?}: {e}")))
}

fn joined(file: &[u8], ranges: &[Range<u64>]) -> Vec<u8> {
    ranges
        .iter()
        .flat_map(|r| &file[r.start as usize..r.end as usize])
        .copied()
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The layout of `file` found by the search reading `block` bytes at a time.
fn search_in_blocks(file: &[u8], block: u64) -> Option<VideoLayout> {
    let PixelDataSearch::Found(at) = pixel_data_at(file) else {
        return None;
    };
    let mut plan = VideoLayout::plan(H264_BD, at, file.len() as u64)?;
    loop {
        let search = match plan {
            VideoPlan::Ready(layout) => return Some(layout),
            VideoPlan::Read(search) => search.in_blocks_of(block),
        };
        let wanted = search.wants();
        plan = search.give(&file[wanted.start as usize..wanted.end as usize])?;
    }
}

#[test]
fn the_stream_of_a_real_video_is_the_mp4_pydicom_finds() {
    let Some(file) = video() else { return };
    let instance = Instance::from_bytes(&file).unwrap();
    assert_eq!(instance.key.transfer_syntax_uid, H264_BD);
    assert_eq!(codec(&instance.key.transfer_syntax_uid), Some(Codec::H264));

    let layout = VideoLayout::of_file(&file, H264_BD).expect("a layout");
    assert_eq!(layout.container(), Container::Mp4);
    assert_eq!(layout.media_type(), Some("video/mp4"));
    assert_eq!(layout.len(), STREAM_LEN);
    let stream = joined(&file, &layout.file_ranges(0..layout.len()));
    assert_eq!(stream.len() as u64, STREAM_LEN);
    assert_eq!(hex(&Sha256::digest(&stream)), STREAM_SHA256);

    // any range of it is the same bytes of the stream
    for range in [0..12, 1_000..70_000, STREAM_LEN - 84_201..STREAM_LEN] {
        let bytes = joined(&file, &layout.file_ranges(range.clone()));
        assert_eq!(bytes, stream[range.start as usize..range.end as usize]);
    }
    // the same, small fragments passed over a few bytes at a time
    assert_eq!(search_in_blocks(&file, 8), Some(layout.clone()));
    assert_eq!(search_in_blocks(&file, 4096), Some(layout));
}

#[test]
fn an_altered_video_file_has_no_layout() {
    let Some(file) = video() else { return };
    let PixelDataSearch::Found(at) = pixel_data_at(&file) else {
        panic!("no pixel data found");
    };
    // the file cut in its stream: the fragment ends past it
    let cut = &file[..file.len() - 1_000];
    assert_eq!(VideoLayout::of_file(cut, H264_BD), None);
    // the fragment's item tag broken: no item where one is to be
    let mut broken = file.clone();
    let first_fragment = at.value + 8; // after the empty Basic Offset Table
    broken[first_fragment] = 0;
    assert_eq!(VideoLayout::of_file(&broken, H264_BD), None);
    // another transfer syntax named: not a video
    assert_eq!(VideoLayout::of_file(&file, "1.2.840.10008.1.2.4.80"), None);
}
