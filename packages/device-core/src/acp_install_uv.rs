//! Installing a registry agent that is distributed as a Python package (`uvx`), pinned, with trust on first use.
//!
//! The same shape as `acp_install_npm.rs`, which holds the parts both use (the reserved download, the supervised run,
//! the hash of the installed folder and its check before every start). The desktop main process takes the Python
//! Package Index's SHA-256 of the exact version's wheel BEFORE the person confirms, shows it, and downloads the wheel
//! only after a "yes". Then, through the addon only:
//!
//! 1. the wheel's SHA-256 must equal that hash, or nothing is installed;
//! 2. uv installs the verified wheel and its dependencies into a private folder from wheels alone
//!    (`--only-binary :all:`), so no package's build step runs, with no configuration file, no other index and no
//!    download of a Python. uv and Python are the absolute paths the main process found, and uv starts with a scrubbed
//!    environment;
//! 3. the installed package must be the name and version that was pinned, and its program one of the scripts uv
//!    generated for it;
//! 4. every file of the folder is hashed and the agent is recorded to run `python <launcher>`: never `uvx`, and nothing
//!    is resolved at launch.
//!
//! The launcher ([`LAUNCHER`]) starts Python again in isolated mode without its own packages (`-I -S`), so neither
//! `PYTHONPATH`, the working folder nor the packages installed beside that Python can stand in for one that was hashed,
//! and without writing byte code (`-B`), which would change the hashed folder. uv compiles it at the install instead.
//!
//! Only the wheel's own requirements are checked before uv runs ([`refuse_unverified_requirements`]); a dependency of a
//! dependency at an address of its own is refused by uv itself. What the index serves for the dependencies is trusted as
//! it was at the install, and the folder hash holds it afterwards.

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::Deserialize;
use serde_json::json;

use crate::acp::{validate_agent, AcpAgent, AcpInstall, AcpView, EnvVars};
use crate::acp_install::{create_private_dir, install_dir_name, validate_provenance, UNPACKED_DIR};
use crate::acp_install_npm::{
    bounded_digests, digests, reserve_stage, supervise, too_large, tool_identity, tree_hash,
    Limits, HOME_DIR, LIMITS, PASSED_ENV,
};
use crate::engine::{now_ms, DeviceState, Event};

/// How a recorded index hash of a wheel starts; npm's starts with `sha512-`.
pub(crate) const INTEGRITY_PREFIX: &str = "sha256:";
const PACKAGES_DIR: &str = "packages";
const LAUNCHER_FILE: &str = "launch.py";
/// Certificates of a corporate proxy, which decide whether the index is reachable. They name no program to run.
const CERTIFICATE_ENV: [&str; 2] = ["SSL_CERT_DIR", "SSL_CERT_FILE"];
const MAX_METADATA_BYTES: u64 = 1024 * 1024;
/// Starts the program `__PROGRAM__` (a quoted plain name) of the packages beside it. See the module's text for the flags.
const LAUNCHER: &str = r#"import os
import sys

here = os.path.abspath(__file__)

if not (sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode):
    os.execv(sys.executable, [sys.executable, "-I", "-S", "-B", here, *sys.argv[1:]])

import runpy
import site

packages = os.path.join(os.path.dirname(here), "packages")
site.setquit()
site.addsitedir(packages)
sys.argv[0] = os.path.join(packages, "bin", __PROGRAM__)
runpy.run_path(sys.argv[0], run_name="__main__")
"#;

/// What the main process read from the registry entry and the package index. The wheel is a file it downloaded into
/// [`DeviceState::acp_install_stage`]'s folder; this module trusts none of the rest until it has checked it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UvInstallRequest {
    pub archive: String,
    /// Arguments after the program, from the registry entry.
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// The wheel's file name, as the index lists it: uv reads the name, version and platform from it.
    pub file_name: String,
    pub key: String,
    pub label: String,
    /// The package's name, as the registry wrote it.
    pub package: String,
    pub publisher: String,
    /// Absolute path of the Python the agent runs with.
    pub python: String,
    /// [`tool_identity`] of `python` when the person confirmed; the install is refused if it is another file now.
    pub python_identity: String,
    /// The index's SHA-256 of the wheel, lowercase hex.
    pub sha256: String,
    /// The wheel's URL, as the index gave it.
    pub source: String,
    /// Absolute path of `uv`.
    pub uv: String,
    /// The same for `uv`.
    pub uv_identity: String,
    pub version: String,
}

