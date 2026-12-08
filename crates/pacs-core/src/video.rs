//! Video in encapsulated pixel data, served as it is stored.
//!
//! MPEG-2 (PS3.5 8.2.5, 8.2.6), H.264 (8.2.7 to 8.2.9) and HEVC (8.2.10, 8.2.11) keep the
//! whole video stream in the pixel data: one fragment for a non-fragmentable transfer
//! syntax, any number for a fragmentable one, which the recipient joins in order. H.264 and
//! HEVC are in an MPEG-2 Transport Stream or an MP4 container; MPEG-2 in any. The stream is
//! a video file already, so a rendered video (PS3.18 Table 8.7.4-1) is these bytes joined,
//! labelled by what they are: `video/mp4` for MP4, `video/mpeg` for MPEG-2 video. H.264 or
//! HEVC in a transport stream is not served: a browser does not play one, and making an MP4
//! of it is not done here.
//!
//! [`VideoLayout`] is where the fragments of a stored file are, so that any byte range of the
//! stream is read from the store without the rest. It is found from the start of the file
//! ([`crate::wire::pixel_data_at`]) and the heads of the items ([`VideoSearch`]), as
//! [`crate::frames::FrameLayout`] is for frames.

use std::ops::Range;

use crate::wire::PixelDataAt;

/// The coding of a video transfer syntax.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Codec {
    Mpeg2,
    H264,
    Hevc,
}

/// The video coding of transfer syntax `ts` (PS3.6 Table A-1); `None` for one that is not
/// video.
pub fn codec(ts: &str) -> Option<Codec> {
    use dicom_dictionary_std::uids::*;
    Some(match ts {
        // MPEG2 Main Profile / Main Level, / High Level, and their fragmentable forms
        MPEG2MPML | MPEG2MPMLF | MPEG2MPHL | MPEG2MPHLF => Codec::Mpeg2,
        // MPEG-4 AVC/H.264: High Profile / Level 4.1, BD-compatible 4.1, 4.2 for 2D and 3D
        // video, Stereo High 4.2, and their fragmentable forms
        MPEG4HP41 | MPEG4HP41F | MPEG4HP41BD | MPEG4HP41BDF | MPEG4HP422D | MPEG4HP422DF
        | MPEG4HP423D | MPEG4HP423DF | MPEG4HP42STEREO | MPEG4HP42STEREOF => Codec::H264,
        // HEVC/H.265 Main Profile / Level 5.1, Main 10 Profile / Level 5.1
        HEVCMP51 | HEVCM10P51 => Codec::Hevc,
        _ => return None,
    })
}

/// What holds the stream, as its first bytes tell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Container {
    /// ISO/IEC 14496-12 and -14: an `ftyp` box first.
    Mp4,
    /// ISO/IEC 13818-1: packets of 188 bytes, each starting with 0x47.
    TransportStream,
    /// Anything else: an MPEG-2 program or elementary stream, for instance.
    Other,
}

/// How many first bytes of the stream [`container`] looks at, at the most.
pub const HEAD: u64 = 189;

/// The container of a stream that starts with `head` (up to [`HEAD`] bytes).
pub fn container(head: &[u8]) -> Container {
    if head.get(4..8) == Some(b"ftyp") {
        Container::Mp4
    } else if head.first() == Some(&0x47) && head.get(188) == Some(&0x47) {
        Container::TransportStream
    } else {
        Container::Other
    }
}

/// The rendered media type (PS3.18 Table 8.7.4-1) of a stream of `codec` in `container`;
/// `None` for one that is not served.
pub fn rendered_media_type(codec: Codec, container: Container) -> Option<&'static str> {
    match (codec, container) {
        (_, Container::Mp4) => Some("video/mp4"),
        (Codec::Mpeg2, _) => Some("video/mpeg"),
        (Codec::H264 | Codec::Hevc, _) => None,
    }
}

const ITEM: [u8; 4] = [0xFE, 0xFF, 0x00, 0xE0];
const SEQUENCE_END: [u8; 4] = [0xFE, 0xFF, 0xDD, 0xE0];
const UNDEFINED: u32 = u32::MAX;

/// An item's length, if these eight bytes are the head of one.
fn item_len(head: &[u8]) -> Option<u32> {
    let (tag, len) = head.split_first_chunk::<4>()?;
    let len = u32::from_le_bytes(*len.first_chunk::<4>()?);
    (*tag == ITEM && len != UNDEFINED).then_some(len)
}

/// Where the video stream of a stored file is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoLayout {
    codec: Codec,
    container: Container,
    /// The values of the fragments in the file, in order; the Basic Offset Table is not one.
    fragments: Vec<Range<u64>>,
    len: u64,
}

