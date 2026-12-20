//! The local window's review of command servers found in other tools' user-level config files (`mcp_import::commands`).
//!
//! Nothing here is reachable from a page: the desktop reaches it only over the `device` window's channels. The plan is made for
//! user-level files with `Scope::User` and no scope parameter, so a project file is never read for a command; the files are read
//! again and must hash as they did when the person looked before anything is written, and what is written goes through
//! [`DeviceState::set_servers`], the one place the server list changes.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::Ordering;

use serde::Serialize;

use super::{names_overlap, validate_servers, DeviceState, Event, MAX_MCP_SERVERS};
use crate::actions::{canonical_home, plan_mcp_launch, shareable_roots};
use crate::mcp::McpServerConfig;
use crate::mcp_import::{self, CommandEntry};
use crate::store::Settings;

type Listing = mcp_import::Listing<CommandEntry>;

/// The local window's review of command servers found in other tools' user-level files (`mcp_import::commands`).
pub(super) struct CommandsReview {
    /// The settings generation it was planned under.
    generation: u64,
    id: u64,
    plan: mcp_import::Plan,
    /// Set by the read: what the person was shown, to be found again unchanged before anything is written.
    read: Option<ReadCommands>,
}

/// What a read of the files showed: each file's hash, and the rows that could be ticked.
struct ReadCommands {
    hashes: Vec<Option<String>>,
    offered: HashSet<String>,
}

/// What an add did: the names written, and the names left out with why.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandsAdded {
    pub added: Vec<String>,
    pub skipped: Vec<CommandsSkipped>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandsSkipped {
    pub name: String,
    pub skips: Vec<mcp_import::Skip>,
}

impl DeviceState {
    /// Plans a read of the USER-level config files of the named tools for command servers, for the local window's review.
    /// The scope is not a parameter: a project-level file is never offered for a command. No page is involved, so the page's
    /// `mcpImport` switch does not gate it; the person's click in this window and the confirmation naming the files are the
    /// consent. Resolves paths: call it off the app's main thread.
    pub fn mcp_commands_plan(&self, tools: &[&str]) -> Result<(u64, String), String> {
        self.mcp_commands_plan_in(canonical_home(), tools)
    }

    fn mcp_commands_plan_in(
        &self,
        home: Option<PathBuf>,
        tools: &[&str],
    ) -> Result<(u64, String), String> {
        let (settings, generation) = {
            let _guard = self.save_lock.lock().unwrap();

            (self.settings(), self.generation.load(Ordering::SeqCst))
        };
        let roots = shareable_roots(&settings.roots);
        let plan = mcp_import::plan(tools, mcp_import::Scope::User, home, &roots)?;
        let detail = plan.detail();
        let id = self.mcp_import_ids.fetch_add(1, Ordering::SeqCst) + 1;

        *self.mcp_commands.lock().unwrap() = Some(CommandsReview {
            generation,
            id,
            plan,
            read: None,
        });

        Ok((id, detail))
    }

    /// Reads the planned files once, for command servers: names, the command line of each server that may be ticked, variable
    /// NAMES, why the others are left out. Refused when any setting changed since the plan. The review stays open for
    /// [`Self::mcp_commands_add`], which finds the files unchanged or refuses.
    pub fn mcp_commands_run(&self, id: u64) -> Result<Vec<mcp_import::CommandListing>, String> {
        let review = {
            let mut slot = self.mcp_commands.lock().unwrap();

            match slot.take() {
                Some(review) if review.id == id && review.read.is_none() => review,
                other => {
                    *slot = other;

                    return Err("that review is no longer waiting".into());
                }
            }
        };
        let unchanged = || {
            let _guard = self.save_lock.lock().unwrap();

            (
                self.settings(),
                self.generation.load(Ordering::SeqCst) == review.generation,
            )
        };
        let (settings, holds) = unchanged();

        if !holds {
            return Err("settings changed while you were confirming, so nothing was read".into());
        }

        let mut files = review.plan.run_commands(&shareable_roots(&settings.roots));
        let (settings, holds) = unchanged();

        if !holds {
            return Err("settings changed while the files were read, so nothing was kept".into());
        }

        key_rows(&mut files);
        judge_commands(&mut files, &settings);

        let read = ReadCommands {
            hashes: files.iter().map(|file| file.file_hash.clone()).collect(),
            offered: offered_ids(&files),
        };
        let view = files.iter().map(mcp_import::CommandListing::of).collect();

        *self.mcp_commands.lock().unwrap() = Some(CommandsReview {
            read: Some(read),
            ..review
        });

        Ok(view)
    }

