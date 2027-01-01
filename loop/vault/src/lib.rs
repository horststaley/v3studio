//! The store of logins for V3 Studio's agents: one age file, changed only when the warden says that
//! one of the owner's confirmed sessions asked. A password, key or code goes out only for a use the
//! owner signed a Yes to, as the warden reads it.

pub mod book;
pub mod code;
pub mod json;
pub mod request;
pub mod server;
pub mod store;
pub mod uses;
pub mod vault;
