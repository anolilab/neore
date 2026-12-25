//! The native document-parser server (see `README.md`, "Native server"). It compiles the crate's
//! own `lib.rs` as a module, because the library is a `cdylib` only (an `rlib` grows the wasm
//! Worker, see `Cargo.toml`), so a binary cannot link it. The code is shared; this is the entry point.

#![allow(dead_code)]

#[path = "../lib.rs"]
mod parser;

fn main() -> std::process::ExitCode {
    parser::native::main()
}
