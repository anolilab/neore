//! Command (stdio) servers of other agents' USER-level config files, read for the local window's own review.
//!
//! This is the only place a command, its arguments or an environment value of one of those files is kept, and it is
//! reached only from the `device` window's channels: the page's read (`Plan::run`) never comes here, and the page's types
//! ([`super::Entry`], [`super::Listing`]) have no field for any of it. What leaves this module toward the window is a
//! [`CommandRow`]: the command line to show, variable NAMES, issues. The values live in a [`Launch`], which has no
//! `Serialize` and a `Debug` that prints counts only, and goes nowhere but the local server settings the person confirms.
//!
//! A project-level file is never read here (the plan is made for user files), and neither are the per-project servers of
//! Claude Code's own file (`projects.<path>.mcpServers`): they are scoped to a folder the person may not have approved
//! for a server to run in.

use std::collections::BTreeMap;
use std::fmt;
use std::fs::File;
use std::io::{Seek, SeekFrom};

use serde::Serialize;

use crate::actions::McpLaunch;
use crate::global_instructions::UNREADABLE;
use crate::mcp::{default_network, McpServerConfig};
use crate::sandbox::NetworkTier;

use super::address::has_hidden;
use super::classify::read_entries;
use super::parse::{parse_launch_file, Piece, RawLaunch};
use super::{Entry, Issue, Kind, Listing, Status, ToolFile, CHANGED};

/// Why a command server is not offered. Fixed codes, none carries a value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Skip {
    /// It is one of Claude Code's per-project servers.
    ProjectScoped,
    /// The command or a variable is not text, is too long to be kept, or a variable name is unusable or repeated.
    BadValue,
    /// The command or an argument holds a control, zero-width or direction-changing character: what is shown would not be
    /// what runs.
    HiddenCharacters,
    /// A name or a size this computer's server settings refuse (a name of 1 to 40 characters, a command of 1000 bytes, 50
    /// arguments, 50 variables).
    Unusable,
    /// Its name could share tool names with a server already set up here, or with one offered before it.
    NameCollision,
    /// This computer already holds as many servers as it may.
    ServerLimit,
    /// The sandbox cannot start it on this computer under the network tier it would get.
    CannotStart,
}

/// What a local server is started from. Values stay here.
#[derive(Clone, PartialEq, Eq)]
pub struct Launch {
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

impl fmt::Debug for Launch {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter
            .debug_struct("Launch")
            .field("args", &self.args.len())
            .field("env", &self.env.len())
            .finish_non_exhaustive()
    }
}

/// One command server as the window's review shows it: no variable value, and no command text unless it is offered.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRow {
    pub id: String,
    pub name: String,
    /// Whether the person may tick it.
    pub offered: bool,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub env_names: Vec<String>,
    /// The tier the server would get (the same default as one added in the window).
    pub network: NetworkTier,
    /// Whether it would start inside the OS sandbox. `false` only where the person allowed unsandboxed servers (or there is none).
    pub sandboxed: bool,
    /// Why the tier is not enforced for it, when it is not (see `McpServerStatus`).
    pub network_gap: Option<String>,
    pub issues: Vec<Issue>,
    pub skips: Vec<Skip>,
}

/// A command server read from a file, with what it is started from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandEntry {
    pub row: CommandRow,
    pub launch: Option<Launch>,
}

impl CommandEntry {
    fn new(entry: Entry, raw: Option<RawLaunch>) -> Self {
        let mut skips = Vec::new();
        let launch = match raw {
            None => {
                skips.push(Skip::ProjectScoped);

                None
            }
            Some(raw) => launch_of(raw, &mut skips),
        };
        let unhandled = entry
            .issues
            .iter()
            .any(|issue| *issue != Issue::EnvVarReference);
        let offered = launch.is_some() && skips.is_empty() && !unhandled;
        let (command, args) = match launch.as_ref().filter(|_| offered) {
            Some(launch) => (Some(launch.command.clone()), launch.args.clone()),
            None => (None, Vec::new()),
        };

        Self {
            row: CommandRow {
                id: entry.id,
                name: entry.name,
                offered,
                command,
                args,
                env_names: entry.env_names,
                network: default_network(),
                sandboxed: true,
                network_gap: None,
                issues: entry.issues,
                skips,
            },
            launch,
        }
    }

