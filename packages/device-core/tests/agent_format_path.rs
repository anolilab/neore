//! The `PATH` of the process is the `PATH` of the formatter's command (the cleared environment keeps it): with a relative entry no
//! formatter is planned. This is a test binary of its own because it sets an environment variable, which no other test may see.
//!
//! `cargo test --no-default-features --features agent --test agent_format_path`
#![cfg(all(feature = "agent", unix))]

#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;
#[allow(dead_code)]
#[path = "common/vectors.rs"]
mod vectors;

use std::os::unix::fs::PermissionsExt;

use device_core::agent::{Arms, Scrubber, Toolkit};
use serde_json::json;
use toolkit::{ctx, folder, policy, put, tool};
use vectors::Sandbox;

#[test]
fn a_path_with_a_relative_entry_plans_no_formatter() {
    if vectors::sandbox() != Sandbox::Confines {
        return;
    }

    let dir = folder("format-env-path");

    put(&dir, ".prettierrc", "{}\n");
    put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");
    std::fs::set_permissions(
        dir.join("node_modules/.bin/prettier"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let kit = Toolkit::with_arms(
        policy(&dir).resolve(),
        Scrubber::default(),
        Arms {
            s12: true,
            ..Arms::default()
        },
    );
    let input = json!({ "path": "a.ts", "content": "const a = 1;\n" });
    let write = tool(&kit, "write_file");
    let planned = |kit_tool: &std::sync::Arc<dyn device_core::agent::Tool>| {
        kit_tool.preview(&ctx(&dir), &input).unwrap().is_some()
    };
    let path = std::env::var_os("PATH").unwrap_or_default();

    // The control: the process's own `PATH`, as it is, is plain.
    assert!(
        planned(&write),
        "no formatter is planned with the ordinary PATH"
    );

    let mut relative = std::ffi::OsString::from("node_modules/.bin:");

    relative.push(&path);
    // SAFETY: this binary has one test, so no other thread reads the environment while it is changed.
    std::env::set_var("PATH", &relative);

    let with_relative = planned(&write);

    std::env::set_var("PATH", &path);

    assert!(
        !with_relative,
        "a formatter was planned with a relative entry in the PATH"
    );
    assert!(planned(&write));
}
