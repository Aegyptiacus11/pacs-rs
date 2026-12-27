//! What the server calls itself, fixed when it is built (`PACS_PRODUCT_NAME`, see `build.rs`):
//! the Manufacturer of the objects it makes, its Implementation Version Name, the
//! agent of its HTTP warnings, the title of its API. Messages say "this server" and
//! need no name.

include!(concat!(env!("OUT_DIR"), "/product.rs"));

/// The default AE title, whatever the product is called: people see it in the interface and
/// other systems register it, so it says what this is and names nobody.
pub const DEFAULT_AE_TITLE: &str = "PACS";