    /// Records how the server would start, as the settings view says it of a server already set up.
    pub fn note_launch(&mut self, launch: &McpLaunch) {
        self.row.sandboxed = launch.policy.is_some();
        self.row.network_gap = launch
            .policy
            .as_ref()
            .and_then(|policy| policy.network_gap.clone());
    }

    /// Takes the entry out of the offer, for the reason given; its command text goes with it.
    pub fn refuse(&mut self, skip: Skip) {
        self.row.offered = false;
        self.row.command = None;
        self.row.args.clear();

        if !self.row.skips.contains(&skip) {
            self.row.skips.push(skip);
        }
    }

    /// The local server this entry becomes, when it is offered and ticked.
    pub fn config(&self) -> Option<McpServerConfig> {
        let launch = self.launch.as_ref().filter(|_| self.row.offered)?;

        Some(McpServerConfig {
            args: launch.args.clone(),
            command: launch.command.clone(),
            env: launch.env.clone(),
            name: self.row.name.clone(),
            network: self.row.network,
        })
    }
}

/// Whether a command or an argument could be read as something other than what it is: a hidden character, or a space that is
/// not the ordinary one (it would look like a break between two arguments).
fn shows_wrong(text: &str) -> bool {
    has_hidden(text) || text.chars().any(|c| c.is_whitespace() && c != ' ')
}

fn launch_of(raw: RawLaunch, skips: &mut Vec<Skip>) -> Option<Launch> {
    let command = match raw.command {
        Some(Piece::Text(command)) => Some(command),
        Some(Piece::Over | Piece::Other) => {
            skips.push(Skip::BadValue);

            None
        }
        // A missing command is already an issue of the entry.
        None => None,
    };
    let args = match raw.args {
        Some(args) if args.bad => {
            skips.push(Skip::BadValue);

            Vec::new()
        }
        Some(args) => args.items,
        None => Vec::new(),
    };
    let env = match raw.env {
        Some(env) if env.bad => {
            skips.push(Skip::BadValue);

            BTreeMap::new()
        }
        Some(env) => env.pairs.into_iter().collect(),
        None => BTreeMap::new(),
    };
    let command = command?;

    if shows_wrong(&command) || args.iter().any(|arg| shows_wrong(arg)) {
        skips.push(Skip::HiddenCharacters);
    }

    skips.is_empty().then_some(Launch { command, args, env })
}

/// Reads one user file twice, the second time for what a local server is started from. A file that changed between the two
/// reads is refused (the hashes differ), so the entries and the values come from the same bytes.
pub(super) fn read_commands(
    tool: &'static ToolFile,
    handle: File,
) -> Result<(String, Vec<CommandEntry>), &'static str> {
    let mut again = handle.try_clone().map_err(|_| UNREADABLE)?;
    let (hash, entries) = read_entries(tool, handle)?;

    again.seek(SeekFrom::Start(0)).map_err(|_| UNREADABLE)?;

    let (second, launches) = parse_launch_file(tool, again)?;

    if second != hash {
        return Err(CHANGED);
    }

    let mut launches: Vec<Option<(String, RawLaunch)>> = launches.into_iter().map(Some).collect();
    let commands = entries
        .into_iter()
        .enumerate()
        .filter(|(_, entry)| entry.kind == Kind::Command)
        .map(|(index, entry)| {
            // The account servers come first in both reads, in the same order: a place past the second read's end is a
            // project's server, which is not offered.
            let raw = launches
                .get_mut(index)
                .and_then(Option::take)
                .filter(|(name, _)| *name == entry.name)
                .map(|(_, raw)| raw);

            CommandEntry::new(entry, raw)
        })
        .collect();

    Ok((hash, commands))
}

/// What the window is told about one file: no hash, no value.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandListing {
    pub tool: &'static str,
    pub status: Status,
    pub reason: Option<&'static str>,
    pub entries: Vec<CommandRow>,
}

impl CommandListing {
    pub fn of(listing: &Listing<CommandEntry>) -> Self {
        Self {
            tool: listing.tool,
            status: listing.status,
            reason: listing.reason,
            entries: listing
                .entries
                .iter()
                .map(|entry| entry.row.clone())
                .collect(),
        }
    }
}
