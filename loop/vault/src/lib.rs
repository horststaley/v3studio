//! The store of logins for V3 Studio's agents: one age file, changed only when the warden says that
//! one of the owner's confirmed sessions asked. No request gives a password, key or code out.

pub mod book;
pub mod code;
pub mod json;
pub mod request;
pub mod server;
pub mod store;
pub mod vault;
