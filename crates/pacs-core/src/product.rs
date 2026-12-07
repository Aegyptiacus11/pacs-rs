//! What the server calls itself, fixed when it is built (`PACS_PRODUCT_NAME`, see `build.rs`):
//! the Manufacturer of the objects it makes, its Implementation Version Name, its default AE
//! title, the agent of its HTTP warnings, the title of its API. Messages say "this server" and
//! need no name.

include!(concat!(env!("OUT_DIR"), "/product.rs"));
