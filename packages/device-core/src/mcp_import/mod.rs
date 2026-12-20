//! The MCP servers other coding agents keep in their config files, read for an "import from this computer" review.
//! This is only the reader: it opens a fixed list of files by tool id, parses the few keys it needs and sorts every
//! entry into what may leave this module and what may not. Nothing here sends or writes anything.
//!
//! The request names TOOL IDS and a scope, never a path. A user-level file is resolved the way the global instruction
//! files are (`global_instructions.rs`: links walked one at a time, nothing in a shared folder, at plan and again at
//! run). A project-level file is the fixed name at the top of a folder the person shared, reached without any link.
//! Both are opened without following a link swapped in since, must still be the approved regular, not hard-linked
//! file, and are at most [`MAX_FILE_BYTES`].
//!
//! The output type has no field that can hold a header value, an environment value or any text of a command: a value
//! is inspected while it streams past (does it hold `${`, is a command path relative) and dropped. `url` is set only
//! for a public `https` address that passed [`classify_url`]. A parse error is never repeated, since serde's own
//! messages quote the value they choked on: a refused file carries one of the fixed reasons below.

mod address;
mod classify;
mod commands;
mod parse;

use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::global_instructions::{
    regular_file, reopen, resolve_file, FileKind, Resolved, UNREADABLE,
};

use classify::read_entries;
use commands::read_commands;

pub use address::{classify_url, clean_name, key_like};
pub use commands::{CommandEntry, CommandListing, CommandRow, Launch, Skip};

pub const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// Servers in one file, across every section of it.
pub const MAX_ENTRIES: usize = 100;
/// Characters of a server, header or variable name.
pub const MAX_NAME_CHARS: usize = 64;
/// Header or variable names listed for one entry.
/// Files one plan may open.
const MAX_ITEMS: usize = 64;
const MAX_URL_BYTES: usize = 2048;

const TOO_LARGE: &str = "it is larger than 8 MiB";
const NOT_VALID: &str = "it is not valid JSON of the expected shape";
const TOO_MANY: &str = "it lists more than 100 servers";
const CHANGED: &str = "it changed while it was read";
const DUPLICATE_KEY: &str = "it names a server twice";
const UNSHARED: &str = "the folder is no longer shared";
const LINKED: &str = "it is reached through a link";
const NOT_JSON: &str = "it links to a file that is not JSON";
const JSON: FileKind = FileKind {
    extension: "json",
    refusal: NOT_JSON,
};

/// How a tool tells a command server from a remote one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Dialect {
    /// `type` is `stdio`, `http` or `sse`; no `type` means a command, and a `url` without one is a configuration
    /// error in the tool itself.
    Claude,
    /// `type` as above, but a `url` without one is a streamable HTTP server.
    Cursor,
    /// `command` is stdio, `url` is SSE, `httpUrl` is streamable HTTP; no `type`.
    Gemini,
    /// `command` is stdio, `serverUrl` or `url` is streamable HTTP; no `type`.
    Windsurf,
    /// `type` is required.
    VsCode,
}

/// One allowlisted tool: the id a request names and where its files are.
pub struct ToolFile {
    pub id: &'static str,
    /// Under the home folder; none when the tool's user file has no confirmed place.
    pub user: Option<&'static str>,
    /// At the top of a shared folder; none when the tool has no project file.
    pub project: Option<&'static str>,
    /// The key that holds the servers.
    servers_key: &'static str,
    /// Whether the user file also keeps per-project servers under `projects.<path>.mcpServers`.
    account_projects: bool,
    dialect: Dialect,
}

/// Every file this module may touch; nothing else is ever resolved. Each row follows the tool's own documentation
/// as of 2026-12-20. VS Code has no user file here: its place is not documented, so only `.vscode/mcp.json` is read.
pub const TOOLS: &[ToolFile] = &[
    ToolFile {
        id: "claude",
        user: Some(".claude.json"),
        project: Some(".mcp.json"),
        servers_key: "mcpServers",
        account_projects: true,
        dialect: Dialect::Claude,
    },
    ToolFile {
        id: "cursor",
        user: Some(".cursor/mcp.json"),
        project: Some(".cursor/mcp.json"),
        servers_key: "mcpServers",
        account_projects: false,
        dialect: Dialect::Cursor,
    },
    ToolFile {
        id: "gemini",
        user: Some(".gemini/settings.json"),
        project: Some(".gemini/settings.json"),
        servers_key: "mcpServers",
        account_projects: false,
        dialect: Dialect::Gemini,
    },
    ToolFile {
        id: "windsurf",
        user: Some(".codeium/windsurf/mcp_config.json"),
        project: None,
        servers_key: "mcpServers",
        account_projects: false,
        dialect: Dialect::Windsurf,
    },
    ToolFile {
        id: "vscode",
        user: None,
        project: Some(".vscode/mcp.json"),
        servers_key: "servers",
        account_projects: false,
        dialect: Dialect::VsCode,
    },
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    User,
    Project,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// Runs a program on this computer.
    Command,
    /// Dials an address.
    Remote,
    /// Neither could be told.
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    Sse,
    Http,
}