/// A package name as the index compares them: lower case, with each run of `-`, `_` and `.` one `-`.
fn normalized(name: &str) -> String {
    let mut out = String::with_capacity(name.len());

    for c in name.chars() {
        if matches!(c, '-' | '_' | '.') {
            if !out.ends_with('-') {
                out.push('-');
            }
        } else {
            out.push(c.to_ascii_lowercase());
        }
    }

    out
}

fn valid_package_name(name: &str) -> bool {
    (1..=214).contains(&name.len())
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.ends_with(|c: char| c.is_ascii_alphanumeric())
        && plain_name(name)
}

/// Letters, digits, `-`, `_` and `.` only, and not a hidden name: safe as one path segment and in a quoted string.
fn plain_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// `<name>-<version>-<python>-<abi>-<platform>.whl` for this package and version, so uv cannot read another one from it.
fn valid_wheel_name(file: &str, package: &str, version: &str) -> bool {
    let Some(stem) = file.strip_suffix(".whl") else {
        return false;
    };
    let parts: Vec<&str> = stem.split('-').collect();

    // A sixth part is a build number, after the version.
    file.len() <= 255
        && file
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'+' | b'!'))
        && matches!(parts.len(), 5 | 6)
        && normalized(parts[0]) == normalized(package)
        && parts[1] == version
}

fn tool(
    text: &str,
    identity: &str,
    what: &str,
    named: impl Fn(&str) -> bool,
) -> Result<PathBuf, String> {
    let path = PathBuf::from(text);

    if !path.is_absolute()
        || !path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(named)
        || !fs::metadata(&path).is_ok_and(|meta| meta.is_file())
    {
        return Err(format!("{what} was not found at an absolute path"));
    }

    if tool_identity(&path).as_deref() != Some(identity) {
        return Err(format!("{what} is not the file it was when you confirmed (it was replaced, rewritten or re-pointed). Nothing was installed; try again"));
    }

    Ok(path)
}

fn validate(request: &UvInstallRequest) -> Result<(PathBuf, PathBuf), String> {
    if cfg!(windows) {
        return Err("installing a Python agent is not supported on Windows yet".into());
    }

    if request.sha256.len() != 64
        || !request
            .sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err("the package index gave no usable SHA-256 for this version".into());
    }

    if !valid_package_name(&request.package) {
        return Err("the package name is not a plain Python package name".into());
    }

    validate_provenance(
        &request.version,
        &request.publisher,
        &request.source,
        &request.env,
    )?;

    if !valid_wheel_name(&request.file_name, &request.package, &request.version) {
        return Err("the download is not a wheel of that package and version".into());
    }

    Ok((
        tool(&request.uv, &request.uv_identity, "uv", |name| name == "uv")?,
        tool(
            &request.python,
            &request.python_identity,
            "Python",
            |name| name.starts_with("python"),
        )?,
    ))
}

/// The wheel's own `METADATA`: the one file of that name in its one `.dist-info` folder.
fn wheel_metadata(wheel: &Path) -> Result<String, String> {
    let file = fs::File::open(wheel).map_err(|error| error.to_string())?;
    let mut zip =
        zip::ZipArchive::new(file).map_err(|_| "the download is not a wheel".to_owned())?;
    let mut found = None;

    for index in 0..zip.len() {
        let entry = zip.by_index(index).map_err(|error| error.to_string())?;
        // Compared whatever the case: a case-insensitive file system would merge two spellings.
        let name = entry
            .name()
            .map_err(|_| "the download holds a file whose name is not readable".to_owned())?
            .to_ascii_lowercase();

        if name
            .strip_suffix("/metadata")
            .is_some_and(|folder| folder.ends_with(".dist-info") && !folder.contains('/'))
            && found.replace(index).is_some()
        {
            return Err(
                "the download describes more than one package. Nothing was installed".into(),
            );
        }
    }

    let index = found.ok_or("the download does not describe its package")?;
    let mut text = String::new();

    zip.by_index(index)
        .map_err(|error| error.to_string())?
        .take(MAX_METADATA_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|_| "the package's description is not readable".to_owned())?;

    if text.len() as u64 > MAX_METADATA_BYTES {
        return Err("the package's description is too large".into());
    }

    Ok(text)
}

/// The values of a header in a `METADATA` file, whose headers end at the first empty line.
fn headers<'a>(metadata: &'a str, name: &'a str) -> impl Iterator<Item = &'a str> {
    metadata
        .lines()
        .take_while(|line| !line.is_empty())
        .filter_map(move |line| {
            let (key, value) = line.split_once(':')?;

            key.eq_ignore_ascii_case(name).then(|| value.trim())
        })
}

