//! Device execution for the Neore desktop shell.
//!
//! No UI: the host supplies an event sink (see [`engine::Sink`])
//! and calls [`engine::DeviceState`]. The Electron shell reaches it through
//! `@neore/device-core-node`. Every security decision on the paired side lives
//! here: envelope signatures, approval rules, root confinement, the shell
//! sandbox, output caps and the audit log.
//!
//! The `keychain` feature (default) is that paired side: `approval`, `envelope`,
//! `engine`, `install`, `ssh` and `store`. Without it the crate is what `neore-host` runs: the
//! `actions` the desktop already approved, over the [`host`] frame protocol.

#[cfg(feature = "keychain")]
pub mod acp;
#[cfg(feature = "keychain")]
pub mod acp_auth;
#[cfg(feature = "keychain")]
pub mod acp_call;
pub mod acp_checkpoint;
pub mod acp_clone;
pub mod acp_commit;
#[cfg(feature = "keychain")]
pub mod acp_handoff;
#[cfg(feature = "keychain")]
pub mod acp_install;
#[cfg(feature = "keychain")]
pub mod acp_install_npm;
#[cfg(feature = "keychain")]
pub mod acp_install_uv;
#[cfg(feature = "keychain")]
pub mod acp_move;
mod acp_options;
pub mod acp_permission;
#[cfg(feature = "keychain")]
pub mod acp_project;
#[cfg(feature = "keychain")]
pub mod acp_question;
#[cfg(feature = "keychain")]
pub mod acp_retire;
#[cfg(feature = "keychain")]
pub mod acp_sessions;
#[cfg(feature = "keychain")]
pub mod acp_terminal;
#[cfg(feature = "keychain")]
pub mod acp_usage;
#[cfg(feature = "keychain")]
pub mod acp_worktree;
pub mod actions;
#[cfg(feature = "agent")]
pub mod agent;
pub mod agent_env;
pub mod agent_host;
pub mod agent_policy;
#[cfg(unix)]
pub mod agent_run;
pub mod agent_sessions;
#[cfg(feature = "keychain")]
pub mod approval;
pub mod archive;
pub(crate) mod base64;
pub mod browser_call;
pub mod computer_skills;
pub mod config_dir;
pub mod egress;
#[cfg(feature = "keychain")]
pub mod engine;
#[cfg(feature = "keychain")]
pub mod envelope;
pub mod folder_view;
pub mod frame;
pub mod fs;
// The globs of a model are the agent's alone.
#[cfg_attr(not(feature = "agent"), allow(dead_code))]
mod gitignore;
pub mod global_instructions;
#[cfg(feature = "headless")]
pub mod headless;
pub mod hmac;
pub mod host;
#[cfg(feature = "keychain")]
pub mod install;
#[cfg(feature = "keychain")]
pub mod jobs;
pub mod launch;
#[cfg(feature = "keychain")]
pub mod lifecycle;
pub mod login_path;
pub mod low_power;
pub mod mcp;
#[cfg(feature = "mcp-bridge")]
pub mod mcp_bridge;
pub mod mcp_import;
pub mod media;
#[cfg(any(feature = "agent", feature = "mcp-bridge"))]
pub mod net;
pub mod origin;
#[cfg(feature = "keychain")]
pub mod origin_sessions;
pub mod outbox;
pub mod panel_call;
pub mod powershell;
pub mod project_settings;
pub mod protect;
pub(crate) mod random;
pub mod reads;
pub mod request_rules;
pub mod sandbox;
pub(crate) mod seccomp;
pub mod secret_names;
pub mod shell;
pub mod simulator_call;
#[cfg(feature = "keychain")]
pub mod ssh;
#[cfg(feature = "keychain")]
pub mod ssh_route;
#[cfg(feature = "keychain")]
mod state_file;
#[cfg(feature = "keychain")]
pub mod store;
#[cfg(all(unix, feature = "keychain"))]
pub mod sudo;
#[cfg(unix)]
pub mod sudo_client;
#[cfg(unix)]
pub mod sudo_command;
#[cfg(unix)]
pub mod sudo_process;
#[cfg(unix)]
pub mod sudo_wire;
#[cfg(any(test, feature = "test-support"))]
#[doc(hidden)]
pub mod test_dir;
pub(crate) mod thread_hardening;
#[cfg(feature = "keychain")]
pub mod token_usage;
#[cfg(all(unix, feature = "keychain"))]
pub mod touch_id;
#[cfg(feature = "keychain")]
pub mod unattended;
pub mod unseen;
pub mod usage;
pub mod winconfine;
pub mod winpath;
#[cfg(windows)]
pub(crate) mod winsys;

#[cfg(feature = "keychain")]
pub use engine::{DeviceState, Event, Sink};

// The action vectors (`tests/common`) name the crate as an outside user would.
#[cfg(all(test, feature = "keychain"))]
extern crate self as device_core;
#[cfg(all(test, feature = "keychain"))]
#[path = "../tests/common/vectors.rs"]
mod vectors;
