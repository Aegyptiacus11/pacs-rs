//! The product's name, fixed at build time: `PACS_PRODUCT_NAME` (default `pacs-rs`). A build for
//! a double-blind review sets another, and nothing the server shows, writes or sends names the
//! project (docs/building.md, "Another name").

use std::{env, fs, path::Path};

fn main() {
    println!("cargo::rerun-if-env-changed=PACS_PRODUCT_NAME");
    let name = env::var("PACS_PRODUCT_NAME").unwrap_or_else(|_| "pacs-rs".to_owned());
    let fail = |why: &str| -> ! {
        panic!("PACS_PRODUCT_NAME={name:?}: {why}");
    };
    if name.is_empty() || name.len() > 16 {
        fail("1 to 16 characters");
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        fail("letters, digits, `-` and `_` only: it goes into DICOM identifiers and HTTP headers");
    }
    let upper = name.to_ascii_uppercase();
    // An AE title (PS3.5 VR AE): the name in capitals, letters and digits only.
    let ae: String = upper.chars().filter(char::is_ascii_alphanumeric).collect();
    if ae.is_empty() {
        fail("needs a letter or a digit for the default AE title");
    }
    // Implementation Version Name (0002,0013), VR SH: 16 characters at most.
    let version_name = format!("{upper} {}", env::var("CARGO_PKG_VERSION").unwrap());
    if version_name.len() > 16 {
        fail(&format!(
            "with the version, the Implementation Version Name {version_name:?} is longer than 16"
        ));
    }
    let out = Path::new(&env::var("OUT_DIR").unwrap()).join("product.rs");
    fs::write(
        out,
        format!(
            "/// The product's name, as written where a program names itself.\n\
             pub const PRODUCT: &str = {name:?};\n\
             /// The default AE title: the name in capitals, letters and digits only.\n\
             pub const DEFAULT_AE_TITLE: &str = {ae:?};\n\
             /// Implementation Version Name (0002,0013) of the files and associations the server makes.\n\
             pub const IMPLEMENTATION_VERSION_NAME: &str = {version_name:?};\n"
        ),
    )
    .unwrap();
}