impl VideoLayout {
    /// The coding of the stream.
    pub fn codec(&self) -> Codec {
        self.codec
    }

    /// What holds the stream.
    pub fn container(&self) -> Container {
        self.container
    }

    /// The rendered media type the stream is served as, if it is.
    pub fn media_type(&self) -> Option<&'static str> {
        rendered_media_type(self.codec, self.container)
    }

    /// The length of the stream, its fragments joined.
    pub fn len(&self) -> u64 {
        self.len
    }

    /// Whether the stream is empty (a layout is never made of one).
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// About how many bytes this takes in memory.
    pub fn weight(&self) -> usize {
        size_of::<Self>() + self.fragments.len() * size_of::<Range<u64>>()
    }

    /// The ranges of the file that hold bytes `stream` of the stream, in order. `stream`
    /// past the end of the stream is cut at it.
    pub fn file_ranges(&self, stream: Range<u64>) -> Vec<Range<u64>> {
        let (start, end) = (stream.start, stream.end.min(self.len));
        let mut ranges = Vec::new();
        let mut at = 0;
        for fragment in &self.fragments {
            let len = fragment.end - fragment.start;
            let (from, to) = (start.max(at), end.min(at + len));
            if from < to {
                ranges.push(fragment.start + (from - at)..fragment.start + (to - at));
            }
            at += len;
            if at >= end {
                break;
            }
        }
        ranges
    }

    /// The layout of `file`, a whole Part 10 file held in memory: the search of
    /// [`VideoLayout::plan`] given what it wants from it.
    pub fn of_file(file: &[u8], ts: &str) -> Option<VideoLayout> {
        let at = match crate::wire::pixel_data_at(file) {
            crate::wire::PixelDataSearch::Found(at) => at,
            _ => return None,
        };
        let mut plan = VideoLayout::plan(ts, at, file.len() as u64)?;
        loop {
            let search = match plan {
                VideoPlan::Ready(layout) => return Some(layout),
                VideoPlan::Read(search) => search,
            };
            let wanted = search.wants();
            plan = search.give(file.get(wanted.start as usize..wanted.end as usize)?)?;
        }
    }

    /// How to find the stream of a file of `size` bytes in transfer syntax `ts`, whose pixel
    /// data is `at`. `None` for one that is not video, or not encapsulated in little endian.
    pub fn plan(ts: &str, at: PixelDataAt, size: u64) -> Option<VideoPlan> {
        let codec = codec(ts)?;
        if at.len.is_some() || at.big_endian {
            return None;
        }
        VideoSearch {
            codec,
            size,
            block: BLOCK,
            step: Step::TableHead {
                at: at.value as u64,
            },
        }
        .within_file()
        .map(VideoPlan::Read)
    }
}

/// The next step towards a [`VideoLayout`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoPlan {
    Ready(VideoLayout),
    /// More of the file is to be read first.
    Read(VideoSearch),
}

/// How much of the file is read at once to pass over small fragments; a fragment as large
/// as this has its head alone read.
const BLOCK: u64 = 4 << 20;

/// The search for the fragments of a video: it [`wants`](VideoSearch::wants) some bytes of
/// the file, and is [given](VideoSearch::give) them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoSearch {
    codec: Codec,
    size: u64,
    block: u64,
    step: Step,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Step {
    /// The head of the Basic Offset Table item, at the start of the pixel data.
    TableHead { at: u64 },
    /// The fragments from `at`, where one starts; `read` bytes are read.
    Fragments {
        at: u64,
        read: u64,
        found: Vec<Range<u64>>,
    },
    /// The first bytes of the stream, to tell its container.
    Head { found: Vec<Range<u64>> },
}

impl VideoSearch {
    /// The bytes of the file this step reads.
    pub fn wants(&self) -> Range<u64> {
        match &self.step {
            Step::TableHead { at } => *at..at + 8,
            Step::Fragments { at, read, .. } => *at..(at + read).min(self.size).max(at + 8),
            Step::Head { found } => {
                let first = &found[0];
                first.start..first.end.min(first.start + HEAD)
            }
        }
    }

    /// The same search reading `bytes` at a time to pass over fragments; a head, 8 bytes,
    /// at the least.
    pub fn in_blocks_of(mut self, bytes: u64) -> Self {
        self.block = bytes.max(8);
        self
    }

    fn within_file(self) -> Option<Self> {
        (self.wants().end <= self.size).then_some(self)
    }

    fn step(mut self, step: Step) -> Option<VideoPlan> {
        self.step = step;
        self.within_file().map(VideoPlan::Read)
    }

