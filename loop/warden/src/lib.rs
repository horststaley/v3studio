//! The loop's warden: decides what the loop may do, by Cedar policy, records why, hands each
//! agent session a one-repo GitHub token, and posts `loop/gate` on a head the owner allows and
//! hasn't held.

pub mod answer;
pub mod audit;
pub mod config;
pub mod confirm;
pub mod credentials;
pub mod digest;
pub mod gate;
pub mod github;
pub mod holds;
pub mod http;
pub mod login;
pub mod object;
pub mod phones;
pub mod policy;
pub mod project;
pub mod pulls;
pub mod rate;
pub mod request;
pub mod root;
pub mod runs;
pub mod secret;
pub mod server;
pub mod signed;
pub mod studio;
pub mod warden;