/// Why an entry is not importable as it stands, or what to look at. Fixed codes: no code carries a value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Issue {
    /// The address carries a login before the host.
    AddressUserinfo,
    /// The address has a query, where a key often sits.
    AddressQuery,
    AddressFragment,
    /// A path segment or host label looks like a key: see [`key_like`].
    AddressKeyLike,
    /// Not a public `https` address, or one that cannot be read safely.
    BadAddress,
    /// Private, loopback, a bare host name or plain `http`: only a server on this computer could reach it.
    NeedsThisComputer,
    /// A `${...}` the tool would expand; never expanded here.
    VarReference,
    /// A `${input:...}` the tool would prompt for; never prompted.
    InputsReference,
    Cwd,
    RelativeCommand,
    /// The command is missing, empty or not text.
    BadCommand,
    UnknownType,
    /// Neither a command nor an address.
    NoTransport,
    /// Both a command and an address, or two addresses.
    AmbiguousTransport,
    /// A name that is an object property name elsewhere (`__proto__`).
    ReservedName,
    /// A name with nothing left once control characters are removed.
    BadName,
    /// The same name an earlier entry of this file has.
    DuplicateName,
    /// An environment value holds `${...}`: kept as written by the later local import, never expanded. Not a
    /// reason to skip.
    EnvVarReference,
}

/// One server of a file, as the review shows it. There is no field for a header or environment value, a command or
/// its arguments.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    pub protocol: Option<Protocol>,
    /// Only for a public `https` address with nothing else wrong with the entry.
    pub url: Option<String>,
    pub header_names: Vec<String>,
    pub env_names: Vec<String>,
    pub issues: Vec<Issue>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Read,
    Missing,
    Refused,
}

/// What one file held. `file_hash` is for the main process only (it voids a review when the file changes) and never
/// goes to a page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing<T = Entry> {
    pub tool: &'static str,
    pub scope: Scope,
    pub folder_label: Option<String>,
    pub status: Status,
    pub reason: Option<&'static str>,
    pub file_hash: Option<String>,
    pub entries: Vec<T>,
}

struct Item {
    tool: &'static ToolFile,
    scope: Scope,
    /// The shared folder a project file is read from.
    folder: Option<PathBuf>,
    resolved: Resolved,
}

/// A planned read: which files, leading to which places. The prompt shows [`Plan::detail`]; [`Plan::run`] finds the
/// same files again or refuses them.
pub struct Plan {
    home: PathBuf,
    items: Vec<Item>,
    roots: Vec<PathBuf>,
}

/// Plans a read of `tools` (ids) at `scope` against `home` (the canonical home folder) and the shared `roots`
/// (canonical). An unknown id, a repeat, a path or an empty pick refuses the whole call. A project read looks in
/// every shared root.
pub fn plan(
    tools: &[&str],
    scope: Scope,
    home: Option<PathBuf>,
    roots: &[PathBuf],
) -> Result<Plan, String> {
    let home = home.ok_or("the home folder could not be found")?;

    if tools.is_empty() || tools.len() > TOOLS.len() {
        return Err("pick between one and five tools".into());
    }

    let mut picked: Vec<&'static ToolFile> = Vec::with_capacity(tools.len());

    for id in tools {
        let tool = TOOLS
            .iter()
            .find(|tool| tool.id == *id)
            .ok_or("only the listed tools can be read")?;

        if picked.iter().any(|earlier| earlier.id == tool.id) {
            return Err("a tool was picked twice".into());
        }

        picked.push(tool);
    }

    picked.sort_by_key(|tool| TOOLS.iter().position(|each| each.id == tool.id));

    let mut items = Vec::new();

    for tool in picked {
        match scope {
            Scope::User => {
                if let Some(relative) = tool.user {
                    items.push(Item {
                        tool,
                        scope,
                        folder: None,
                        resolved: resolve_file(&home, relative, &JSON, roots),
                    });
                }
            }
            Scope::Project => {
                if let Some(relative) = tool.project {
                    for root in roots {
                        items.push(Item {
                            tool,
                            scope,
                            folder: Some(root.clone()),
                            resolved: resolve_project(root, relative),
                        });
                    }
                }
            }
        }
    }

    if items.len() > MAX_ITEMS {
        return Err("too many files to read at once".into());
    }

    Ok(Plan {
        home,
        items,
        roots: roots.to_vec(),
    })
}