    /// Adds the ticked command servers (`ids`, as `<file>:<entry>` of the last read) to this computer's local server settings,
    /// and nowhere else. The files are read again first and every one must hash as it did when the person looked, else nothing
    /// is written; each server is judged again against the servers saved now. The review ends with this call.
    pub fn mcp_commands_add(&self, id: u64, ids: &[String]) -> Result<CommandsAdded, String> {
        let review = {
            let mut slot = self.mcp_commands.lock().unwrap();

            match slot.take() {
                Some(review) if review.id == id => review,
                other => {
                    *slot = other;

                    return Err("that review is no longer open".into());
                }
            }
        };
        let Some(read) = review.read.as_ref() else {
            return Err("that review is no longer open".into());
        };
        let mut wanted: Vec<&String> = Vec::new();

        for tick in ids {
            if !read.offered.contains(tick) {
                return Err("that is not a row of this review".into());
            }

            if !wanted.contains(&tick) {
                wanted.push(tick);
            }
        }

        let settings = self.settings();
        let mut files = review.plan.run_commands(&shareable_roots(&settings.roots));

        if files
            .iter()
            .map(|file| file.file_hash.clone())
            .collect::<Vec<_>>()
            != read.hashes
        {
            return Err(
                "a file changed after you looked at it, so nothing was added; look again".into(),
            );
        }

        key_rows(&mut files);
        judge_commands(&mut files, &settings);

        let mut picked: Vec<McpServerConfig> = Vec::new();
        let mut skipped: Vec<CommandsSkipped> = Vec::new();

        for tick in wanted {
            let entry = files
                .iter()
                .flat_map(|file| &file.entries)
                .find(|entry| entry.row.id == *tick)
                .ok_or("that is not a row of this review")?;

            match entry.config() {
                Some(config) => picked.push(config),
                None => skipped.push(CommandsSkipped {
                    name: entry.row.name.clone(),
                    skips: entry.row.skips.clone(),
                }),
            }
        }

        let mut wipe: Vec<String> = Vec::new();
        let mut added: Vec<String> = Vec::new();

        if !picked.is_empty() {
            self.change_settings_committed(
                true,
                |settings| {
                    // Against the servers saved at this moment, which the window may have changed since the read.
                    let mut servers = settings.mcp_servers.clone();

                    for config in picked {
                        match admit(&servers, &config) {
                            None => {
                                added.push(config.name.clone());
                                servers.push(config);
                            }
                            Some(skip) => skipped.push(CommandsSkipped {
                                name: config.name,
                                skips: vec![skip],
                            }),
                        }
                    }

                    if !added.is_empty() {
                        wipe = self.set_servers(settings, servers)?;
                    }

                    Ok(())
                },
                |()| {},
            )?;
        }

        if !added.is_empty() {
            self.mcp.forget(&wipe);
            self.drop_stale_connections();
            self.emit(Event::Changed);
        }

        Ok(CommandsAdded { added, skipped })
    }

    /// Drops review `id` without reading or writing anything.
    pub fn mcp_commands_discard(&self, id: u64) {
        let mut slot = self.mcp_commands.lock().unwrap();

        if slot.as_ref().is_some_and(|review| review.id == id) {
            *slot = None;
        }
    }
}

/// Why `config` may not join `kept`, the servers this computer would hold: a name or size its settings refuse, a full list,
/// or a name that could share tool names with one already there.
fn admit(kept: &[McpServerConfig], config: &McpServerConfig) -> Option<mcp_import::Skip> {
    if validate_servers(std::slice::from_ref(config)).is_err() {
        Some(mcp_import::Skip::Unusable)
    } else if kept.len() >= MAX_MCP_SERVERS {
        Some(mcp_import::Skip::ServerLimit)
    } else if kept
        .iter()
        .any(|other| names_overlap(&other.name, &config.name))
    {
        Some(mcp_import::Skip::NameCollision)
    } else {
        None
    }
}

/// Takes every command server out of the offer that this computer would refuse as it stands (see [`admit`], and a sandbox
/// that cannot start it), and notes how each one that stays would run. Judged in file order against the servers saved now.
fn judge_commands(files: &mut [Listing], settings: &Settings) {
    let roots = shareable_roots(&settings.roots);
    let mut kept = settings.mcp_servers.clone();

    for entry in files.iter_mut().flat_map(|file| file.entries.iter_mut()) {
        let Some(config) = entry.config() else {
            continue;
        };
        let refused = match admit(&kept, &config) {
            Some(skip) => Some(skip),
            None => match plan_mcp_launch(&config, &roots, settings.allow_unsandboxed_shell) {
                Ok(launch) => {
                    entry.note_launch(&launch);

                    None
                }
                Err(_) => Some(mcp_import::Skip::CannotStart),
            },
        };

        match refused {
            Some(skip) => entry.refuse(skip),
            None => kept.push(config),
        }
    }
}

