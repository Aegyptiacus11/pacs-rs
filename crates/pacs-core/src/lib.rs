//! DICOM instances as this server stores and indexes them.
//!
//! An instance arrives as a DICOM Part 10 file (preamble optional). [`Instance::from_bytes`]
//! parses it and pulls out the identifiers the index is keyed on: study, series and SOP
//! instance UIDs, the SOP class and the stored transfer syntax. Every read of a file goes through
//! [`wire::checked`] first.

use dicom_core::Tag;
use dicom_core::header::Header;
use dicom_dictionary_std::tags;
use dicom_object::file::ReadPreamble;
use dicom_object::{DefaultDicomObject, OpenFileOptions};

pub mod codec;
pub mod document;
pub mod frames;
pub mod json;
pub mod key_images;
pub mod levels;
mod made;
pub mod main_tags;
pub mod metrics;
pub mod patient;
pub mod product;
pub mod public_ids;
#[cfg(feature = "real")]
pub mod real;
pub mod render;
pub mod transcode;
pub mod video;
pub mod wire;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("not a readable DICOM file: {0}")]
    Read(#[from] dicom_object::ReadError),
    /// Refused by [`wire::checked`] before dicom-rs allocates for it.
    #[error("not a readable DICOM file: {0}")]
    Malformed(String),
    #[error("missing required attribute {name} {tag}")]
    Missing { name: &'static str, tag: Tag },
    #[error("attribute {name} {tag} is not a valid UID: {value:?}")]
    InvalidUid {
        name: &'static str,
        tag: Tag,
        value: String,
    },
    #[error("attribute {name} {tag} is not a string: {source}")]
    NotAString {
        name: &'static str,
        tag: Tag,
        source: dicom_core::value::ConvertValueError,
    },
}

/// The identifiers of one stored instance.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstanceKey {
    pub study_instance_uid: String,
    pub series_instance_uid: String,
    pub sop_instance_uid: String,
    pub sop_class_uid: String,
    pub transfer_syntax_uid: String,
}

/// A parsed DICOM instance and its identifiers.
pub struct Instance {
    pub key: InstanceKey,
    pub object: DefaultDicomObject,
}

impl Instance {
    /// Parse a DICOM Part 10 file, with or without its 128-byte preamble.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, Error> {
        let object = OpenFileOptions::new()
            .read_preamble(ReadPreamble::Auto)
            .from_reader(&*wire::checked(bytes)?)?;
        let key = InstanceKey {
            study_instance_uid: uid(&object, "StudyInstanceUID", tags::STUDY_INSTANCE_UID)?,
            series_instance_uid: uid(&object, "SeriesInstanceUID", tags::SERIES_INSTANCE_UID)?,
            sop_instance_uid: uid(&object, "SOPInstanceUID", tags::SOP_INSTANCE_UID)?,
            sop_class_uid: uid(&object, "SOPClassUID", tags::SOP_CLASS_UID)?,
            transfer_syntax_uid: trim_uid(object.meta().transfer_syntax()),
        };
        Ok(Instance { key, object })
    }

    /// The data set as DICOM JSON (PS3.18 F.2), file meta group excluded.
    pub fn to_json(&self) -> Result<serde_json::Value, serde_json::Error> {
        let mut value = dicom_json::to_value(&*self.object)?;
        json::normalize(&mut value);
        Ok(value)
    }

    /// The data set as DICOM JSON without its bulk pixel data, as the index keeps it for
    /// WADO-RS metadata; the server adds a BulkDataURI in its place when serving.
    ///
    /// Data Set Trailing Padding (FFFC,FFFC) is left out at every depth: its value "has no
    /// significance and shall be ignored by all DICOM implementations reading this Data Set"
    /// (PS3.10 7.2).
    pub fn metadata_json(&self) -> Result<serde_json::Value, serde_json::Error> {
        let mut value = elements_json(
            self.object
                .iter()
                .filter(|e| !levels::BULK_PIXEL_DATA.contains(&e.tag())),
        )?;
        without_trailing_padding(&mut value);
        Ok(value)
    }

    /// DICOM JSON of just those of `tags` present in the data set.
    pub fn attributes_json(&self, tags: &[Tag]) -> Result<serde_json::Value, serde_json::Error> {
        elements_json(tags.iter().filter_map(|&tag| self.object.get(tag)))
    }

    /// A string attribute, without its padding; `None` when absent, empty or not a string.
    pub fn string(&self, tag: Tag) -> Option<String> {
        let value = self.object.get(tag)?.to_str().ok()?;
        let value = value.trim_end_matches(['\0', ' ']).trim_start();
        (!value.is_empty()).then(|| value.to_owned())
    }

    /// An integer attribute (IS, US, ...); `None` when absent or not a number.
    pub fn int(&self, tag: Tag) -> Option<i64> {
        self.object.get(tag)?.to_int::<i64>().ok()
    }
}

/// Removes Data Set Trailing Padding from a DICOM JSON data set and from the items of its
/// sequences.
fn without_trailing_padding(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            map.remove("FFFCFFFC");
            map.values_mut().for_each(without_trailing_padding);
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(without_trailing_padding),
        _ => {}
    }
}

fn elements_json<'a>(
    elements: impl Iterator<Item = &'a dicom_object::mem::InMemElement>,
) -> Result<serde_json::Value, serde_json::Error> {
    let mut map = serde_json::Map::new();
    for element in elements {
        let tag = element.tag();
        map.insert(
            format!("{:04X}{:04X}", tag.group(), tag.element()),
            dicom_json::to_value(element)?,
        );
    }
    let mut value = serde_json::Value::Object(map);
    json::normalize(&mut value);
    Ok(value)
}

fn uid(object: &DefaultDicomObject, name: &'static str, tag: Tag) -> Result<String, Error> {
    let element = object
        .element_opt(tag)
        .ok()
        .flatten()
        .ok_or(Error::Missing { name, tag })?;
    let value = element
        .to_str()
        .map_err(|source| Error::NotAString { name, tag, source })?;
    let value = trim_uid(&value);
    if !is_valid_uid(&value) {
        return Err(Error::InvalidUid { name, tag, value });
    }
    Ok(value)
}

/// Whether `uid` has the shape of a DICOM UID: dot-separated runs of digits, at most 64
/// characters (PS3.5 9.1). Leading zeros in a component are tolerated, as real devices
/// emit them. Store keys and URLs are built from UIDs, so nothing else may get through.
pub fn is_valid_uid(uid: &str) -> bool {
    !uid.is_empty()
        && uid.len() <= 64
        && uid
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// UIDs are padded with NUL to an even length on the wire.
fn trim_uid(uid: &str) -> String {
    uid.trim_end_matches(['\0', ' ']).to_owned()
}