/// A project file: the fixed name inside a shared folder, reached through no link at all, a regular file that is not
/// hard-linked.
fn resolve_project(root: &Path, relative: &str) -> Resolved {
    let path = root.join(relative);
    let real = match std::fs::canonicalize(&path) {
        Ok(real) => real,
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            return Resolved::Missing
        }
        Err(_) => return Resolved::Refused(UNREADABLE),
    };

    if real != path {
        return Resolved::Refused(LINKED);
    }

    regular_file(real)
}

impl Plan {
    /// The prompt's text: every file by full path, and where a link really leads.
    pub fn detail(&self) -> String {
        self.items
            .iter()
            .map(|item| {
                let path = self.path_of(item);

                match &item.resolved {
                    Resolved::At(real, _) if *real != path => {
                        format!("  {} (links to {})", path.display(), real.display())
                    }
                    Resolved::At(..) => format!("  {}", path.display()),
                    Resolved::Missing => format!("  {} (not there)", path.display()),
                    Resolved::Refused(reason) => {
                        format!("  {} (refused: {reason})", path.display())
                    }
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn path_of(&self, item: &Item) -> PathBuf {
        match &item.folder {
            Some(folder) => folder.join(item.tool.project.unwrap_or_default()),
            None => self.home.join(item.tool.user.unwrap_or_default()),
        }
    }

    /// Reads every planned file against the shared folders saved now (`current`, canonical) as well as those it was
    /// planned with. A file that is not the one approved is refused, never read.
    pub fn run(&self, current: &[PathBuf]) -> Vec<Listing> {
        self.run_with(current, read_entries)
    }

    /// [`Self::run`] for the command servers of user-level files: the same files, opened the same way, read for what a local
    /// server is started from. For the local window's own review only (`commands.rs`); a page's read is [`Self::run`].
    pub fn run_commands(&self, current: &[PathBuf]) -> Vec<Listing<CommandEntry>> {
        // A plan of project files is a page's read; no command is ever taken from one.
        if self.items.iter().any(|item| item.scope != Scope::User) {
            return Vec::new();
        }

        self.run_with(current, read_commands)
    }

    fn run_with<T>(
        &self,
        current: &[PathBuf],
        read: impl Fn(&'static ToolFile, File) -> Result<(String, Vec<T>), &'static str>,
    ) -> Vec<Listing<T>> {
        let roots: Vec<PathBuf> = self.roots.iter().chain(current).cloned().collect();

        self.items
            .iter()
            .map(|item| {
                let (within, now) = match (&item.folder, item.tool.project) {
                    (Some(folder), Some(relative)) if current.contains(folder) => {
                        (folder.as_path(), resolve_project(folder, relative))
                    }
                    (Some(folder), _) => (folder.as_path(), Resolved::Refused(UNSHARED)),
                    (None, _) => (
                        self.home.as_path(),
                        resolve_file(
                            &self.home,
                            item.tool.user.unwrap_or_default(),
                            &JSON,
                            &roots,
                        ),
                    ),
                };
                let opened = reopen(&item.resolved, now, within);
                let label = item.folder.as_deref().map(folder_label);
                let listing = |status, reason, file_hash, entries| Listing {
                    tool: item.tool.id,
                    scope: item.scope,
                    folder_label: label.clone(),
                    status,
                    reason,
                    file_hash,
                    entries,
                };

                match opened {
                    Err(Resolved::Refused(reason)) => {
                        listing(Status::Refused, Some(reason), None, Vec::new())
                    }
                    Err(_) => listing(Status::Missing, None, None, Vec::new()),
                    Ok((_, size)) if size > MAX_FILE_BYTES => {
                        listing(Status::Refused, Some(TOO_LARGE), None, Vec::new())
                    }
                    Ok((handle, _)) => match read(item.tool, handle) {
                        Ok((hash, entries)) => listing(Status::Read, None, Some(hash), entries),
                        Err(reason) => listing(Status::Refused, Some(reason), None, Vec::new()),
                    },
                }
            })
            .collect()
    }
}

/// A shared folder's name for the review, cleaned like any other name.
fn folder_label(folder: &Path) -> String {
    let name = folder
        .file_name()
        .map(|name| clean_name(&name.to_string_lossy()))
        .unwrap_or_default();

    if name.is_empty() {
        "folder".into()
    } else {
        name
    }
}

fn note(issues: &mut Vec<Issue>, issue: Issue) {
    if !issues.contains(&issue) {
        issues.push(issue);
    }
}

#[cfg(test)]
mod command_tests;
#[cfg(test)]
mod tests;
