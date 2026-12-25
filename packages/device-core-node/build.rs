fn main() {
    napi_build::setup();

    if std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|system| system == "macos") {
        touch_id();
    }
}

/// Compiles `src/touch_id.swift` into the addon, with the Swift of the command line tools a Mac needs to link Rust anyway. What it
/// uses of Swift is part of macOS, so nothing more ships.
fn touch_id() {
    let variable = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("cargo sets {name}"));
    let architecture = match variable("CARGO_CFG_TARGET_ARCH").as_str() {
        "aarch64" => "arm64",
        _ => "x86_64",
    };
    let out = variable("OUT_DIR");
    let sdk = xcrun(&["--sdk", "macosx", "--show-sdk-path"]);

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/touch_id.swift");
    xcrun(&[
        "--sdk",
        "macosx",
        "swiftc",
        "-emit-library",
        "-static",
        "-parse-as-library",
        "-O",
        "-module-name",
        "NeoreTouchId",
        // Older than any macOS that Electron still runs on.
        "-target",
        &format!("{architecture}-apple-macos11.0"),
        // Nothing here needs the parts of a newer Swift that a static library would bring along.
        "-runtime-compatibility-version",
        "none",
        "src/touch_id.swift",
        "-o",
        &format!("{out}/libneore_touch_id.a"),
    ]);
    println!("cargo:rustc-link-search=native={out}");
    println!("cargo:rustc-link-search=native={sdk}/usr/lib/swift");
    println!("cargo:rustc-link-lib=static=neore_touch_id");
}

fn xcrun(args: &[&str]) -> String {
    let output = std::process::Command::new("xcrun")
        .args(args)
        .output()
        .expect("xcrun is part of the Xcode command line tools: xcode-select --install");

    assert!(
        output.status.success(),
        "xcrun {}: {}",
        args.join(" "),
        String::from_utf8_lossy(&output.stderr)
    );

    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}