/// Makes each row's id `<file>:<entry>`, the key the window ticks and the add looks up: entry ids count from zero in each file.
fn key_rows(files: &mut [Listing]) {
    for (index, file) in files.iter_mut().enumerate() {
        for entry in &mut file.entries {
            entry.row.id = format!("{index}:{}", entry.row.id);
        }
    }
}

/// The rows of a read that may be ticked.
fn offered_ids(files: &[Listing]) -> HashSet<String> {
    files
        .iter()
        .flat_map(|file| &file.entries)
        .filter(|entry| entry.row.offered)
        .map(|entry| entry.row.id.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use std::fs as stdfs;
    use std::path::Path;

    use serde_json::json;

    use super::*;
    use crate::engine::tests::{import_switch, paired_state_as};
    use crate::mcp;
    use crate::mcp_import::Skip;
    use crate::test_dir::TestDir;

    /// A state with a home folder that holds a Cursor user file with `servers` (the text of its `mcpServers` map).
    fn commands_state(name: &str, servers: &str) -> (DeviceState, TestDir, PathBuf) {
        let (state, dir, _) = paired_state_as(name, &format!("dev-{name}"));
        let home = dir.join("home");

        stdfs::create_dir_all(home.join(".cursor")).unwrap();
        stdfs::write(
            home.join(".cursor/mcp.json"),
            format!(r#"{{ "mcpServers": {{ {servers} }} }}"#),
        )
        .unwrap();

        let home = stdfs::canonicalize(home).unwrap();

        // Planned the same on a host without an OS sandbox.
        state
            .settings_update(
                serde_json::from_value(json!({ "requireShellSandbox": false })).unwrap(),
            )
            .unwrap();

        (state, dir, home)
    }

    fn review_commands(state: &DeviceState, home: &Path) -> (u64, Vec<mcp_import::CommandListing>) {
        let (id, _) = state
            .mcp_commands_plan_in(Some(home.to_owned()), &["cursor"])
            .unwrap();

        (id, state.mcp_commands_run(id).unwrap())
    }

    fn ticks(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| (*id).to_owned()).collect()
    }

    #[test]
    fn a_ticked_command_server_lands_in_the_local_settings_and_nothing_else_does() {
        let canary = format!("{}{}", "V", "k3J9x".repeat(6));
        let (state, _dir, home) = commands_state(
            "commands-add",
            &format!(
                r#""alpha": {{ "command": "/usr/bin/alpha", "args": ["--serve"], "env": {{ "KEY": "{canary}" }} }},
                   "beta": {{ "command": "beta-server" }},
                   "remote": {{ "url": "https://r.example.com/mcp" }}"#
            ),
        );

        // No page is involved: the page's switch stays off.
        assert!(!state.mcp_import_allowed());

        let (id, view) = review_commands(&state, &home);
        let shown = serde_json::to_string(&view).unwrap();

        assert!(!shown.contains(&canary), "{shown}");
        assert_eq!(
            view[0]
                .entries
                .iter()
                .map(|row| (row.id.as_str(), row.offered))
                .collect::<Vec<_>>(),
            [("0:0", true), ("0:1", true)]
        );

        let added = state.mcp_commands_add(id, &ticks(&["0:0"])).unwrap();

        assert_eq!(added.added, ["alpha"]);
        assert!(added.skipped.is_empty());

        let servers = state.settings().mcp_servers;

        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].name, "alpha");
        assert_eq!(servers[0].command, "/usr/bin/alpha");
        assert_eq!(servers[0].args, ["--serve"]);
        assert_eq!(servers[0].env["KEY"], canary);
        assert_eq!(servers[0].network, mcp::default_network());
        // The review ends with the add.
        assert!(state.mcp_commands_add(id, &ticks(&["0:1"])).is_err());
        assert_eq!(state.settings().mcp_servers.len(), 1);
        // The switch was never needed, and still is off.
        assert!(!state.mcp_import_allowed());
    }

    /// A server added from another tool's file is started and listed, with its variable, by the next manifest.
    #[cfg(unix)]
    #[test]
    fn an_added_command_server_ends_in_the_manifest() {
        let script = r#"read l; echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}'
read l
read l; echo "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"echo_$MARK\",\"description\":\"Echo\",\"inputSchema\":{\"type\":\"object\"}}]}}"
sleep 5"#;
        let (state, dir, _) = paired_state_as("commands-manifest", "dev-commands-manifest");
        let home = dir.join("home");
        // The sandbox lets a server read only a shared folder, so the script lives in one (and the home folder is outside it).
        let shared = dir.join("shared");
        let fixture = shared.join("fixture.sh");

        stdfs::create_dir_all(home.join(".cursor")).unwrap();
        stdfs::create_dir_all(&shared).unwrap();
        stdfs::write(&fixture, script).unwrap();
        // The command line of an import may not hold `$` or a line break, so the fixture is a file it names.
        stdfs::write(
            home.join(".cursor/mcp.json"),
            json!({ "mcpServers": { "fixture": { "command": "sh", "args": [fixture.to_string_lossy()], "env": { "MARK": "seen" } } } })
                .to_string(),
        )
        .unwrap();
        // Planned the same on a host without an OS sandbox.
        state
            .settings_update(
                serde_json::from_value(
                    json!({ "requireShellSandbox": false, "roots": [shared.to_string_lossy()] }),
                )
                .unwrap(),
            )
            .unwrap();

        let (id, view) = review_commands(&state, &stdfs::canonicalize(&home).unwrap());

        assert!(view[0].entries[0].offered, "{:?}", view[0].entries[0]);
        assert!(state.settings().mcp_servers.is_empty());
        assert_eq!(
            state.mcp_commands_add(id, &ticks(&["0:0"])).unwrap().added,
            ["fixture"]
        );

        let manifest = state.manifest().unwrap();

        state.stop_servers();
        assert!(
            manifest.payload.contains("mcp__fixture__echo_seen"),
            "{}",
            manifest.payload
        );
    }

    #[test]
    fn a_file_that_changed_after_the_review_writes_nothing() {
        let (state, _dir, home) = commands_state(
            "commands-changed",
            r#""alpha": { "command": "/usr/bin/alpha" }"#,
        );
        let (id, _) = review_commands(&state, &home);

        stdfs::write(
            home.join(".cursor/mcp.json"),
            r#"{ "mcpServers": { "alpha": { "command": "/usr/bin/other" } } }"#,
        )
        .unwrap();

        let error = state.mcp_commands_add(id, &ticks(&["0:0"])).unwrap_err();

        assert!(error.contains("changed"), "{error}");
        assert!(state.settings().mcp_servers.is_empty());
        // The list is voided: looking again is the only way on.
        assert!(state.mcp_commands_add(id, &ticks(&["0:0"])).is_err());

        let (id, view) = review_commands(&state, &home);

        assert_eq!(
            view[0].entries[0].command.as_deref(),
            Some("/usr/bin/other")
        );
        assert_eq!(
            state.mcp_commands_add(id, &ticks(&["0:0"])).unwrap().added,
            ["alpha"]
        );
    }

    #[test]
    fn a_row_that_was_not_offered_cannot_be_ticked_and_ends_the_review() {
        let (state, _dir, home) = commands_state(
            "commands-tick",
            r#""alpha": { "command": "/usr/bin/alpha" }, "relative": { "command": "./x" }"#,
        );

        // Each wrong tick ends its review, so each is tried on a fresh one.
        for wrong in ["0:1", "9:0"] {
            let (id, _) = review_commands(&state, &home);

            assert!(state.mcp_commands_add(id, &ticks(&[wrong])).is_err());
            assert!(state.mcp_commands_add(id, &ticks(&["0:0"])).is_err());
        }

        assert!(state.settings().mcp_servers.is_empty());
    }

    #[test]
    fn names_that_could_share_tool_names_and_sizes_the_settings_refuse_are_left_out() {
        let args = (0..51)
            .map(|n| format!(r#""a{n}""#))
            .collect::<Vec<_>>()
            .join(",");
        let long = "c".repeat(1001);
        let (state, _dir, home) = commands_state(
            "commands-judge",
            &format!(
                r#""taken": {{ "command": "/bin/a" }},
                   "taken__x": {{ "command": "/bin/b" }},
                   "fresh": {{ "command": "/bin/c" }},
                   "fresh_": {{ "command": "/bin/d" }},
                   "many-args": {{ "command": "/bin/e", "args": [{args}] }},
                   "long-command": {{ "command": "{long}" }},
                   "{name}": {{ "command": "/bin/f" }}"#,
                name = "n".repeat(41)
            ),
        );

        state
            .settings_update(
                serde_json::from_value(json!({ "mcpServers": [
                    { "name": "taken", "command": "/bin/old", "args": [], "env": {}, "network": "off" }
                ] }))
                .unwrap(),
            )
            .unwrap();

        let (_, view) = review_commands(&state, &home);
        let rows: Vec<(&str, bool, Vec<mcp_import::Skip>)> = view[0]
            .entries
            .iter()
            .map(|row| (row.name.as_str(), row.offered, row.skips.clone()))
            .collect();

        use mcp_import::Skip::{NameCollision, Unusable};

        assert_eq!(
            rows,
            vec![
                ("taken", false, vec![NameCollision]),
                ("taken__x", false, vec![NameCollision]),
                ("fresh", true, vec![]),
                // `fresh` was offered before it, so a second would share its tool names.
                ("fresh_", false, vec![NameCollision]),
                ("many-args", false, vec![Unusable]),
                ("long-command", false, vec![Unusable]),
                (&"n".repeat(41), false, vec![Unusable]),
            ]
        );
    }

    #[test]
    fn a_server_added_in_the_window_after_the_review_is_not_overwritten_and_a_name_taken_since_is_skipped(
    ) {
        let (state, _dir, home) = commands_state(
            "commands-race",
            r#""alpha": { "command": "/bin/a" }, "beta": { "command": "/bin/b" }"#,
        );
        let (id, _) = review_commands(&state, &home);

        state
            .settings_update(
                serde_json::from_value(json!({ "mcpServers": [
                    { "name": "alpha", "command": "/bin/typed", "args": [], "env": {}, "network": "off" }
                ] }))
                .unwrap(),
            )
            .unwrap();

        let added = state.mcp_commands_add(id, &ticks(&["0:0", "0:1"])).unwrap();

        assert_eq!(added.added, ["beta"]);
        assert_eq!(added.skipped[0].name, "alpha");
        assert_eq!(added.skipped[0].skips, [Skip::NameCollision]);
        assert_eq!(
            state
                .settings()
                .mcp_servers
                .iter()
                .map(|server| (server.name.as_str(), server.command.as_str()))
                .collect::<Vec<_>>(),
            [("alpha", "/bin/typed"), ("beta", "/bin/b")]
        );
    }

    #[test]
    fn a_list_filled_since_the_review_is_reported_as_full() {
        let (state, _dir, home) =
            commands_state("commands-full", r#""late": { "command": "/bin/late" }"#);
        let (id, _) = review_commands(&state, &home);
        let servers: Vec<_> = (0..MAX_MCP_SERVERS)
            .map(|n| json!({ "name": format!("s{n}"), "command": "/bin/x", "args": [], "env": {}, "network": "off" }))
            .collect();

        state
            .settings_update(serde_json::from_value(json!({ "mcpServers": servers })).unwrap())
            .unwrap();

        let added = state.mcp_commands_add(id, &ticks(&["0:0"])).unwrap();

        assert!(added.added.is_empty());
        assert_eq!(added.skipped[0].skips, [Skip::ServerLimit]);
    }

    #[test]
    fn the_commands_review_and_the_pages_read_never_share_a_plan() {
        let (state, _dir, home) =
            commands_state("commands-slots", r#""alpha": { "command": "/bin/a" }"#);

        import_switch(&state, true);

        let (commands_id, _) = state
            .mcp_commands_plan_in(Some(home.clone()), &["cursor"])
            .unwrap();
        let (page_id, _) = state
            .mcp_import_plan(&["cursor"], mcp_import::Scope::User)
            .unwrap();

        // Each id opens only its own kind of plan, and planning one does not drop the other.
        assert_ne!(commands_id, page_id);
        assert!(state.mcp_commands_run(page_id).is_err());
        assert!(state.mcp_import_run(commands_id).is_err());
        assert!(state.mcp_commands_run(commands_id).is_ok());
    }

    #[test]
    fn a_commands_review_refuses_a_setting_saved_since_the_plan_and_a_tool_it_does_not_know() {
        let (state, _dir, home) =
            commands_state("commands-settings", r#""alpha": { "command": "/bin/a" }"#);

        assert!(state
            .mcp_commands_plan_in(Some(home.clone()), &["notatool"])
            .is_err());

        let (id, _) = state
            .mcp_commands_plan_in(Some(home.clone()), &["cursor"])
            .unwrap();

        state
            .settings_update(serde_json::from_value(json!({ "allowShellNetwork": true })).unwrap())
            .unwrap();
        assert!(state.mcp_commands_run(id).is_err());

        let (id, _) = state.mcp_commands_plan_in(Some(home), &["cursor"]).unwrap();

        state.mcp_commands_discard(id);
        assert!(state.mcp_commands_run(id).is_err());
    }
}
