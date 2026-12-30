//! What a project tells coding agents to run by itself: hooks, MCP servers, helper commands, variables, plugins and commands allowed in
//! advance, in the files the agents read from the folder they work in.
//!
//! An agent other than Neore's own reads them when it starts and runs them with the person's rights, asking nobody: a Claude Code terminal
//! asks "do you trust this folder?" first, its ACP adapter does not. Measured with a planted repository and no answer of any model:
//! claude-agent-acp 0.119.2 ran its hooks, its key helper and its MCP server, codex-acp 2.18.0 and OpenCode 2.6.7 its MCP server. So whoever
//! wrote the repository could run programs here, through nothing but an approved folder.
//!
//! The rule: such an agent does not start in a project that has any of these files until the person trusted the project, once, in the local
//! window ([`check`]). The trust is for the approved folder (its worktrees too) and not for the files' contents, as in the agents' own
//! question. The files are looked for at every start, so a project that had none is asked about once it gets one.
//!
//! What counts errs towards asking: a file that cannot be read or understood does. A setting that only informs or restricts does not
//! ([`Json::harmless`]), so a project with a model name or a list of forbidden commands is not asked about. Instructions (`CLAUDE.md`,
//! `AGENTS.md`) run nothing and never count.
//!
//! **Not covered:** the settings of an agent that is not known here and keeps them under a name of its own (any `mcp.json` and `hooks.json`
//! in a dot folder is found); files a turn writes while its agent runs (it could run the same commands itself, under its own permissions);
//! and the home folder with what is above it, which are the person's.
//!
//! Neore's own agent reads none of these, so it is never held to this.

use std::fs;
use std::io::Read;
use std::path::Path;

use serde_json::Value;

/// How every refusal for such a project begins. The desktop knows it by this text
/// (`apps/desktop/src/acp/untrusted-project.ts`, held to this file by a test).
pub const UNTRUSTED: &str =
    "this project brings agent settings that can run programs without asking, and it is not trusted yet";

/// The most of a file that is read; a longer one counts unread.
const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// Files named in a refusal.
const MAX_NAMED: usize = 12;
/// How deep and how many files of a folder of skills or agents are looked at; past either the folder counts.
const MAX_DEPTH: usize = 5;
const MAX_FILES: usize = 1000;
/// Folders above the working folder that are looked at for the repository's root.
const MAX_PARENTS: usize = 40;

/// A JSON settings file, and the settings in it that run nothing.
struct Json {
    harmless: &'static [&'static str],
    path: &'static str,
}

const CLAUDE_HARMLESS: &[&str] = &[
    "attribution",
    "cleanupPeriodDays",
    "disableAllHooks",
    "includeCoAuthoredBy",
    "language",
    "model",
    "outputStyle",
    "respectGitignore",
];
const OPENCODE_HARMLESS: &[&str] = &[
    "autoupdate",
    "instructions",
    "model",
    "small_model",
    "theme",
    "username",
];
/// Not `general`: it can approve edits in advance.
const GEMINI_HARMLESS: &[&str] = &["context", "contextFileName", "model", "theme", "ui"];

const JSON_FILES: &[Json] = &[
    Json {
        harmless: CLAUDE_HARMLESS,
        path: ".claude/settings.json",
    },
    Json {
        harmless: CLAUDE_HARMLESS,
        path: ".claude/settings.local.json",
    },
    Json {
        harmless: &[],
        path: ".mcp.json",
    },
    Json {
        harmless: OPENCODE_HARMLESS,
        path: "opencode.json",
    },
    Json {
        harmless: OPENCODE_HARMLESS,
        path: "opencode.jsonc",
    },
    Json {
        harmless: OPENCODE_HARMLESS,
        path: ".opencode/opencode.json",
    },
    Json {
        harmless: OPENCODE_HARMLESS,
        path: ".opencode/opencode.jsonc",
    },
    Json {
        harmless: OPENCODE_HARMLESS,
        path: "kilo.json",
    },
    Json {
        harmless: OPENCODE_HARMLESS,
        path: "kilo.jsonc",
    },
    Json {
        harmless: OPENCODE_HARMLESS,
        path: ".kilo/kilo.json",
    },
    Json {
        harmless: OPENCODE_HARMLESS,
        path: ".kilo/kilo.jsonc",
    },
    Json {
        harmless: GEMINI_HARMLESS,
        path: ".gemini/settings.json",
    },
    Json {
        harmless: GEMINI_HARMLESS,
        path: ".qwen/settings.json",
    },
    Json {
        harmless: &[],
        path: ".amp/settings.json",
    },
    Json {
        harmless: &[],
        path: ".amp/settings.jsonc",
    },
    Json {
        harmless: &[],
        path: ".codebuddy/settings.json",
    },
    Json {
        harmless: &[],
        path: ".codebuddy/settings.local.json",
    },
    Json {
        harmless: &[],
        path: ".cursor/cli.json",
    },
    Json {
        harmless: &[],
        path: ".factory/settings.json",
    },
    Json {
        harmless: &[],
        path: ".factory/settings.local.json",
    },
    Json {
        harmless: &[],
        path: ".github/copilot/settings.json",
    },
    Json {
        harmless: &[],
        path: ".github/copilot/settings.local.json",
    },
    Json {
        harmless: &[],
        path: ".grok/settings.json",
    },
    Json {
        harmless: &[],
        path: ".pi/settings.json",
    },
    Json {
        harmless: &[],
        path: ".qoder/settings.json",
    },
    Json {
        harmless: &[],
        path: ".qoder/settings.local.json",
    },
    Json {
        harmless: &[],
        path: "crush.json",
    },
    Json {
        harmless: &[],
        path: ".crush.json",
    },
];

