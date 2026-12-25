//! A headless machine the person owns, paired as a device of its own.
//!
//! The pairing secret is kept in the OS keychain where there is one, else in a 0600 file (`vault`); the pairing
//! says which before the owner approves and again when it is stored. This is a different path from an SSH-reached
//! server, whose secret stays on the desktop that holds it (`ssh.rs`, `engine/hosts.rs`).
//!
//! `pair` asks the backend for a short code, shows it, and polls until the signed-in owner approves it; the
//! approved poll carries the device id and secret, once, and `pair` stores them in the vault. `run` then serves the
//! calls signed for the device (`work`), as far as the owner allowed them on the machine (`rules`), and `service` keeps
//! it running through systemd or launchd. Everything is an outbound request (`http`); nothing here listens.

pub mod cli;
pub mod client;
pub mod http;
pub mod pair;
pub mod rules;
pub mod serve;
pub mod service;
pub mod vault;
pub mod work;
