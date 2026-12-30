// Builds the second on-device recogniser, `packages/dictation-tinyasr` (Rust, around tinyasr at the commit pinned there), as one file that
// needs nothing on the user's machine. Output: `helper-tinyasr/<os>-<arch>/neore-tinyasr[.exe]` plus the licence texts, beside the
// `helper/` of `build-dictation-helper.mjs`. The app does not ship it yet.
//
//   node scripts/build-tinyasr-helper.mjs [--arch x64|arm64]
//
// Needs a Rust toolchain; `--arch` builds for the other architecture of the same OS.
//
// Linux links musl statically, so there is no glibc to be too new and one binary runs on every distribution. Windows links the C runtime
// statically (`.cargo/config.toml`, which cargo finds because it runs inside the repository).
//
// CPU floor: the architecture's own (SSE2 on x64, armv8-a on ARM). The engine picks AVX, AVX2, AVX-512 or the ARM dot product at run time.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { builderFolder, checkHelper, MACOS_MINIMUM } from "./helper-build.mjs";

const RUST_ARCH = { arm64: "aarch64", x64: "x86_64" };
const RUST_SYSTEM = { darwin: "apple-darwin", linux: "unknown-linux-musl", win32: "pc-windows-msvc" };

const root = fileURLToPath(new URL("..", import.meta.url));
const crate = path.join(root, "..", "..", "packages", "dictation-tinyasr");
const archFlag = process.argv.indexOf("--arch");
const arch = archFlag === -1 ? process.arch : process.argv[archFlag + 1];
const out = path.join(root, "helper-tinyasr", builderFolder(arch));
const triple = `${RUST_ARCH[arch]}-${RUST_SYSTEM[process.platform]}`;
const executable = process.platform === "win32" ? "neore-tinyasr.exe" : "neore-tinyasr";
const run = (command, args) => {
    execFileSync(command, args, {
        cwd: crate,
        env: {
            ...process.env,
            // rustc's own linker: a build machine has no musl one.
            CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER: "rust-lld",
            CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER: "rust-lld",
            MACOSX_DEPLOYMENT_TARGET: MACOS_MINIMUM,
        },
        stdio: "inherit",
    });
};

run(process.execPath, ["fetch.mjs", "source"]);
run("rustup", ["target", "add", triple]);
run("cargo", ["build", "--release", "--locked", "--target", triple]);

const built = path.join(crate, "target", triple, "release", executable);

checkHelper(built, { isStatic: true });

rmSync(out, { force: true, recursive: true });
mkdirSync(out, { recursive: true });
copyFileSync(built, path.join(out, executable));
cpSync(path.join(crate, "licenses"), path.join(out, "licenses"), { recursive: true });
copyFileSync(path.join(crate, "vendor", "tinyasr", "LICENSE"), path.join(out, "licenses", "tinyasr-LICENSE.txt"));
// The standard library is in the program, in the version of this very toolchain.
const sysroot = execFileSync("rustc", ["--print", "sysroot"], { cwd: crate, encoding: "utf8" }).trim();
copyFileSync(path.join(sysroot, "share", "doc", "rust", "COPYRIGHT-library.html"), path.join(out, "licenses", "rust-std-COPYRIGHT.html"));

process.stdout.write(`built ${path.join(out, executable)}\n`);