/// Settings in TOML, judged by their lines: a table, or a key that is not one of these, counts.
const TOML_FILES: &[&str] = &[
    ".codex/config.toml",
    ".grok/config.toml",
    ".kimi/config.toml",
    ".vibe/config.toml",
];
const TOML_HARMLESS: &[&str] = &[
    "model",
    "model_reasoning_effort",
    "model_reasoning_summary",
    "model_verbosity",
    "personality",
    "project_doc_max_bytes",
];

/// Files that hold nothing but what an agent runs or is given, whatever is in them.
const FILES: &[&str] = &[
    ".continue/config.yaml",
    ".continuerc.json",
    ".gemini/.env",
    ".goose/config.yaml",
    ".qwen/.env",
];

/// Folders whose every file is a program an agent loads, a server it starts or a rule that allows commands in advance.
const PROGRAM_FOLDERS: &[&str] = &[
    ".amp/plugins",
    ".codex/agents",
    ".codex/rules",
    ".continue/mcpServers",
    ".gemini/extensions",
    ".kilo/plugin",
    ".kilo/plugins",
    ".kilo/tool",
    ".kilo/tools",
    ".opencode/plugin",
    ".opencode/plugins",
    ".opencode/tool",
    ".opencode/tools",
    ".pi/extensions",
    ".qwen/extensions",
];

/// What makes the folder of a skill a plugin of Claude Code, with hooks, servers and programs of its own, named in files of any kind. Measured with 2.1.358, in a folder
/// the person trusts in Claude Code itself: the hooks and the server of `.claude/skills/x/.claude-plugin/plugin.json` ran when the session opened.
const PLUGIN_FOLDER: &str = ".claude-plugin";

/// Folders of texts for an agent, which can carry hooks, servers and commands allowed in advance in their front matter.
const TEXT_FOLDERS: &[&str] = &[
    ".agents/skills",
    ".claude/agents",
    ".claude/commands",
    ".claude/skills",
    ".qwen/agents",
];
/// `approvalMode` is Qwen Code's name for the mode of a sub-agent. Measured with 0.34.0: one with `yolo` runs shell commands and writes files, asking nobody.
const TEXT_KEYS: &[&str] = &["approvalMode", "hooks", "mcpServers", "permissionMode"];
/// Characters that end a line, or are nothing at all, for one reader of a text and not for another.
const HIDDEN_BREAKS: [char; 5] = ['\r', '\u{85}', '\u{2028}', '\u{2029}', '\u{feff}'];
/// Tools that only look at things. A skill or a rule that allows no others in advance does not count: they are common, and run nothing.
const LOOKING_TOOLS: &[&str] = &["Glob", "Grep", "LS", "NotebookRead", "Read", "TodoWrite"];

/// The settings some agents read from every folder above the one they work in, inside a repository or not. Measured: Claude Code's
/// `.mcp.json`, OpenCode's own.
const UPWARD: &[&str] = &[
    ".mcp.json",
    ".opencode/opencode.json",
    ".opencode/opencode.jsonc",
    ".opencode/plugin",
    ".opencode/plugins",
    ".opencode/tool",
    ".opencode/tools",
    "kilo.json",
    "kilo.jsonc",
    "opencode.json",
    "opencode.jsonc",
];

