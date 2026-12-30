//! Files of a project that do something by themselves: judged by their place in it.
//!
//! [`is_kept_out`]: a program reads or runs it with nobody asking for that. An editor opens the folder, git makes a commit, a shell enters it, an agent
//! starts, a CI server sees a push, a package manager installs. These always wait for the person, and so does the name of a key (`secret_names.rs`). The files that
//! `project_settings.rs`, `agent/context.rs` and `protect.rs` name are held to be in here by tests beside each.
//!
//! [`runs_later`]: the person, or a tool of theirs, runs it as a normal step of the work. A rule that kept `package.json` and every test out would be of no
//! use, so these may be changed and the person is told which were.
//!
//! Names are compared without regard to letter case on every system, by the full fold (`ſ` is `s`, the Kelvin sign is `k`). No other character is written as an
//! ASCII letter under Unicode's normalisation, and every name here is ASCII, so nothing else can spell one.

use crate::secret_names::{folded, is_secret_path};

/// The names with a leading dot that only inform: every other one waits. Almost all are settings of a tool that acts by itself (`.git`, `.husky`, `.github`,
/// `.gitlab-ci.yml`, `.vscode`, `.idea`, `.claude`, `.mcp.json`, `.npmrc`, `.envrc`, `.mise.toml`, `.tool-versions`, `.zshrc`), and the next such tool brings one more.
const HARMLESS_DOT_NAMES: &[&str] = &[".editorconfig", ".gitkeep"];

/// The folder of notes on releases, whose Markdown files are part of ordinary work.
const NOTES_FOLDER: &str = ".changeset";

const KEPT_NAMES: &[&str] = &[
    // What an agent is told or given.
    "agent.md",
    "agents.md",
    "agents.override.md",
    "claude.local.md",
    "claude.md",
    "crush.json",
    "crush.local.md",
    "crush.md",
    "gemini.md",
    "hooks.json",
    "kilo.json",
    "kilo.jsonc",
    "mcp.json",
    "mcp_config.json",
    "opencode.json",
    "opencode.jsonc",
    "qwen.md",
    "replit.md",
    "warp.md",
    // CI.
    "action.yaml",
    "action.yml",
    "amplify.yml",
    "appveyor.yml",
    "azure-pipelines.yaml",
    "azure-pipelines.yml",
    "bitbucket-pipelines.yml",
    "bitrise.yml",
    "buildspec.yaml",
    "buildspec.yml",
    "circle.yml",
    "cloudbuild.json",
    "cloudbuild.yaml",
    "cloudbuild.yml",
    "codemagic.yaml",
    // Who has to approve a change, for the Git host.
    "codeowners",
    "jenkinsfile",
    "netlify.toml",
    "renovate.json",
    "renovate.json5",
    "vercel.json",
    "wercker.yml",
    // Git hooks.
    "captainhook.json",
    "hk.pkl",
    "lefthook-local.json",
    "lefthook-local.toml",
    "lefthook-local.yaml",
    "lefthook-local.yml",
    "lefthook.json",
    "lefthook.toml",
    "lefthook.yaml",
    "lefthook.yml",
    "prek.toml",
    "simple-git-hooks.cjs",
    "simple-git-hooks.js",
    "simple-git-hooks.json",
    // A folder with this file can pass for a repository, whose `config` git obeys in it.
    "head",
    // What a package manager obeys, runs, or takes a package from (every `.lock` is in `KEPT_ENDINGS`).
    "binding.gyp",
    "bunfig.toml",
    "gradle-wrapper.jar",
    "gradle-wrapper.properties",
    "go.sum",
    "npm-shrinkwrap.json",
    "nuget.config",
    "package-lock.json",
    "pip.conf",
    "pip.ini",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "pnpmfile.cjs",
    "pnpmfile.mjs",
    "uv.toml",
    "verification-metadata.xml",
    "yarn.config.cjs",
    // A folder's own tools, set as a shell enters it.
    "devbox.json",
    "devcontainer.json",
    "flake.nix",
    // Read as soon as the folder is shown.
    "autorun.inf",
    "desktop.ini",
    // Python runs these as it starts.
    "sitecustomize.py",
    "usercustomize.py",
];

/// Folders of these names, wherever they are: what a package manager applies to the packages it installs, and mise's settings and tasks.
const KEPT_FOLDERS: &[&str] = &["mise", "mise-tasks", "patches"];

/// Folders a tool fills with other people's code, which the next build or start runs. Git usually ignores them, and `ignored.rs` sees that; this is for a
/// project where it does not.
const FILLED_FOLDERS: &[&str] = &[
    ".nox",
    ".tox",
    ".venv",
    "__pycache__",
    "__pypackages__",
    "bower_components",
    "carthage",
    "dist-packages",
    "jspm_packages",
    "node_modules",
    "pods",
    "site-packages",
    "vendor",
    "venv",
    "virtualenv",
];

const KEPT_ENDINGS: &[&str] = &[
    ".code-workspace",
    ".lnk",
    ".lock",
    ".lockb",
    ".pth",
    ".pyc",
    ".scf",
    ".url",
];

