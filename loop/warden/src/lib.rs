//! The loop's warden: decides what the loop may do, by Cedar policy, records why, and hands each
//! agent session a one-repo GitHub token.

pub mod audit;
pub mod config;
pub mod credentials;
pub mod digest;
pub mod github;
pub mod http;
pub mod policy;
pub mod rate;
pub mod request;
pub mod secret;
pub mod server;
pub mod studio;
pub mod warden;
