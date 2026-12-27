//! The Daedalus agent. `agent/` is the same runtime in TypeScript, deprecated.
//!
//! One agent (`app.rs`) speaks ACP. It is served over stdio to the harness or
//! an editor (`daedalus acp`), and in process to the one-shot command
//! (`cli.rs`) and the terminal UI (`tui/`), which are ordinary ACP clients of it.
//!
//! Everything the agent does runs on one thread, in a `LocalSet`: a session is
//! shared by a turn, its tools and the requests that steer it, and the rules
//! between them ("a steer is queued before anything is awaited") hold because
//! nothing else runs between two awaits.

pub mod app;
pub mod background;
pub mod cli;
pub mod client;
pub mod commands;
pub mod compaction;
pub mod config;
pub mod engine;
pub mod env;
pub mod error;
pub mod goal;
pub mod instructions;
pub mod mcp;
pub mod mcp_hooks;
pub mod media;
pub mod messages;
pub mod metering;
pub mod permissions;
pub mod prompt;
pub mod provider;
pub mod rpc;
pub mod serve;
pub mod session;
pub mod store;
pub mod subagent;
pub mod title;
pub mod tokens;
pub mod tools;
pub mod trace;
pub mod tui;
pub mod turn;
pub mod updates;
pub mod util;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
