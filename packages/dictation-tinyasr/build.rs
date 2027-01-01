//! Compiles the models' sizes and SHA-256 from `upstream.json` in, so the helper checks a file against the same pins it was downloaded by.

use std::fmt::Write;
use std::path::Path;

fn main() {
    println!("cargo::rerun-if-changed=upstream.json");

    let text = std::fs::read_to_string("upstream.json").expect("upstream.json");
    let upstream: serde_json::Value = serde_json::from_str(&text).expect("upstream.json is JSON");
    let mut out = String::from("const PINS: &[Pin] = &[\n");

    for (name, model) in upstream["models"].as_object().expect("models") {
        let bytes = model["bytes"].as_u64().expect("bytes");
        let sha256 = model["sha256"].as_str().expect("sha256");

        writeln!(
            out,
            "    Pin {{ name: {name:?}, bytes: {bytes}, sha256: {sha256:?} }},"
        )
        .expect("a String takes all");
    }

    out.push_str("];\n");
    std::fs::write(
        Path::new(&std::env::var("OUT_DIR").expect("OUT_DIR")).join("pins.rs"),
        out,
    )
    .expect("pins.rs");
}