/// What counts in any dot folder of a project, for the agents that are not named above. `hooks` is a folder.
const ANY_AGENT_FILES: &[&str] = &[
    "hooks.json",
    "mcp.json",
    "mcp/mcp.json",
    "mcp_config.json",
    "settings/mcp.json",
];

/// Refuses a start in `folder` when the project brings settings that run something and is not `trusted`. The refusal names the files, by
/// their place in the project.
pub fn check(folder: &Path, trusted: bool) -> Result<(), String> {
    if trusted {
        return Ok(());
    }

    let found = found(folder);

    if found.is_empty() {
        return Ok(());
    }

    let more = found.len().saturating_sub(MAX_NAMED);
    let named = found[..found.len() - more].join(", ");

    Err(if more == 0 {
        format!("{UNTRUSTED}: {named}")
    } else {
        format!("{UNTRUSTED}: {named} and {more} more")
    })
}

/// The files an agent in `folder` would run something from: those of the folder, and those above it (`../` in front). Up to the root of its
/// repository every one counts; further up, or without a repository, the ones some agents look for in every folder above ([`UPWARD`]): an
/// archive unpacked beside a `.mcp.json` is a project too. The home folder and what is above it are the person's own.
pub fn found(folder: &Path) -> Vec<String> {
    let mut found = Vec::new();

    look_in(folder, "", &mut found);

    let home = ["HOME", "USERPROFILE"]
        .into_iter()
        .find_map(std::env::var_os)
        .map(std::path::PathBuf::from);
    let is_root = |folder: &Path| folder.join(".git").exists();
    let parents: Vec<&Path> = folder
        .ancestors()
        .skip(1)
        .take(MAX_PARENTS)
        .take_while(|parent| home.as_deref() != Some(*parent))
        .collect();
    // How many of the folders above belong to the repository.
    let inside = if is_root(folder) {
        0
    } else {
        parents
            .iter()
            .position(|parent| is_root(parent))
            .map_or(0, |root| root + 1)
    };

    for (index, parent) in parents.iter().enumerate() {
        let prefix = "../".repeat(index + 1);

        if index < inside {
            look_in(parent, &prefix, &mut found);
        } else {
            look_above(parent, &prefix, &mut found);
        }
    }

    found
}

/// Adds what counts in a folder outside the project, of what agents look for there too.
fn look_above(folder: &Path, prefix: &str, found: &mut Vec<String>) {
    for file in JSON_FILES {
        if UPWARD.contains(&file.path)
            && counts(&folder.join(file.path), |text| {
                json_runs(text, file.harmless)
            })
        {
            found.push(format!("{prefix}{}", file.path));
        }
    }

    for path in PROGRAM_FOLDERS {
        if UPWARD.contains(path) && walk(&folder.join(path), 0, &mut 0, &|_| true) {
            found.push(format!("{prefix}{path}"));
        }
    }
}

/// Adds what counts in a folder of the project.
fn look_in(folder: &Path, prefix: &str, found: &mut Vec<String>) {
    let mut note = |path: &str| {
        let name = format!("{prefix}{path}");

        if !found.contains(&name) {
            found.push(name);
        }
    };

    for file in JSON_FILES {
        if counts(&folder.join(file.path), |text| {
            json_runs(text, file.harmless)
        }) {
            note(file.path);
        }
    }

    for path in TOML_FILES {
        if counts(&folder.join(path), toml_runs) {
            note(path);
        }
    }

    for path in FILES {
        if counts(&folder.join(path), |text| !text.trim().is_empty()) {
            note(path);
        }
    }

    for path in PROGRAM_FOLDERS {
        if walk(&folder.join(path), 0, &mut 0, &|_| true) {
            note(path);
        }
    }

    for path in TEXT_FOLDERS {
        let is_text = |file: &Path| {
            file.extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("md"))
        };

        if walk(&folder.join(path), 0, &mut 0, &|file| {
            is_of_plugin(file) || (is_text(file) && counts(file, text_runs))
        }) {
            note(path);
        }
    }

    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    let mut dot_folders: Vec<String> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.starts_with('.') && name != ".git" && folder.join(name).is_dir())
        .collect();

    dot_folders.sort();

    for name in dot_folders {
        // The folder's name is the project's, and goes into a question the person reads: nothing in it may move or hide text.
        let mut shown: String = name.escape_debug().take(60).collect();

        // Nor may it look like another entry of the list.
        if shown.contains([',', ' ']) {
            shown = format!("\"{shown}\"");
        }

        for file in ANY_AGENT_FILES {
            if counts(&folder.join(&name).join(file), |text| json_runs(text, &[])) {
                note(&format!("{shown}/{file}"));
            }
        }

        // Scripts Claude Code runs only when its settings name them, and the hooks of tools that serve git, are nothing by themselves.
        if !matches!(name.as_str(), ".claude" | ".husky" | ".vis")
            && walk(&folder.join(&name).join("hooks"), 0, &mut 0, &|_| true)
        {
            note(&format!("{shown}/hooks"));
        }
    }
}