fn describes(metadata: &str, request: &UvInstallRequest) -> bool {
    headers(metadata, "Name")
        .next()
        .is_some_and(|name| normalized(name) == normalized(&request.package))
        && headers(metadata, "Version").next() == Some(request.version.as_str())
}

/// Refuses a package that requires something from an address (`name @ https://…`, `name @ git+…`): it comes with no hash of
/// the index, and a source checkout would run a build.
fn refuse_unverified_requirements(metadata: &str) -> Result<(), String> {
    match headers(metadata, "Requires-Dist").find(|requirement| requirement.contains('@')) {
        Some(requirement) => Err(format!(
            "the package depends on {} from an address that is not the package index, which cannot be checked. Nothing was installed",
            requirement.split('@').next().unwrap_or_default().trim()
        )),
        None => Ok(()),
    }
}

/// Runs `uv pip install` of `wheel` into `packages`, with an environment built from nothing.
fn run_uv(
    uv: &Path,
    python: &Path,
    packages: &Path,
    wheel: &Path,
    home: &Path,
    stage: &Path,
    limits: &Limits,
) -> Result<(), String> {
    let log = home.join("uv.log");
    let out = fs::File::create(&log).map_err(|error| error.to_string())?;
    let err = out.try_clone().map_err(|error| error.to_string())?;
    let mut command = Command::new(uv);

    command
        .args(["pip", "install", "--python"])
        .arg(python)
        .arg("--target")
        .arg(packages)
        .args([
            // Wheels alone: building a source distribution runs its code.
            "--only-binary",
            ":all:",
            "--no-config",
            "--no-sources",
            "--no-python-downloads",
            "--default-index",
            "https://pypi.org/simple",
            // Copies: a link would share the files with uv's cache, which goes with the staging folder.
            "--link-mode",
            "copy",
            "--compile-bytecode",
            "--no-progress",
            "--color",
            "never",
            "--cache-dir",
        ])
        .arg(home.join("cache"))
        .arg(wheel)
        .current_dir(home)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", home)
        .env("TMPDIR", home)
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err);

    // Its own process group, so what uv starts (the Python that compiles) goes with it.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);

    for name in PASSED_ENV.iter().chain(&CERTIFICATE_ENV) {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }

    supervise(command, "uv", &log, stage, limits)
}

/// The script `uvx <package>` would run: the one named like the package, or the package's only one. The names come from the
/// wheel's own entry points; the file is the one uv generated.
fn pick_program(packages: &Path, dist_info: &Path, package: &str) -> Result<String, String> {
    let entry_points = fs::read_to_string(dist_info.join("entry_points.txt")).unwrap_or_default();
    let mut names: Vec<&str> = Vec::new();
    let mut in_scripts = false;

    for line in entry_points.lines().map(str::trim) {
        if line.starts_with('[') {
            in_scripts = line == "[console_scripts]";
        } else if let Some((name, _)) = line.split_once('=').filter(|_| in_scripts) {
            names.push(name.trim());
        }
    }

    let program = names
        .iter()
        .find(|name| normalized(name) == normalized(package))
        .or(match names.as_slice() {
            [only] => Some(only),
            _ => None,
        })
        .ok_or(if names.is_empty() {
            "the package declares no program to start"
        } else {
            "the package starts several programs and none is named like it"
        })?;

    if !plain_name(program)
        || !fs::symlink_metadata(packages.join("bin").join(program))
            .is_ok_and(|meta| meta.is_file())
    {
        return Err("the program the package starts was not installed".into());
    }

    Ok((*program).to_owned())
}

/// The `.dist-info` folder of the installed package.
fn installed_info(packages: &Path, request: &UvInstallRequest) -> Result<PathBuf, String> {
    let wanted = format!("{}-{}", normalized(&request.package), request.version);

    fs::read_dir(packages)
        .map_err(|error| error.to_string())?
        .flatten()
        .find(|entry| {
            entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_suffix(".dist-info"))
                .and_then(|stem| stem.rsplit_once('-'))
                .is_some_and(|(name, version)| format!("{}-{version}", normalized(name)) == wanted)
        })
        .map(|entry| entry.path())
        .ok_or_else(|| "uv did not install the package it was asked for".to_owned())
}

impl DeviceState {
    /// Verifies, installs and registers `request`. Any refusal leaves no file behind.
    pub fn acp_install_uv(&self, request: UvInstallRequest) -> Result<AcpView, String> {
        self.acp_install_uv_within(request, &LIMITS)
    }