    /// The next step, given the bytes [wanted](Self::wants). `None` when the file is not a
    /// video stream as its transfer syntax says: no item where one is to be, an item past
    /// the end of the file, no fragment.
    pub fn give(self, bytes: &[u8]) -> Option<VideoPlan> {
        let wanted = self.wants();
        if bytes.len() as u64 != wanted.end - wanted.start {
            return None;
        }
        match self.step.clone() {
            Step::TableHead { at } => {
                // The table, empty or not, says nothing of a video: it is passed over.
                let len = u64::from(item_len(bytes)?);
                let read = 8;
                self.step(Step::Fragments {
                    at: at + 8 + len,
                    read,
                    found: Vec::new(),
                })
            }
            Step::Fragments { at, mut found, .. } => {
                let (mut rest, mut next, mut last) = (bytes, at, 0);
                while let Some((head, after)) = rest.split_at_checked(8) {
                    if head[..4] == SEQUENCE_END {
                        found.retain(|f| !f.is_empty());
                        if found.is_empty() {
                            return None;
                        }
                        return self.step(Step::Head { found });
                    }
                    last = u64::from(item_len(head)?);
                    let end = next + 8 + last;
                    if end > self.size {
                        return None;
                    }
                    found.push(next + 8..end);
                    next = end;
                    rest = after.get(last as usize..).unwrap_or_default();
                }
                // Fragments as large as a block are not read to be passed over: their heads alone.
                let read = if last >= self.block { 8 } else { self.block };
                self.step(Step::Fragments {
                    at: next,
                    read,
                    found,
                })
            }
            Step::Head { found } => {
                let len = found.iter().map(|f| f.end - f.start).sum();
                Some(VideoPlan::Ready(VideoLayout {
                    codec: self.codec,
                    container: container(bytes),
                    fragments: found,
                    len,
                }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout(fragments: &[Range<u64>]) -> VideoLayout {
        VideoLayout {
            codec: Codec::H264,
            container: Container::Mp4,
            fragments: fragments.to_vec(),
            len: fragments.iter().map(|f| f.end - f.start).sum(),
        }
    }

    #[test]
    fn a_range_of_the_stream_is_read_where_its_fragments_are() {
        // three fragments of 10, 5 and 20 bytes, apart in the file
        let video = layout(&[100..110, 118..123, 131..151]);
        assert_eq!(video.len(), 35);
        assert_eq!(video.file_ranges(0..35), vec![100..110, 118..123, 131..151]);
        assert_eq!(video.file_ranges(8..13), vec![108..110, 118..121]);
        assert_eq!(video.file_ranges(15..16), vec![131..132]);
        // past the end: cut at it
        assert_eq!(video.file_ranges(30..99), vec![146..151]);
        assert!(video.file_ranges(35..40).is_empty());
    }

    #[test]
    fn the_container_is_told_by_the_first_bytes() {
        let mut mp4 = vec![0, 0, 0, 0x18];
        mp4.extend_from_slice(b"ftypmp42");
        assert_eq!(container(&mp4), Container::Mp4);
        let mut ts = vec![0u8; 189];
        ts[0] = 0x47;
        ts[188] = 0x47;
        assert_eq!(container(&ts), Container::TransportStream);
        // one sync byte is not a transport stream
        assert_eq!(container(&ts[..100]), Container::Other);
        assert_eq!(container(&[0, 0, 1, 0xB3]), Container::Other);
    }

    #[test]
    fn what_is_served_follows_the_codec_and_the_container() {
        use Codec::*;
        use Container::*;
        assert_eq!(rendered_media_type(H264, Mp4), Some("video/mp4"));
        assert_eq!(rendered_media_type(Hevc, Mp4), Some("video/mp4"));
        assert_eq!(rendered_media_type(Mpeg2, Other), Some("video/mpeg"));
        assert_eq!(
            rendered_media_type(Mpeg2, TransportStream),
            Some("video/mpeg")
        );
        assert_eq!(rendered_media_type(H264, TransportStream), None);
        assert_eq!(rendered_media_type(Hevc, Other), None);
    }

    #[test]
    fn only_video_transfer_syntaxes_have_a_codec() {
        assert_eq!(codec("1.2.840.10008.1.2.4.103"), Some(Codec::H264));
        assert_eq!(codec("1.2.840.10008.1.2.4.102.1"), Some(Codec::H264));
        assert_eq!(codec("1.2.840.10008.1.2.4.100"), Some(Codec::Mpeg2));
        assert_eq!(codec("1.2.840.10008.1.2.4.108"), Some(Codec::Hevc));
        assert_eq!(codec("1.2.840.10008.1.2.4.80"), None);
        assert_eq!(codec("1.2.840.10008.1.2.1"), None);
    }
}