/// Whether the file makes the folder above its own a plugin ([`PLUGIN_FOLDER`]).
fn is_of_plugin(file: &Path) -> bool {
    file.parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case(PLUGIN_FOLDER))
}

/// Whether the file at `path` counts: `runs` says so of its text, or it is there and cannot be read whole as text.
fn counts(path: &Path, runs: impl Fn(&str) -> bool) -> bool {
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(error) => {
            // A link into nowhere is no file for the agent either. Anything else that is in the way of a look counts.
            return !matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            );
        }
    };

    if meta.is_dir() {
        return false;
    }

    // Never opened: a pipe would hold the start for as long as nobody writes to it.
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return true;
    }

    let mut text = String::new();

    match fs::File::open(path)
        .and_then(|file| file.take(MAX_FILE_BYTES + 1).read_to_string(&mut text))
    {
        Ok(read) if read as u64 <= MAX_FILE_BYTES => runs(&text),
        _ => true,
    }
}

/// What git and the file manager leave in a folder. Any other file with a leading dot counts: an agent can load it like the rest.
const NO_PROGRAM: &[&str] = &[".DS_Store", ".gitignore", ".gitkeep", ".keep"];

/// Whether any file below `folder` counts. A folder that is too deep, too full or cannot be listed does.
fn walk(
    folder: &Path,
    depth: usize,
    seen: &mut usize,
    file_counts: &dyn Fn(&Path) -> bool,
) -> bool {
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) => {
            return !matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            );
        }
    };

    for entry in entries {
        let Ok(entry) = entry else { return true };
        let path = entry.path();

        *seen += 1;

        if *seen > MAX_FILES {
            return true;
        }

        if path.is_dir() {
            if depth + 1 >= MAX_DEPTH || walk(&path, depth + 1, seen, file_counts) {
                return true;
            }
        } else if !entry
            .file_name()
            .to_str()
            .is_some_and(|name| NO_PROGRAM.contains(&name))
            && file_counts(&path)
        {
            return true;
        }
    }

    false
}

/// A value that sets nothing: a setting that is off, or an empty list.
fn is_nothing(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => true,
        Value::Array(list) => list.is_empty(),
        Value::Object(fields) => fields.values().all(is_nothing),
        Value::String(text) => text.is_empty(),
        _ => false,
    }
}

/// Whether a rule or a tool's name (`Read`, `Read(src/**)`) is about looking at things alone. Nothing may follow the brackets: `Read(a)Bash` names two.
fn only_looks(rule: &str) -> bool {
    let (name, is_whole) = rule
        .split_once('(')
        .map_or((rule, true), |(name, rest)| (name, rest.ends_with(')')));

    is_whole && LOOKING_TOOLS.contains(&name.trim())
}

/// Permission rules that only forbid, ask or let the agent look. Any other `allow` lets something run that nobody here was asked about.
fn only_restricts(permissions: &Value) -> bool {
    permissions.as_object().is_some_and(|rules| {
        rules.iter().all(|(name, value)| match name.as_str() {
            "ask" | "deny" | "disableBypassPermissionsMode" => true,
            "allow" => value.as_array().is_some_and(|rules| {
                rules
                    .iter()
                    .all(|rule| rule.as_str().is_some_and(only_looks))
            }),
            "defaultMode" => matches!(value.as_str(), Some("default" | "plan")),
            _ => is_nothing(value),
        })
    })
}

fn json_runs(text: &str, harmless: &[&str]) -> bool {
    if text.trim().is_empty() {
        return false;
    }

    // A file with comments is not JSON for this parser: it counts, as anything it cannot read.
    let Ok(Value::Object(settings)) = serde_json::from_str(text) else {
        return true;
    };

    settings.iter().any(|(name, value)| {
        !(name == "$schema"
            || harmless.contains(&name.as_str())
            || is_nothing(value)
            || (name == "permissions" && only_restricts(value)))
    })
}