    fn acp_install_uv_within(
        &self,
        request: UvInstallRequest,
        limits: &Limits,
    ) -> Result<AcpView, String> {
        let (uv, python) = validate(&request)?;
        let staged = self.staged_archive(&request.archive)?;
        let (staged, stage_dir) = reserve_stage(&self.install_root(), &staged)?;
        let result = self.install_uv_staged(&request, &uv, &python, &staged, &stage_dir, limits);

        // uv's cache and anything half-installed go whatever happened; a successful install already moved its folder out.
        self.discard(&stage_dir);

        result
    }

    fn install_uv_staged(
        &self,
        request: &UvInstallRequest,
        uv: &Path,
        python: &Path,
        archive: &Path,
        stage_dir: &Path,
        limits: &Limits,
    ) -> Result<AcpView, String> {
        let file = fs::File::open(archive).map_err(|error| error.to_string())?;
        let size = file.metadata().map_err(|error| error.to_string())?.len();

        if size > limits.tarball_bytes {
            return Err(too_large(size, limits));
        }

        let (_, sha256) = bounded_digests(file, limits)?;

        if sha256 != request.sha256 {
            self.audit(json!({
                "at": now_ms(), "decision": "refused", "detail": format!("{} {}: hash mismatch", request.label, request.version),
                "status": "refused", "tool": "acp_install",
            }));

            return Err(format!(
                "The download does not match the hash the package index gave when you confirmed (expected {}, got {sha256}). Nothing was installed.",
                request.sha256
            ));
        }

        let wheel = stage_dir.join(&request.file_name);
        let prefix = stage_dir.join(UNPACKED_DIR);
        let packages = prefix.join(PACKAGES_DIR);
        let home = stage_dir.join(HOME_DIR);

        fs::rename(archive, &wheel).map_err(|error| error.to_string())?;
        create_private_dir(&prefix)?;
        create_private_dir(&packages)?;
        create_private_dir(&home)?;

        let metadata = wheel_metadata(&wheel)?;

        if !describes(&metadata, request) {
            return Err("the download is not the name and version that was pinned".into());
        }

        refuse_unverified_requirements(&metadata)?;
        run_uv(uv, python, &packages, &wheel, &home, stage_dir, limits)?;

        // uv opened the wheel by name: what it read is the wheel that was checked only if the bytes still match.
        let (_, after) = digests(&mut fs::File::open(&wheel).map_err(|error| error.to_string())?)?;

        if after != request.sha256 {
            return Err(
                "the download changed while it was being installed. Nothing was installed".into(),
            );
        }

        let dist_info = installed_info(&packages, request)?;
        let installed = fs::read_to_string(dist_info.join("METADATA"))
            .map_err(|_| "uv did not install the package it was asked for".to_owned())?;

        if !describes(&installed, request) {
            return Err("the installed package is not the name and version that was pinned".into());
        }

        let program = pick_program(&packages, &dist_info, &request.package)?;

        fs::write(
            prefix.join(LAUNCHER_FILE),
            // A plain name (`pick_program`), so the quotes are all it takes to make it a Python string.
            LAUNCHER.replace("__PROGRAM__", &format!("\"{program}\"")),
        )
        .map_err(|error| error.to_string())?;

        let tree = tree_hash(&prefix)?;
        let pin = AcpInstall {
            index_integrity: Some(format!("{INTEGRITY_PREFIX}{sha256}")),
            publisher: request.publisher.clone(),
            registry_env: request.env.keys().cloned().collect(),
            sha256,
            source: request.source.clone(),
            tree_sha256: Some(tree.clone()),
            version: request.version.clone(),
        };
        let final_dir = self
            .install_root()
            .join(&request.key)
            .join(install_dir_name(&pin));
        let mut args = vec![final_dir.join(LAUNCHER_FILE).to_string_lossy().into_owned()];

        args.extend(request.args.iter().cloned());

        let mut agent = AcpAgent {
            args,
            command: python.to_string_lossy().into_owned(),
            env: EnvVars(request.env.clone()),
            install: Some(pin),
            key: request.key.clone(),
            label: request.label.trim().to_owned(),
        };

        validate_agent(&agent)?;
        self.commit_install(&mut agent, &prefix, &final_dir)?;

        self.audit(json!({
            "at": now_ms(), "decision": "approved", "detail": format!("{} {} ({}) by {} sha256 {} tree {tree}", request.label, request.version, request.package, request.publisher, request.sha256),
            "status": "installed", "tool": "acp_install",
        }));
        self.emit(Event::Changed);

        Ok(self.acp_view())
    }
}

#[cfg(all(test, unix))]
#[path = "acp_install_uv_tests.rs"]
mod tests;