const RUN_NAMES: &[&str] = &[
    "build",
    "build.bazel",
    "build.gradle",
    "build.gradle.kts",
    "build.rs",
    "build.sbt",
    "build.zig",
    "cargo.toml",
    "cmakelists.txt",
    "compose.yaml",
    "compose.yml",
    "composer.json",
    "conftest.py",
    "deno.json",
    "deno.jsonc",
    "docker-compose.yaml",
    "docker-compose.yml",
    "gemfile",
    "gnumakefile",
    "go.mod",
    "go.work",
    "gradle.properties",
    "gradlew",
    "gruntfile.js",
    "gulpfile.js",
    "justfile",
    "makefile",
    "mix.exs",
    "module.bazel",
    "mvnw",
    "noxfile.py",
    "nx.json",
    "package.json",
    "package.swift",
    "pipfile",
    "podfile",
    "pom.xml",
    "project.json",
    "project.pbxproj",
    "pyproject.toml",
    "rakefile",
    "setup.cfg",
    "setup.py",
    "taskfile.yaml",
    "taskfile.yml",
    "tasks.py",
    "tox.ini",
    "turbo.json",
    "vagrantfile",
    "workspace",
    "workspace.bazel",
];

const RUN_FOLDERS: &[&str] = &[
    "__tests__",
    "bin",
    "e2e",
    "scripts",
    "spec",
    "test",
    "tests",
];

const RUN_ENDINGS: &[&str] = &[
    ".bash",
    ".bat",
    ".bzl",
    ".cmake",
    ".cmd",
    ".command",
    ".csproj",
    ".gradle",
    ".gradle.kts",
    ".mk",
    ".props",
    ".ps1",
    ".sh",
    ".targets",
    ".zsh",
];

/// Words between the dots of a name (`vite.config.ts`, `a.test.tsx`) that say a tool runs it.
const RUN_WORDS: &[&str] = &["config", "conf", "setup", "spec", "test"];

fn names_of(relative: &str) -> Vec<String> {
    relative
        .split(['/', '\\'])
        .filter(|name| !name.is_empty())
        .map(folded)
        .collect()
}

fn ends_with_one(name: &str, endings: &[&str]) -> bool {
    endings.iter().any(|ending| name.ends_with(ending))
}

/// Whether the name is that of a folder a tool fills with other people's code.
pub(super) fn is_filled_folder(name: &str) -> bool {
    FILLED_FOLDERS.contains(&folded(name).as_str())
}

/// `requirements.txt`, `requirements-dev.txt`, `requirements/base.in`, `constraints.txt`: what pip installs.
fn is_pip_list(file: &str, folders: &[String]) -> bool {
    let is_named = |name: &str| name.starts_with("requirements") || name.starts_with("constraints");

    (file.ends_with(".txt") || file.ends_with(".in"))
        && (is_named(file) || folders.last().is_some_and(|folder| is_named(folder)))
}

/// Whether the file at this place in a project acts by itself, or holds a key. `relative` is written from the project's folder.
pub fn is_kept_out(relative: &str) -> bool {
    let names = names_of(relative);
    let Some((file, folders)) = names.split_last() else {
        return true;
    };

    let is_note = |folder: &String| folder == NOTES_FOLDER && file.ends_with(".md");
    let is_dot_kept =
        |name: &String| name.starts_with('.') && !HARMLESS_DOT_NAMES.contains(&name.as_str());

    is_dot_kept(file)
        || is_secret_path(&names.join("/"))
        || names.iter().any(|name| is_filled_folder(name))
        || folders.iter().any(|folder| {
            KEPT_FOLDERS.contains(&folder.as_str()) || (is_dot_kept(folder) && !is_note(folder))
        })
        || is_pip_list(file, folders)
        || KEPT_NAMES.contains(&file.as_str())
        || file.starts_with("jenkinsfile.")
        // `mise.toml`, `mise.local.toml`, `mise.production.toml`.
        || (file.starts_with("mise.") && file.ends_with(".toml"))
        || ends_with_one(file, KEPT_ENDINGS)
}

/// Whether the person's own work runs the file at this place in a project sooner or later: a build, a script, a test.
pub fn runs_later(relative: &str) -> bool {
    let names = names_of(relative);
    let Some((file, folders)) = names.split_last() else {
        return false;
    };
    let stem = file.split('.').next().unwrap_or_default();
    // `FooTest.java` is a test by its capital, which `contest.ts` has not.
    let written = relative.rsplit(['/', '\\']).next().unwrap_or_default();
    let written = written.split('.').next().unwrap_or_default();

    folders
        .iter()
        .any(|name| RUN_FOLDERS.contains(&name.as_str()))
        || RUN_NAMES.contains(&file.as_str())
        || ends_with_one(file, RUN_ENDINGS)
        || file.starts_with("dockerfile")
        || file.ends_with(".dockerfile")
        || file
            .split('.')
            .skip(1)
            .any(|word| RUN_WORDS.contains(&word))
        || ["Spec", "Test", "TestCase", "Tests"]
            .iter()
            .any(|word| written.ends_with(word))
        || ["spec", "test", "tests"].contains(&stem)
        || stem.starts_with("test_")
        || stem.ends_with("_test")
        || stem.ends_with("_spec")
}

#[cfg(test)]
mod tests;