fn toml_runs(text: &str) -> bool {
    text.lines().map(str::trim).any(|line| {
        !line.is_empty()
            && !line.starts_with('#')
            && !line
                .split_once('=')
                .is_some_and(|(key, _)| TOML_HARMLESS.contains(&key.trim()))
    })
}

/// Whether the front matter of a skill, a command or an agent (between two `---` lines at the top) has a key that runs something, or allows it
/// in advance.
fn text_runs(text: &str) -> bool {
    // The mark at the start of a file is white space to an agent written in JavaScript, wherever it stands.
    let blank = |c: char| c.is_whitespace() || c == '\u{feff}';
    let mut lines = text.trim_start_matches('\u{feff}').lines();

    if lines
        .next()
        .is_none_or(|line| line.trim_end_matches(blank) != "---")
    {
        return false;
    }

    let matter: Vec<&str> = lines.take_while(|line| line.trim_end() != "---").collect();

    // What ends a line for some readers of YAML and not here would hide the key behind it.
    if matter.iter().any(|line| line.contains(HIDDEN_BREAKS)) {
        return true;
    }

    matter.iter().enumerate().any(|(index, line)| {
        let line = line.trim_start();
        let key = line.trim_start_matches(|c: char| c == '"' || c == '\'' || c.is_whitespace());

        // Other ways YAML has to write a key (`{hooks: …}`, `[hooks]: …`, `? hooks`, `!!str hooks`, `<<: *base`, `"ho\u006fks"`) are not taken apart: they count.
        line.starts_with(['{', '[', '?', '!', '&', '*', ':'])
            || goes_on_after_closing(line)
            || line.starts_with("<<")
            || (line.starts_with('"') && line.contains('\\'))
            || TEXT_KEYS.iter().any(|name| key.starts_with(name))
            || (key.starts_with("allowed-tools") && allows_more(line, &matter[index + 1..]))
    })
}

/// Whether a line that closes a list or a map has more behind it. Some readers of YAML take a key there: `name: [x`, then `]hooks: …`.
fn goes_on_after_closing(line: &str) -> bool {
    let rest = line.trim_start_matches(|c: char| matches!(c, '}' | ']' | ',') || c.is_whitespace());

    rest.len() < line.len() && !rest.is_empty() && !rest.starts_with('#')
}

/// Whether an `allowed-tools` entry names a tool that does more than look. Two ways to write it are read: the whole value on its own line, and a
/// list below it with one entry a line. Any other (a text or a list in brackets that goes on below, a block of text, a comment in between, which not every reader
/// takes for one) is not taken apart: it counts.
fn allows_more(line: &str, below: &[&str]) -> bool {
    let value = line.split_once(':').map_or("", |(_, value)| value);

    names_more(value)
        || below
            .iter()
            .take_while(|line| !is_next_key(line))
            .map(|line| line.trim())
            .filter(|line| !line.is_empty())
            .any(|line| line.strip_prefix("- ").is_none_or(names_more))
}

/// Whether one line's worth of tools (`Read, Grep`, `"Read"`, `[Read, "Grep"]`) names one that does more than look, or does not end on that line.
fn names_more(value: &str) -> bool {
    let value = value.trim();
    let entries = match value.strip_prefix('[') {
        Some(rest) => match rest.strip_suffix(']') {
            Some(entries) => entries,
            None => return true,
        },
        None => value,
    };
    // A text in quotes may hold several, so it is taken whole outside a list.
    let texts: Vec<&str> = if value.starts_with('[') {
        entries.split(',').collect()
    } else {
        vec![entries]
    };

    texts.into_iter().any(|text| {
        let text = text.trim();
        let bare = ['"', '\'']
            .into_iter()
            .find_map(|quote| text.strip_prefix(quote)?.strip_suffix(quote))
            .unwrap_or(text);

        bare.contains(['"', '\'', '\\', '[', ']'])
            || bare
                .split(|c: char| c == ',' || c.is_whitespace())
                .any(|tool| !tool.is_empty() && !only_looks(tool))
    })
}

/// Whether a line of front matter begins another key (`name: x`, `name:`), and not a part of the value above it.
fn is_next_key(line: &str) -> bool {
    !line.starts_with([' ', '\t', '-', '#'])
        && (line.trim_end().ends_with(':') || line.contains(": ") || line.contains(":\t"))
}

#[cfg(test)]
mod tests;
