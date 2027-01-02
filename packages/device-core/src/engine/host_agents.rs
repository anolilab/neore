//! Coding agents (ACP) on a server this computer speaks for (ssh-environments.md §7, S7).
//!
//! The approvals are the same kind the computer's own agents have and are given in the same local window, but they
//! belong to the server: the agent's command is a path ON the server, and the folder is one of the folders shared
//! for it. The desktop's main process speaks the protocol with the agent (the whole session stack is the one the
//! computer's own agents use); `neore-host` on the server only owns the process, and the bytes between them travel
//! over the connection the server's calls already use. Nothing here starts anything on the server that the person did
//! not approve for that agent and that folder, and nothing is started on a server this computer is not connected to.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path};
use std::sync::Arc;
use std::time::Instant;

use serde::Serialize;
use serde_json::{json, Value};

use super::{now_ms, DeviceState, Event, SharedSink};
use crate::acp::{
    changes_program, folder_id, folder_label, validate_agent, validate_env_var, AcpAgent,
    AcpAgentView, AcpConsent, AcpUpdate, SpawnPlan, MAX_AGENTS, MAX_CONSENTS, MAX_ENV_VARS,
};
use crate::agent_policy::{check_gateway_start, GatewayStart};
use crate::ssh::{base64_encode_unpadded, AgentExit, AgentSink, RunningAgents};
use crate::store::Host;

/// How long a pass of `host_agent_check` lets a start through.
const HOST_CHECK_VALID: std::time::Duration = std::time::Duration::from_secs(120);

/// A server's folder for an agent: an absolute path on the server inside one of the folders shared for it. Checked
/// by text here, because this computer cannot canonicalise a path on another machine; the host resolves it on its own
/// filesystem and refuses what leaves the shared folders when it starts the agent.
pub(super) fn approved_folder(folder: &str, roots: &[String]) -> Result<String, String> {
    let trimmed = if folder.len() > 1 {
        folder.trim_end_matches('/')
    } else {
        folder
    };
    let path = Path::new(trimmed);

    if !trimmed.starts_with('/')
        || trimmed.len() > 1000
        || trimmed.contains(['\0', '\n', '\r'])
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
    {
        return Err(format!(
            "{folder}: use an absolute folder path on the server"
        ));
    }

    if !roots.iter().any(|root| path.starts_with(Path::new(root))) {
        return Err(format!(
            "{folder}: not inside a folder shared with this server. Share it first"
        ));
    }

    Ok(trimmed.to_owned())
}

/// The (agent, folder) pairs a server offers: labels and opaque ids, no path.
pub(crate) fn host_offers(host: &Host) -> Vec<Value> {
    host.acp_consents
        .iter()
        .filter_map(|consent| {
            let agent = host
                .acp_agents
                .iter()
                .find(|agent| agent.key == consent.agent_key)?;

            Some(json!({
                "agentKey": consent.agent_key, "agentLabel": agent.label,
                "folderId": consent.folder_id, "folderLabel": consent.folder_label,
            }))
        })
        .take(crate::acp_call::MAX_OFFERS)
        .collect()
}

/// What the local window lists of a server's agents: the same shape as the computer's own.
pub(crate) fn host_agent_views(host: &Host) -> Vec<AcpAgentView> {
    host.acp_agents
        .iter()
        .map(|agent| AcpAgentView {
            args: agent.args.clone(),
            command: agent.command.clone(),
            first_party: crate::acp::first_party(&agent.command, &agent.args),
            env_names: agent.env.names(),
            install: None,
            key: agent.key.clone(),
            label: agent.label.clone(),
            program: crate::acp::program_of(agent),
        })
        .collect()
}

/// The agent's own variables belong to one program; a variable that changes which code a program runs makes the
/// approvals of that agent stale.
fn apply_update(host: &mut Host, update: AcpUpdate) -> Result<(), String> {
    match update {
        AcpUpdate::SaveAgent {
            args,
            command,
            key,
            label,
        } => {
            let agent = AcpAgent {
                args,
                command,
                env: host
                    .acp_agents
                    .iter()
                    .find(|existing| existing.key == key)
                    .map(|existing| existing.env.clone())
                    .unwrap_or_default(),
                install: None,
                key,
                label,
            };

            validate_agent(&agent)?;

            match host
                .acp_agents
                .iter()
                .position(|existing| existing.key == agent.key)
            {
                Some(index) => {
                    // A different program is not the one the person approved these folders for.
                    if host.acp_agents[index].command != agent.command
                        || host.acp_agents[index].args != agent.args
                    {
                        host.acp_consents.retain(|c| c.agent_key != agent.key);
                    }

                    host.acp_agents[index] = agent;
                }
                None if host.acp_agents.len() >= MAX_AGENTS => {
                    return Err(format!("at most {MAX_AGENTS} agents"));
                }
                None => host.acp_agents.push(agent),
            }
        }
        AcpUpdate::RemoveAgent { key } => {
            host.acp_agents.retain(|agent| agent.key != key);
            host.acp_consents.retain(|c| c.agent_key != key);
        }
        AcpUpdate::Grant { agent_key, folder } => {
            if !host.acp_agents.iter().any(|agent| agent.key == agent_key) {
                return Err("that agent is not registered for this server".into());
            }

            let path = approved_folder(&folder, &host.roots)?;
            let folder_id = folder_id(&path);

            if host.acp_consents.len() >= MAX_CONSENTS {
                return Err(format!("at most {MAX_CONSENTS} approvals"));
            }

            if !host
                .acp_consents
                .iter()
                .any(|c| c.agent_key == agent_key && c.folder_id == folder_id)
            {
                host.acp_consents.push(AcpConsent {
                    agent_key,
                    folder_id,
                    folder_label: folder_label(&path),
                    folder_path: path,
                    starts_from_others: None,
                    starts_unattended: None,
                    unattended_rules: crate::request_rules::Rules::default(),
                });
            }
        }
        AcpUpdate::Revoke {
            agent_key,
            folder_id,
        } => {
            host.acp_consents
                .retain(|c| !(c.agent_key == agent_key && c.folder_id == folder_id));
        }
        AcpUpdate::SetEnv {
            agent_key: Some(agent_key),
            name,
            value,
        } => {
            validate_env_var(&name, &value)?;

            let agent = host
                .acp_agents
                .iter_mut()
                .find(|agent| agent.key == agent_key)
                .ok_or("that agent is not registered for this server")?;

            if !agent.env.0.contains_key(&name) && agent.env.0.len() >= MAX_ENV_VARS {
                return Err(format!("at most {MAX_ENV_VARS} variables"));
            }

            let moved = changes_program(&name) && agent.env.0.get(&name) != Some(&value);

            agent.env.0.insert(name, value);

            if moved {
                host.acp_consents.retain(|c| c.agent_key != agent_key);
            }
        }
        AcpUpdate::RemoveEnv {
            agent_key: Some(agent_key),
            name,
        } => {
            let agent = host
                .acp_agents
                .iter_mut()
                .find(|agent| agent.key == agent_key)
                .ok_or("that agent is not registered for this server")?;

            if agent.env.0.remove(&name).is_some() && changes_program(&name) {
                host.acp_consents.retain(|c| c.agent_key != agent_key);
            }
        }
        AcpUpdate::SetEnv { .. } | AcpUpdate::RemoveEnv { .. } => {
            return Err(
                "variables for every agent are set in this computer's own coding-agent section"
                    .into(),
            );
        }
        // The files a yes covers are kept for this computer's projects alone: no API key reaches a server.
        AcpUpdate::TrustProject {
            folder_id, trusted, ..
        } => {
            if !host.acp_consents.iter().any(|c| c.folder_id == folder_id) {
                return Err("that folder is not approved for any agent on this server".into());
            }

            if trusted {
                host.acp_trusted_projects.insert(folder_id);
            } else {
                host.acp_trusted_projects.remove(&folder_id);
            }
        }
    }

    forget_untrusted(host);

    Ok(())
}

/// The path of a folder an agent is approved for on this server.
pub(crate) fn approved_path(host: &Host, folder_id: &str) -> Result<String, String> {
    host.acp_consents
        .iter()
        .find(|consent| consent.folder_id == folder_id)
        .map(|consent| consent.folder_path.clone())
        .ok_or_else(|| "that folder is not approved for any agent on this server".into())
}

/// The trust in a project goes with the last approval of its folder.
pub(crate) fn forget_untrusted(host: &mut Host) {
    let consents = &host.acp_consents;

    host.acp_trusted_projects
        .retain(|id| consents.iter().any(|consent| &consent.folder_id == id));
}

/// Relays a running agent's output and end to the main process as engine events.
struct AgentRelay {
    agents: RunningAgents,
    handle: u64,
    sink: SharedSink,
}

impl AgentSink for AgentRelay {
    fn output(&self, stderr: bool, bytes: &[u8]) {
        (self.sink)(Event::HostAgent {
            data: base64_encode_unpadded(bytes),
            handle: self.handle,
            stream: if stderr { "stderr" } else { "stdout" },
        });
    }

    fn ended(&self, result: Result<AgentExit, String>) {
        self.agents.lock().unwrap().remove(&self.handle);

        let event = match result {
            Ok(exit) => Event::HostAgentEnded {
                code: exit.code,
                error: None,
                handle: self.handle,
                signal: exit.signal,
            },
            Err(error) => Event::HostAgentEnded {
                code: None,
                error: Some(error),
                handle: self.handle,
                signal: None,
            },
        };

        (self.sink)(event);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostAcpResult {
    pub agents: Vec<AcpAgentView>,
    pub consents: Vec<AcpConsent>,
}

impl DeviceState {
    /// The server a signed payload names, if it is one of this computer's.
    pub(crate) fn server_named_by(&self, payload: &str) -> Option<Host> {
        super::hosts::host_named_by(&self.settings(), payload)
    }

    fn paired_server(&self, device_id: &str) -> Result<Host, String> {
        self.settings()
            .hosts
            .into_iter()
            .find(|host| host.device_id == device_id)
            .ok_or_else(|| "that server is not paired with this computer".to_owned())
    }

    /// Registers, changes or removes a coding agent of a server, or approves it for one of the server's shared folders.
    /// Local window only, like the computer's own.
    pub fn host_acp_update(
        &self,
        device_id: &str,
        update: AcpUpdate,
    ) -> Result<HostAcpResult, String> {
        let host = self.change_settings(|settings| {
            let host = settings
                .hosts
                .iter_mut()
                .find(|host| host.device_id == device_id)
                .ok_or("that server is not paired with this computer")?;

            apply_update(host, update)?;

            Ok(host.clone())
        })?;

        // The approved pairs are in the server's manifest: the page sends a fresh one.
        self.emit(Event::Changed);

        Ok(HostAcpResult {
            agents: host_agent_views(&host),
            consents: host.acp_consents,
        })
    }

    /// What to start for `agent_key` on a server, in `folder`: the variables the person set (the computer's global ones,
    /// then the agent's own), and for Claude Code its entrypoint name. The server builds the rest of the environment
    /// itself, from its own. The pair must be one
    /// the person approved for this server.
    pub fn acp_host_spawn_plan(
        &self,
        device_id: &str,
        agent_key: &str,
        folder: &str,
    ) -> Result<(SpawnPlan, Host), String> {
        let host = self.paired_server(device_id)?;
        let agent = host
            .acp_agents
            .iter()
            .find(|agent| agent.key == agent_key)
            .ok_or("that agent is not registered for this server")?;

        if !host
            .acp_consents
            .iter()
            .any(|c| c.agent_key == agent_key && c.folder_path == folder)
        {
            return Err(format!(
                "{} is not approved for that folder on {}. Approve it in this window first",
                agent.label, host.name
            ));
        }

        let global = self.settings().acp_env;
        let mut env = crate::acp::agent_env(
            crate::acp::runs_claude_code(agent),
            BTreeMap::new(),
            &global,
            &agent.env,
        )?;

        // The entrypoint is the one value the desktop adds: a fixed name, nothing of this machine. It never takes a
        // start that fits the server's cap over it.
        if env.0.len() > crate::agent_host::MAX_ENV_VARS
            && !global.0.contains_key("CLAUDE_CODE_ENTRYPOINT")
            && !agent.env.0.contains_key("CLAUDE_CODE_ENTRYPOINT")
        {
            env.0.remove("CLAUDE_CODE_ENTRYPOINT");
        }
        let secret_names: BTreeSet<String> =
            global.0.keys().chain(agent.env.0.keys()).cloned().collect();
        // The server's `neore-host` resolves the sentinel (to the binary serving the connection), appends `--policy`
        // itself and moves the secret variables out of the environment onto the agent's standard input: this plan holds
        // the saved command and arguments and the person's variables, and nothing more.
        let first_party = crate::acp::first_party(&agent.command, &agent.args);
        let gateway_route = check_gateway_start(first_party, true, &env.0, None)?;

        // The request is for Neore's own agent: a variable set for it must not reach another agent, whose host would refuse the
        // name if it is an older one.
        if !first_party {
            env.0.remove(crate::agent_policy::MODEL_ROUTE_NAME);
        }

        let plan = SpawnPlan {
            args: agent.args.clone(),
            command: agent.command.clone(),
            cwd: folder.to_owned(),
            gateway_route,
            env,
            first_party,
            scratch: false,
            secret_names: secret_names.into_iter().collect(),
            secrets: None,
            secrets_line: None,
        };

        Ok((plan, host))
    }

    /// Checks that the host binary on a server is the one this build ships, when `agent_key` there is Neore's own agent (any
    /// other agent has nothing to check). Runs the status script over ssh and **never asks the person anything**, so a server
    /// that needs a passphrase and has no shared connection is refused with a plain message instead of waiting. It blocks on
    /// that ssh exec: call it off the app's main thread (the addon's async form). A pass lets one `host_agent_start` for the
    /// same agent through within [`HOST_CHECK_VALID`].
    pub fn host_agent_check(
        &self,
        device_id: &str,
        agent_key: &str,
        folder: &str,
    ) -> Result<(), String> {
        let (plan, host) = self.acp_host_spawn_plan(device_id, agent_key, folder)?;

        if !plan.first_party {
            return Ok(());
        }

        // Before any ssh: a server this computer is not connected to (disconnected, down) is not logged in to, which would leave
        // an authenticated master behind or hang, for a start that is refused anyway.
        self.connection(device_id)
            .filter(|link| link.is_alive())
            .ok_or_else(|| format!("this computer is not connected to {}", host.name))?;
        self.require_current_host_binary(&host)?;

        let mut passes = self.ssh.host_checks.lock().unwrap();
        let mine = passes
            .entry((device_id.to_owned(), agent_key.to_owned()))
            .or_default();

        mine.retain(|at| at.elapsed() <= HOST_CHECK_VALID);
        mine.push(Instant::now());

        Ok(())
    }

    /// Takes one pass `host_agent_check` left for this start: each check lets one start through, so overlapping starts of
    /// the same agent each use their own.
    fn take_host_check(&self, device_id: &str, agent_key: &str, name: &str) -> Result<(), String> {
        let mut passes = self.ssh.host_checks.lock().unwrap();
        let key = (device_id.to_owned(), agent_key.to_owned());
        let mine = passes.entry(key.clone()).or_default();

        mine.retain(|at| at.elapsed() <= HOST_CHECK_VALID);

        let used = mine.pop().is_some();

        if mine.is_empty() {
            passes.remove(&key);
        }

        if used {
            Ok(())
        } else {
            Err(format!(
                "Neore's own coding agent was not checked on {name} just before it started; start it again"
            ))
        }
    }

    /// Starts an approved agent on a connected server. Its output and its end arrive as [`Event::HostAgent`] and
    /// [`Event::HostAgentEnded`] under `handle`, which the caller chose and which must be unused. Returns what was
    /// planned, for the caller to scrub the user's variable values from what the agent says.
    pub fn host_agent_start(
        &self,
        device_id: &str,
        handle: u64,
        agent_key: &str,
        folder: &str,
    ) -> Result<SpawnPlan, String> {
        self.host_agent_start_with(device_id, handle, agent_key, folder, None)
    }

    /// [`Self::host_agent_start`] with the gateway token a mint gave this session, in a field of the start request of its
    /// own (never one of the person's variables, so the variable limit neither drops nor counts it). The host writes it to
    /// the agent's standard input. Refused, never ignored, unless the agent is Neore's own and the person chose the gateway
    /// route for it, so a token cannot reach an agent that was not meant to have it.
    pub fn host_agent_start_with(
        &self,
        device_id: &str,
        handle: u64,
        agent_key: &str,
        folder: &str,
        gateway: Option<&GatewayStart>,
    ) -> Result<SpawnPlan, String> {
        let (plan, host) = self.acp_host_spawn_plan(device_id, agent_key, folder)?;

        check_gateway_start(plan.first_party, true, &plan.env.0, gateway)?;

        // The first-party agent starts from the server's own host binary, which must be the one this build ships. Checked
        // by `host_agent_check` (ssh, off the main thread) just before; this call runs no ssh and only takes its mark.
        if plan.first_party {
            self.take_host_check(device_id, agent_key, &host.name)?;
        }

        let link = self
            .connection(device_id)
            .filter(|link| link.is_alive())
            .ok_or_else(|| format!("this computer is not connected to {}", host.name))?;

        if self.ssh.agents.lock().unwrap().contains_key(&handle) {
            return Err("that handle is in use".into());
        }

        // The host looks for the project's own agent settings and refuses the start when the person has not trusted them. A host from before
        // that would start the agent without looking.
        let trusted = plan.first_party || host.acp_trusted_projects.contains(&folder_id(&plan.cwd));

        if !trusted && !link.hello().project_settings {
            return Err(format!(
                "the host software on {} is too old to look at the project's own agent settings. Install it again in this window, or trust the project there",
                host.name
            ));
        }

        // The shell settings of this server ride along: the host builds the first-party agent's policy from them (a request
        // that leaves them out requires a sandbox and blocks the network). Other agents ignore them.
        let mut params = json!({
            "allowShellNetwork": host.allow_shell_network,
            "allowUnsandboxedShell": host.allow_unsandboxed_shell,
            "args": plan.args, "command": plan.command, "cwd": plan.cwd,
            "env": plan.env.0, "roots": host.roots, "trustsProject": trusted,
        });

        if let Some(gateway) = gateway {
            params["gatewayToken"] = json!(gateway.token);
            params["gatewayUrl"] = json!(gateway.url);
        }
        let relay = Arc::new(AgentRelay {
            agents: Arc::clone(&self.ssh.agents),
            handle,
            sink: Arc::clone(&self.sink),
        });
        // Registered before the request goes out, so an agent that ends at once finds its entry to remove.
        let request = {
            let mut agents = self.ssh.agents.lock().unwrap();

            agents.insert(handle, (Arc::clone(&link), 0));

            drop(agents);

            link.agent_start(&params, relay)
        };

        match request {
            Ok(request) => {
                if let Some(entry) = self.ssh.agents.lock().unwrap().get_mut(&handle) {
                    entry.1 = request;
                }
            }
            Err(error) => {
                self.ssh.agents.lock().unwrap().remove(&handle);

                return Err(error);
            }
        }

        self.audit(json!({
            "at": now_ms(), "decision": "approved", "detail": format!("{} in {}", agent_key, plan.cwd),
            "host": host.name, "status": "started", "tool": "acp_start",
        }));

        Ok(plan)
    }

    /// Bytes for a running agent's stdin; none close it.
    pub fn host_agent_write(&self, handle: u64, bytes: &[u8]) -> Result<(), String> {
        let (link, request) = self
            .ssh
            .agents
            .lock()
            .unwrap()
            .get(&handle)
            .cloned()
            .ok_or("that agent is not running")?;

        link.agent_write(request, bytes)
    }

    /// Stops an agent's whole process group on its server. Its end arrives as an event.
    pub fn host_agent_stop(&self, handle: u64) {
        let entry = self.ssh.agents.lock().unwrap().get(&handle).cloned();

        if let Some((link, request)) = entry {
            link.agent_stop(request);
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::test_dir::TestDir;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    use super::*;
    use crate::acp_call::AcpCommand;
    use crate::engine::now_ms;
    use crate::envelope::{self, Domain, Signed};
    use crate::ssh::{Hello, HostLink, RemoteOutcome, RemoteSandbox};
    use crate::store::{self, test_keychain, Pairing, Settings};

    const DESKTOP_SECRET: &str = "d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0";
    const HOST_SECRET: &str = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";

    #[test]
    fn a_folder_must_sit_inside_a_folder_shared_with_the_server() {
        let roots = vec!["/srv/work".to_owned()];

        assert_eq!(
            approved_folder("/srv/work/app/", &roots).unwrap(),
            "/srv/work/app"
        );
        assert_eq!(approved_folder("/srv/work", &roots).unwrap(), "/srv/work");
        assert!(approved_folder("/srv/other", &roots).is_err());
        assert!(approved_folder("/srv/workshop", &roots).is_err());
        assert!(approved_folder("/srv/work/../etc", &roots).is_err());
        assert!(approved_folder("srv/work", &roots).is_err());
        assert!(approved_folder("/srv/work/a\nb", &roots).is_err());
    }

    /// A connection that records the agents it was asked to start and keeps their sinks.
    struct Link {
        alive: AtomicBool,
        hello: Hello,
        started: Mutex<Vec<Value>>,
        sinks: Mutex<Vec<Arc<dyn AgentSink>>>,
        stopped: Mutex<Vec<u64>>,
        written: Mutex<Vec<(u64, Vec<u8>)>>,
    }

    impl Link {
        fn new() -> Arc<Link> {
            Arc::new(Link {
                alive: AtomicBool::new(true),
                hello: Hello {
                    agents: true,
                    platform: "linux".into(),
                    project_settings: true,
                    protocol: crate::host::PROTOCOL_VERSION,
                    sandbox: RemoteSandbox {
                        available: true,
                        detail: "Landlock".into(),
                    },
                    version: "0.1.0".into(),
                },
                started: Mutex::default(),
                sinks: Mutex::default(),
                stopped: Mutex::default(),
                written: Mutex::default(),
            })
        }
    }

    impl HostLink for Link {
        fn close(&self) {
            self.alive.store(false, Ordering::SeqCst);
        }

        fn exit_master(&self) {}

        fn hello(&self) -> &Hello {
            &self.hello
        }

        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }

        fn target(&self) -> Option<&crate::ssh::Target> {
            None
        }

        fn run(&self, _params: &Value, _wait: Duration) -> Result<RemoteOutcome, String> {
            Err("not used".into())
        }

        fn agent_start(&self, params: &Value, sink: Arc<dyn AgentSink>) -> Result<u64, String> {
            self.started.lock().unwrap().push(params.clone());
            self.sinks.lock().unwrap().push(sink);

            Ok(41)
        }

        fn agent_write(&self, handle: u64, bytes: &[u8]) -> Result<(), String> {
            self.written.lock().unwrap().push((handle, bytes.to_vec()));

            Ok(())
        }

        fn agent_stop(&self, handle: u64) {
            self.stopped.lock().unwrap().push(handle);
        }
    }

    fn server(device_id: &str) -> Host {
        Host {
            acp_agents: vec![AcpAgent {
                args: vec!["--acp".into()],
                command: "/opt/agent/bin/agent".into(),
                env: crate::acp::EnvVars::default(),
                install: None,
                key: "claude".into(),
                label: "Claude Code".into(),
            }],
            acp_consents: vec![AcpConsent {
                agent_key: "claude".into(),
                folder_id: folder_id("/srv/app"),
                folder_label: "app".into(),
                folder_path: "/srv/app".into(),
                starts_from_others: None,
                starts_unattended: None,
                unattended_rules: crate::request_rules::Rules::default(),
            }],
            acp_context: false,
            acp_trusted_projects: Default::default(),
            address: "build.example.com".into(),
            alternates: Vec::new(),
            allow_shell_network: false,
            allow_unsandboxed_shell: false,
            device_id: device_id.into(),
            forward_agent: false,
            identity_file: None,
            name: "build-box".into(),
            port: 22,
            roots: vec!["/srv/app".into()],
            secret: HOST_SECRET.into(),
            user: "deploy".into(),
        }
    }

    type Events = Arc<Mutex<Vec<Event>>>;

    /// A paired desktop and a server of the ids `test-desk` and `test-host`, connected over `link` when given.
    fn engine(test: &str, link: Option<&Arc<Link>>) -> (DeviceState, TestDir, Events) {
        test_keychain::install();

        let dir = TestDir::at(&format!("host-agents-{test}"));
        std::fs::create_dir_all(&dir).unwrap();
        store::save(
            &dir.join("device.json"),
            &Settings {
                hosts: vec![server(&format!("ha-{test}-host"))],
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: format!("ha-{test}-desk"),
                    secret: DESKTOP_SECRET.into(),
                }),
                ..Settings::default()
            },
        )
        .unwrap();

        let events: Events = Arc::default();
        let seen = Arc::clone(&events);
        let state = DeviceState::new(
            &dir,
            Box::new(move |event| seen.lock().unwrap().push(event)),
        );

        if let Some(link) = link {
            let link: Arc<dyn HostLink> = Arc::clone(link) as Arc<dyn HostLink>;

            state
                .ssh
                .connections
                .lock()
                .unwrap()
                .insert(format!("ha-{test}-host"), link);
        }

        (state, dir, events)
    }

    fn call(secret: &str, device_id: &str, tool: &str, input: Value) -> Signed {
        envelope::sign_value(
            secret,
            Domain::Call,
            &json!({
                "v": 1, "kind": "call", "callId": format!("call-{tool}-{device_id}"), "deviceId": device_id,
                "expiresAt": now_ms() + 60_000, "issuedAt": now_ms(), "nonce": "n",
                "input": input, "taintedBy": [], "threadTitle": "Deploy", "tool": tool,
            }),
        )
    }

    fn start_input(agent: &str, folder: &str) -> Value {
        json!({ "agentKey": agent, "folderId": folder_id(folder), "sessionId": "s1", "threadId": "t1" })
    }

    #[test]
    fn a_start_for_a_server_is_verified_with_its_secret_against_its_own_approvals() {
        let (state, _dir, _) = engine("prepare", None);
        let (host, desk) = ("ha-prepare-host", "ha-prepare-desk");
        let prepared = state
            .acp_prepare(&call(
                HOST_SECRET,
                host,
                "acp_start",
                start_input("claude", "/srv/app"),
            ))
            .unwrap();

        assert_eq!(prepared.device_id, host);
        assert_eq!(prepared.server.as_deref(), Some("build-box"));
        assert!(prepared.refusal.is_none(), "{:?}", prepared.refusal);

        let Some(AcpCommand::Start {
            agent_label,
            folder_path,
            ..
        }) = prepared.command
        else {
            panic!("expected a start");
        };

        // The label says where it runs; the folder is the one approved for the server.
        assert_eq!(agent_label, "Claude Code on build-box");
        assert_eq!(folder_path, "/srv/app");

        // A server's session runs elsewhere: the core does not track it, so a report cannot open it.
        assert!(!state.acp_session_opened("s1"));

        // The desktop's own secret does not sign for a server, and the server's does not sign for the desktop.
        assert!(state
            .acp_prepare(&call(
                DESKTOP_SECRET,
                host,
                "acp_start",
                start_input("claude", "/srv/app")
            ))
            .is_err());
        assert!(state
            .acp_prepare(&call(
                HOST_SECRET,
                desk,
                "acp_start",
                start_input("claude", "/srv/app")
            ))
            .is_err());

        // An approval for the server is nothing for this computer, and a pair the server lacks is refused.
        let own = state
            .acp_prepare(&call(
                DESKTOP_SECRET,
                desk,
                "acp_start",
                start_input("claude", "/srv/app"),
            ))
            .unwrap();

        assert!(own.command.is_none());
        assert_eq!(
            own.refusal.as_deref(),
            Some("not approved on this computer")
        );

        let unapproved = state
            .acp_prepare(&call(
                HOST_SECRET,
                host,
                "acp_start",
                start_input("claude", "/srv/other"),
            ))
            .unwrap();

        assert!(unapproved.command.is_none());
    }

    #[test]
    fn a_server_takes_a_context_only_under_its_own_switch_and_reports_it() {
        let (state, _dir, _) = engine("context", Some(&Link::new()));
        let (host, desk) = ("ha-context-host", "ha-context-desk");
        let send = |secret: &str, device: &str| {
            state
                .acp_prepare(&call(
                    secret,
                    device,
                    "acp_send",
                    json!({ "sessionId": "s1", "turnId": "u1", "text": "hi", "context": "guidance" }),
                ))
                .unwrap()
        };
        let manifest = |device: &str| -> Value {
            serde_json::from_str(&state.manifest_for(Some(device)).unwrap().payload).unwrap()
        };

        assert_eq!(
            send(HOST_SECRET, host).refusal.as_deref(),
            Some("context_off")
        );
        assert_eq!(manifest(host)["codexSearchOff"], true);
        assert_eq!(manifest(host)["acpContext"], false);
        assert_eq!(
            manifest(host)["protocol"],
            crate::envelope::BACKEND_PROTOCOL_VERSION
        );
        assert!(!state.acp_context_allowed(None));
        assert!(!state.acp_context_allowed(Some(host)));

        // The computer's own switch says nothing about a server.
        state
            .settings_update(serde_json::from_value(json!({ "acpContext": true })).unwrap())
            .unwrap();

        assert_eq!(
            send(HOST_SECRET, host).refusal.as_deref(),
            Some("context_off")
        );
        assert_eq!(manifest(host)["acpContext"], false);
        assert!(send(DESKTOP_SECRET, desk).refusal.is_none());
        assert!(state.acp_context_allowed(None));
        assert!(!state.acp_context_allowed(Some(host)));
        assert!(!state.acp_context_allowed(Some("not-a-server")));

        // Each target has an epoch of its own: the server's switch moves the server's and not the computer's.
        let (computer_epoch, server_epoch) =
            (state.guidance_epoch(None), state.guidance_epoch(Some(host)));

        state
            .settings_update(
                serde_json::from_value(json!({ "host": { "deviceId": host, "acpContext": true } }))
                    .unwrap(),
            )
            .unwrap();

        assert_eq!(state.guidance_epoch(None), computer_epoch);
        assert!(state.guidance_epoch(Some(host)) > server_epoch);

        let prepared = send(HOST_SECRET, host);

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Send { context: Some(ref context), .. }) if context == "guidance"
        ));
        assert_eq!(manifest(host)["acpContext"], true);
        assert!(state.acp_context_allowed(Some(host)));

        // And the server's switch needs nothing of the computer's: with the computer's off, the server still takes it.
        let (computer_epoch, server_epoch) =
            (state.guidance_epoch(None), state.guidance_epoch(Some(host)));

        state
            .settings_update(serde_json::from_value(json!({ "acpContext": false })).unwrap())
            .unwrap();

        // The computer's switch moves the computer's epoch, and a call for the server is not refused for it.
        assert!(state.guidance_epoch(None) > computer_epoch);
        assert_eq!(state.guidance_epoch(Some(host)), server_epoch);

        assert!(matches!(
            send(HOST_SECRET, host).command,
            Some(AcpCommand::Send { context: Some(ref context), .. }) if context == "guidance"
        ));
        assert_eq!(
            send(DESKTOP_SECRET, desk).refusal.as_deref(),
            Some("context_off")
        );
        // The lookup follows the same two switches.
        assert!(!state.acp_context_allowed(None));
        assert!(state.acp_context_allowed(Some(host)));
    }

    #[test]
    fn the_result_of_a_command_for_a_server_is_signed_with_the_servers_secret() {
        let (state, _dir, _) = engine("sign", None);
        let signed = call(
            HOST_SECRET,
            "ha-sign-host",
            "acp_cancel",
            json!({ "sessionId": "s1", "turnId": "u1" }),
        );
        let result = state.acp_sign(&signed, "accepted").unwrap();

        assert!(envelope::verify(
            HOST_SECRET,
            Domain::Result,
            &result.payload,
            &result.signature
        ));
        assert!(!envelope::verify(
            DESKTOP_SECRET,
            Domain::Result,
            &result.payload,
            &result.signature
        ));
        assert!(result.payload.contains("ha-sign-host"));
    }

    #[test]
    fn a_turn_post_is_signed_with_the_secret_of_the_device_it_names_and_no_other() {
        let (state, _dir, _) = engine("turn", None);
        let post = |device: &str| {
            format!(r#"{{"v":1,"kind":"turn","deviceId":"{device}","threadId":"t"}}"#)
        };

        assert_eq!(
            state.sign_turn(&post("ha-turn-host")).unwrap(),
            envelope::sign(HOST_SECRET, Domain::Turn, &post("ha-turn-host"))
        );
        assert_eq!(
            state.sign_turn(&post("ha-turn-desk")).unwrap(),
            envelope::sign(DESKTOP_SECRET, Domain::Turn, &post("ha-turn-desk"))
        );
        assert!(state.sign_turn(&post("someone-else")).is_err());
        assert!(state
            .sign_turn(r#"{"v":1,"kind":"call","deviceId":"ha-turn-host"}"#)
            .is_err());

        // The gateway token routes take plain turn payloads (`backend/lunora/acp/gateway-token-http.ts`): no signing code of
        // their own, so a mint's payload is signed like any post, for the device it names.
        let mint = r#"{"check":"gateway_mint","deviceId":"ha-turn-host","folderId":"f1","issuedAt":1,"kind":"turn","mintId":"m1","sessionId":"s1","v":1}"#;

        assert_eq!(
            state.sign_turn(mint).unwrap(),
            envelope::sign(HOST_SECRET, Domain::Turn, mint)
        );
    }

    #[test]
    fn a_removal_notice_holds_with_the_secret_of_the_device_it_names_and_no_other() {
        let (state, _dir, _) = engine("removed", None);
        let notice = |device: &str| {
            format!(r#"{{"v":1,"kind":"removed","deviceId":"{device}","removedAt":1}}"#)
        };
        let holds = |device: &str, secret: &str, named: &str| {
            let signature = envelope::sign(secret, Domain::Removed, &notice(named));

            state.removal_notice_holds(device, &notice(named), &signature)
        };

        assert!(holds("ha-removed-host", HOST_SECRET, "ha-removed-host"));
        assert!(holds("ha-removed-desk", DESKTOP_SECRET, "ha-removed-desk"));
        // The computer's own secret says nothing about its server, nor the server's about the computer.
        assert!(!holds("ha-removed-host", DESKTOP_SECRET, "ha-removed-host"));
        assert!(!holds("ha-removed-desk", HOST_SECRET, "ha-removed-desk"));
        assert!(!holds("ha-removed-desk", HOST_SECRET, "ha-removed-host"));
        assert!(!holds("someone-else", DESKTOP_SECRET, "someone-else"));
    }

    #[test]
    fn a_servers_manifest_carries_its_own_offers_and_not_the_computers() {
        let (state, _dir, _) = engine("manifest", Some(&Link::new()));
        let signed = state.manifest_for(Some("ha-manifest-host")).unwrap();
        let manifest: Value = serde_json::from_str(&signed.payload).unwrap();

        assert!(envelope::verify(
            HOST_SECRET,
            Domain::Manifest,
            &signed.payload,
            &signed.signature
        ));
        assert_eq!(manifest["acpOffers"][0]["agentKey"], "claude");
        assert_eq!(manifest["acpOffers"][0]["agentLabel"], "Claude Code");
        // No path, no command line.
        assert!(!signed.payload.contains("/opt/agent"));
        assert_eq!(manifest["acpOffers"].as_array().unwrap().len(), 1);
    }

    /// The server looks at the project's files and refuses; the desktop says whether the person trusts it, and asks nothing of a server that would
    /// not look.
    #[test]
    fn a_server_is_told_whether_the_person_trusts_the_project() {
        let link = Link::new();
        let (state, _dir, _) = engine("trust", Some(&link));
        let host = "ha-trust-host";
        let folder_id = folder_id("/srv/app");
        let trust = |folder_id: &str, trusted: bool| {
            state.host_acp_update(
                host,
                AcpUpdate::TrustProject {
                    files: None,
                    folder_id: folder_id.to_owned(),
                    trusted,
                },
            )
        };
        let sent = |handle: u64| {
            state
                .host_agent_start(host, handle, "claude", "/srv/app")
                .unwrap();

            link.started.lock().unwrap().last().unwrap()["trustsProject"].clone()
        };

        assert_eq!(sent(1), json!(false));
        assert!(trust("0123456789abcdef", true).is_err());
        trust(&folder_id, true).unwrap();
        assert_eq!(sent(2), json!(true));
        trust(&folder_id, false).unwrap();
        assert_eq!(sent(3), json!(false));

        // The trust goes with the approval.
        trust(&folder_id, true).unwrap();
        state
            .host_acp_update(
                host,
                AcpUpdate::Revoke {
                    agent_key: "claude".into(),
                    folder_id: folder_id.clone(),
                },
            )
            .unwrap();
        state
            .host_acp_update(
                host,
                AcpUpdate::Grant {
                    agent_key: "claude".into(),
                    folder: "/srv/app".into(),
                },
            )
            .unwrap();
        assert_eq!(sent(4), json!(false));
    }

    #[test]
    fn a_server_from_before_the_question_starts_no_agent_in_a_project_nobody_trusts() {
        let mut link = Link::new();

        Arc::get_mut(&mut link).unwrap().hello.project_settings = false;

        let (state, _dir, _) = engine("trust-old", Some(&link));
        let host = "ha-trust-old-host";

        assert!(state
            .host_agent_start(host, 1, "claude", "/srv/app")
            .unwrap_err()
            .contains("too old"));
        assert!(link.started.lock().unwrap().is_empty());

        state
            .host_acp_update(
                host,
                AcpUpdate::TrustProject {
                    files: None,
                    folder_id: folder_id("/srv/app"),
                    trusted: true,
                },
            )
            .unwrap();
        assert!(state
            .host_agent_start(host, 1, "claude", "/srv/app")
            .is_ok());
    }

    #[test]
    fn an_agent_starts_only_for_an_approved_pair_on_a_connected_server() {
        let link = Link::new();
        let (state, _dir, events) = engine("start", Some(&link));
        let host = "ha-start-host";

        // Not approved for that folder, not registered, and not a server of this computer: nothing is sent.
        assert!(state
            .host_agent_start(host, 1, "claude", "/srv/app/other")
            .is_err());
        assert!(state.host_agent_start(host, 1, "nope", "/srv/app").is_err());
        assert!(state
            .host_agent_start("ha-start-stranger", 1, "claude", "/srv/app")
            .is_err());
        assert!(link.started.lock().unwrap().is_empty());

        let plan = state
            .host_agent_start(host, 7, "claude", "/srv/app")
            .unwrap();

        assert_eq!(plan.command, "/opt/agent/bin/agent");

        let started = link.started.lock().unwrap();

        // Only the person's variables and Claude Code's entrypoint travel: the host builds the rest from its own.
        assert_eq!(
            started[0]["env"],
            json!({ "CLAUDE_CODE_ENTRYPOINT": "neore" })
        );
        assert_eq!(started[0]["cwd"], "/srv/app");
        assert_eq!(started[0]["roots"], json!(["/srv/app"]));
        assert_eq!(started[0]["args"], json!(["--acp"]));
        drop(started);

        // Output and the end arrive as events under the caller's handle.
        let sink = Arc::clone(&link.sinks.lock().unwrap()[0]);

        sink.output(false, b"hi");
        sink.output(true, b"oops");
        sink.ended(Ok(AgentExit {
            code: Some(0),
            signal: None,
        }));

        let events = events.lock().unwrap();
        let relayed: Vec<String> = events
            .iter()
            .filter_map(|event| match event {
                Event::HostAgent {
                    data,
                    handle: 7,
                    stream,
                } => Some(format!("{stream}:{data}")),
                _ => None,
            })
            .collect();

        assert_eq!(relayed, ["stdout:aGk", "stderr:b29wcw"]);
        assert!(events.iter().any(|event| matches!(
            event,
            Event::HostAgentEnded {
                handle: 7,
                code: Some(0),
                ..
            }
        )));
        drop(events);

        // It has ended, so it can no longer be written to.
        assert!(state.host_agent_write(7, b"x").is_err());

        // Input and stop reach the connection under the request id it gave.
        state
            .host_agent_start(host, 8, "claude", "/srv/app")
            .unwrap();
        state.host_agent_write(8, b"line\n").unwrap();
        state.host_agent_stop(8);

        assert_eq!(
            link.written.lock().unwrap().as_slice(),
            [(41, b"line\n".to_vec())]
        );
        assert_eq!(link.stopped.lock().unwrap().as_slice(), [41]);
    }

    #[test]
    fn nothing_starts_on_a_server_this_computer_is_not_connected_to() {
        let (state, _dir, _) = engine("offline", None);
        let error = state
            .host_agent_start("ha-offline-host", 1, "claude", "/srv/app")
            .unwrap_err();

        assert!(error.contains("not connected to build-box"), "{error}");
    }

    #[test]
    fn a_servers_approvals_are_edited_for_that_server_and_inside_its_shared_folders() {
        let (state, _dir, _) = engine("update", None);
        let host = "ha-update-host";
        let grant = |folder: &str| AcpUpdate::Grant {
            agent_key: "claude".into(),
            folder: folder.into(),
        };

        assert!(state.host_acp_update(host, grant("/etc")).is_err());

        let view = state.host_acp_update(host, grant("/srv/app/sub")).unwrap();

        assert_eq!(view.consents.len(), 2);
        // The computer's own lists are untouched.
        assert!(state.settings().acp_consents.is_empty());

        // A different program is not the one the folders were approved for.
        let view = state
            .host_acp_update(
                host,
                AcpUpdate::SaveAgent {
                    args: vec![],
                    command: "/tmp/other".into(),
                    key: "claude".into(),
                    label: "Claude Code".into(),
                },
            )
            .unwrap();

        assert!(view.consents.is_empty());
        // Variables for every agent are set for the computer, not per server.
        assert!(state
            .host_acp_update(
                host,
                AcpUpdate::SetEnv {
                    agent_key: None,
                    name: "A".into(),
                    value: "b".into()
                }
            )
            .is_err());
        assert!(state
            .host_acp_update("ha-update-stranger", grant("/srv/app"))
            .is_err());
    }

    #[test]
    fn a_global_variable_that_changes_which_program_runs_takes_the_servers_approvals_with_it() {
        let (state, _dir, _) = engine("global-env", None);
        let host = "ha-global-env-host";
        let set = |name: &str| AcpUpdate::SetEnv {
            agent_key: None,
            name: name.into(),
            value: "v".into(),
        };

        // A proxy variable changes no program: the approvals stay.
        state.acp_update(set("HTTPS_PROXY")).unwrap();
        assert_eq!(state.settings().hosts[0].acp_consents.len(), 1);

        // `PATH` decides which program a bare command starts: they are approvals for another program now.
        state.acp_update(set("PATH")).unwrap();
        assert!(state.settings().hosts[0].acp_consents.is_empty());
        assert!(state
            .acp_host_spawn_plan(host, "claude", "/srv/app")
            .is_err());
    }

    #[test]
    fn claude_codes_entrypoint_never_takes_a_full_server_start_over_its_cap() {
        let (state, _dir, _) = engine("env-cap", None);
        let host = "ha-env-cap-host";
        let set = |agent_key: Option<&str>, name: String| AcpUpdate::SetEnv {
            agent_key: agent_key.map(Into::into),
            name,
            value: "v".into(),
        };

        // The person's variables fill the server's cap exactly.
        for i in 0..50 {
            state.acp_update(set(None, format!("GLOBAL_{i}"))).unwrap();
            state
                .host_acp_update(host, set(Some("claude"), format!("AGENT_{i}")))
                .unwrap();
        }

        let (plan, _) = state
            .acp_host_spawn_plan(host, "claude", "/srv/app")
            .unwrap();

        assert_eq!(plan.env.0.len(), crate::agent_host::MAX_ENV_VARS);
        assert!(!plan.env.0.contains_key("CLAUDE_CODE_ENTRYPOINT"));
    }

    #[test]
    fn narrowing_a_servers_shared_folders_takes_the_approvals_outside_them_away() {
        let (state, _dir, _) = engine("unshare", None);
        let host = "ha-unshare-host";
        let share = |roots: &[&str]| -> crate::engine::SettingsUpdate {
            serde_json::from_value(json!({ "host": { "deviceId": host, "roots": roots } })).unwrap()
        };

        state
            .host_acp_update(
                host,
                AcpUpdate::Grant {
                    agent_key: "claude".into(),
                    folder: "/srv/app/sub".into(),
                },
            )
            .unwrap();
        assert_eq!(state.settings().hosts[0].acp_consents.len(), 2);

        // Still shared: both approvals stand.
        state
            .settings_update(share(&["/srv/app", "/data"]))
            .unwrap();
        assert_eq!(state.settings().hosts[0].acp_consents.len(), 2);

        // Only the subfolder stays shared: the approval for its parent goes, the one inside stays.
        state.settings_update(share(&["/srv/app/sub"])).unwrap();

        let kept: Vec<_> = state.settings().hosts[0]
            .acp_consents
            .iter()
            .map(|consent| consent.folder_path.clone())
            .collect();

        assert_eq!(kept, ["/srv/app/sub"]);
        assert!(state
            .acp_host_spawn_plan(host, "claude", "/srv/app")
            .is_err());

        // A folder that only shares a name prefix with a shared one is not inside it.
        state.settings_update(share(&["/srv/ap"])).unwrap();
        assert!(state.settings().hosts[0].acp_consents.is_empty());
    }

    /// The server `ha-<test>-host` with Neore's own agent registered under `key` and approved for `/srv/app`, over a
    /// connection that records what is started.
    fn first_party_server(test: &str, key: &str) -> (DeviceState, Arc<Link>, TestDir, String) {
        let link = Link::new();
        let (state, dir, _, host) = first_party_server_over(test, key, Some(&link));

        (state, link, dir, host)
    }

    /// [`first_party_server`] over `link`, or with this computer not connected to the server at all.
    fn first_party_server_over(
        test: &str,
        key: &str,
        link: Option<&Arc<Link>>,
    ) -> (DeviceState, TestDir, Events, String) {
        let (state, dir, events) = engine(test, link);
        let host = format!("ha-{test}-host");

        state
            .host_acp_update(
                &host,
                serde_json::from_value(json!({
                    "op": "saveAgent", "key": key, "label": "Neore",
                    "command": "@neore-host", "args": ["agent"],
                }))
                .unwrap(),
            )
            .unwrap();
        state
            .host_acp_update(
                &host,
                AcpUpdate::Grant {
                    agent_key: key.into(),
                    folder: "/srv/app".into(),
                },
            )
            .unwrap();

        (state, dir, events, host)
    }

    #[test]
    fn the_server_plan_of_the_sentinel_keeps_the_name_and_the_keys_in_the_environment() {
        let (state, _link, _dir, host) = first_party_server("fp-plan", "neore-2");

        state
            .host_acp_update(
                &host,
                AcpUpdate::SetEnv {
                    agent_key: Some("neore-2".into()),
                    name: "ANTHROPIC_API_KEY".into(),
                    value: "sk-test-planted".into(),
                },
            )
            .unwrap();

        let (plan, _) = state
            .acp_host_spawn_plan(&host, "neore-2", "/srv/app")
            .unwrap();

        // The server resolves the name and appends the policy itself; the desktop sends neither a path nor `--policy`,
        // and does not move the keys: the host does, on its own side of the connection.
        assert!(plan.first_party);
        assert_eq!(plan.command, "@neore-host");
        assert_eq!(plan.args, ["agent"]);
        assert!(plan.secrets.is_none());
        assert_eq!(
            plan.env.0.get("ANTHROPIC_API_KEY").map(String::as_str),
            Some("sk-test-planted")
        );
        assert!(plan.secret_names.contains(&"ANTHROPIC_API_KEY".to_owned()));
    }

    #[test]
    fn the_server_never_plans_the_sentinel_with_other_arguments_as_the_agent() {
        let (state, _link, _dir, host) = first_party_server("fp-args", "neore");

        // Past the writer, as a settings file edited by hand would be.
        state
            .change_settings(|settings| {
                settings.hosts[0].acp_agents[1].args = vec!["--stdio".into()];

                Ok(())
            })
            .unwrap();

        let (plan, _) = state
            .acp_host_spawn_plan(&host, "neore", "/srv/app")
            .unwrap();

        assert!(!plan.first_party);
        assert_eq!(plan.args, ["--stdio"]);
        assert_eq!(
            plan.command, "@neore-host",
            "the name is not resolved here either"
        );
    }

    #[test]
    fn the_writer_of_a_servers_agents_refuses_the_sentinel_with_other_arguments() {
        let (state, _link, _dir, host) = first_party_server("fp-writer", "neore");

        for args in [json!([]), json!(["agent", "--x"]), json!(["--stdio"])] {
            let error = state
                .host_acp_update(
                    &host,
                    serde_json::from_value(json!({
                        "op": "saveAgent", "key": "neore", "label": "Neore",
                        "command": "@neore-host", "args": args,
                    }))
                    .unwrap(),
                )
                .err()
                .expect("refused");

            assert!(
                error.contains("takes exactly the argument"),
                "{args}: {error}"
            );
        }

        assert!(
            state
                .acp_host_spawn_plan(&host, "neore", "/srv/app")
                .unwrap()
                .0
                .first_party
        );
    }

    #[test]
    fn the_first_party_agent_starts_on_a_server_only_when_its_binary_is_current() {
        use crate::install::BinaryStatus;

        let (state, link, _dir, host) = first_party_server("fp-start", "neore");

        state
            .change_settings(|settings| {
                settings.hosts[0].allow_unsandboxed_shell = true;
                settings.hosts[0].allow_shell_network = true;

                Ok(())
            })
            .unwrap();

        // The start runs no ssh: without a pass of the check it is refused, whatever the server has.
        *state.ssh.binary_status.lock().unwrap() = Some(Ok(BinaryStatus::Current));

        let error = state
            .host_agent_start(&host, 1, "neore", "/srv/app")
            .unwrap_err();

        assert!(error.contains("was not checked"), "{error}");

        for (status, wanted) in [
            (BinaryStatus::Different, "not the version this app ships"),
            (BinaryStatus::Missing, "not installed there"),
        ] {
            *state.ssh.binary_status.lock().unwrap() = Some(Ok(status));

            let error = state
                .host_agent_check(&host, "neore", "/srv/app")
                .unwrap_err();

            assert!(error.contains(wanted), "{status:?}: {error}");
            assert!(state
                .host_agent_start(&host, 1, "neore", "/srv/app")
                .is_err());
        }

        // The ssh exec itself failing (a server that needs a passphrase and has no shared connection, say) is a refusal too.
        *state.ssh.binary_status.lock().unwrap() = Some(Err("ssh did not answer".into()));
        assert!(state.host_agent_check(&host, "neore", "/srv/app").is_err());
        assert!(link.started.lock().unwrap().is_empty());

        *state.ssh.binary_status.lock().unwrap() = Some(Ok(BinaryStatus::Current));
        state.host_agent_check(&host, "neore", "/srv/app").unwrap();
        state
            .host_agent_start(&host, 2, "neore", "/srv/app")
            .unwrap();

        // One pass, one start.
        assert!(state
            .host_agent_start(&host, 3, "neore", "/srv/app")
            .is_err());

        let started = link.started.lock().unwrap();

        // The name, never a path; no `--policy` from here; the server's own shell settings for the host to build it from.
        assert_eq!(started.len(), 1);
        assert_eq!(started[0]["command"], "@neore-host");
        assert_eq!(started[0]["args"], json!(["agent"]));
        assert_eq!(started[0]["allowUnsandboxedShell"], true);
        assert_eq!(started[0]["allowShellNetwork"], true);
    }

    /// A fake mint: the token and the gateway's address a desktop build has.
    fn minted() -> GatewayStart {
        GatewayStart::checked("gk_test_planted", "https://gateway.example").unwrap()
    }

    #[test]
    fn a_gateway_token_goes_to_the_server_in_fields_of_its_own_and_only_on_the_chosen_route() {
        use crate::install::BinaryStatus;

        let (state, link, _dir, host) = first_party_server("fp-gateway", "neore");
        let set = |name: &str, value: &str| {
            state
                .host_acp_update(
                    &host,
                    AcpUpdate::SetEnv {
                        agent_key: Some("neore".into()),
                        name: name.into(),
                        value: value.into(),
                    },
                )
                .unwrap();
        };

        *state.ssh.binary_status.lock().unwrap() = Some(Ok(BinaryStatus::Current));
        state.host_agent_check(&host, "neore", "/srv/app").unwrap();

        // The route not chosen: refused, naming nothing, and the pass of the check is not used up by the refusal.
        assert!(
            !state
                .acp_host_spawn_plan(&host, "neore", "/srv/app")
                .unwrap()
                .0
                .gateway_route
        );

        let error = state
            .host_agent_start_with(&host, 1, "neore", "/srv/app", Some(&minted()))
            .unwrap_err();

        assert!(!error.contains("gk_test"), "{error}");
        assert!(link.started.lock().unwrap().is_empty());

        // The person chose it (an ordinary variable of the agent, which stays in the environment the plan sends).
        set("NEORE_MODEL_ROUTE", "gateway");

        let (plan, _) = state
            .acp_host_spawn_plan(&host, "neore", "/srv/app")
            .unwrap();

        assert!(plan.gateway_route);

        let returned = state
            .host_agent_start_with(&host, 1, "neore", "/srv/app", Some(&minted()))
            .unwrap();
        let started = link.started.lock().unwrap();

        // In fields of the start request of their own: not among the person's variables, so their limit neither counts nor drops it.
        assert_eq!(started[0]["gatewayToken"], "gk_test_planted");
        assert_eq!(started[0]["gatewayUrl"], "https://gateway.example");
        assert!(!started[0]["env"].to_string().contains("gk_test_planted"));
        assert_eq!(started[0]["env"]["NEORE_MODEL_ROUTE"], "gateway");
        // And not in what the desktop keeps to mask output with: the plan it gets back names the route, not the token.
        assert!(!serde_json::to_string(&returned)
            .unwrap()
            .contains("gk_test_planted"));
        assert!(!format!("{returned:?}").contains("gk_test_planted"));
    }

    #[test]
    fn a_gateway_token_is_refused_for_any_server_agent_but_neores_own() {
        let (state, link, _dir, host) = first_party_server("fp-gateway-other", "neore");

        state
            .host_acp_update(
                &host,
                serde_json::from_value(json!({
                    "op": "saveAgent", "key": "plain", "label": "Plain", "command": "/bin/plain", "args": [],
                }))
                .unwrap(),
            )
            .unwrap();
        state
            .host_acp_update(
                &host,
                AcpUpdate::Grant {
                    agent_key: "plain".into(),
                    folder: "/srv/app".into(),
                },
            )
            .unwrap();
        // The person set the route variable for this agent too: the token still does not go to it.
        state
            .host_acp_update(
                &host,
                AcpUpdate::SetEnv {
                    agent_key: Some("plain".into()),
                    name: "NEORE_MODEL_ROUTE".into(),
                    value: "gateway".into(),
                },
            )
            .unwrap();

        let error = state
            .host_agent_start_with(&host, 1, "plain", "/srv/app", Some(&minted()))
            .unwrap_err();

        assert!(!error.contains("gk_test"), "{error}");
        assert!(link.started.lock().unwrap().is_empty());
        let (other, _) = state
            .acp_host_spawn_plan(&host, "plain", "/srv/app")
            .unwrap();

        // An older host refuses the name, so it never goes to a server's other agents.
        assert!(!other.gateway_route);
        assert!(!other.env.0.contains_key("NEORE_MODEL_ROUTE"));
    }

    /// Two starts of one agent on one server that overlap (the desktop starts a requested session without awaiting the
    /// one before) each check and then each start: a pass is per check, not one slot for the pair.
    #[test]
    fn overlapping_starts_of_one_agent_each_use_their_own_pass() {
        use crate::install::BinaryStatus;

        let (state, link, _dir, host) = first_party_server("fp-overlap", "neore");

        *state.ssh.binary_status.lock().unwrap() = Some(Ok(BinaryStatus::Current));

        // Both checks pass before either start runs.
        state.host_agent_check(&host, "neore", "/srv/app").unwrap();
        state.host_agent_check(&host, "neore", "/srv/app").unwrap();
        state
            .host_agent_start(&host, 1, "neore", "/srv/app")
            .unwrap();
        state
            .host_agent_start(&host, 2, "neore", "/srv/app")
            .unwrap();

        assert_eq!(link.started.lock().unwrap().len(), 2);

        // Two passes were two starts, and no third.
        assert!(state
            .host_agent_start(&host, 3, "neore", "/srv/app")
            .is_err());
    }

    /// A server this computer is not connected to is not logged in to for a check that its start would refuse anyway.
    #[test]
    fn a_server_that_is_not_connected_is_not_checked_over_ssh() {
        let (state, _dir, _events, host) = first_party_server_over("fp-offline", "neore", None);

        // The stand-in for the ssh exec: reaching it is what must not happen.
        *state.ssh.binary_status.lock().unwrap() = Some(Err("ssh was called".into()));

        let error = state
            .host_agent_check(&host, "neore", "/srv/app")
            .unwrap_err();

        assert!(error.contains("not connected to build-box"), "{error}");
        assert!(!error.contains("ssh was called"), "{error}");
    }

    /// The check raises no prompt of its own: with nothing standing in for ssh it runs the real exec against a closed
    /// port, fails, and the person was asked nothing.
    #[test]
    fn the_start_check_asks_the_person_nothing() {
        let (state, _dir, events, host) =
            first_party_server_over("fp-noask", "neore", Some(&Link::new()));
        let closed = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let folder = TestDir::at("host-agents-fp-noask-bundle");

        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("host"), b"binary").unwrap();
        std::fs::write(
            folder.join("manifest.json"),
            json!({
                "version": crate::ssh::HOST_VERSION,
                "targets": { "x86_64-unknown-linux-musl": {
                    "file": "host",
                    "sha256": crate::hmac::to_hex(&<sha2::Sha256 as sha2::Digest>::digest(b"binary")),
                } },
            })
            .to_string(),
        )
        .unwrap();
        state
            .change_settings(|settings| {
                settings.hosts[0].address = "127.0.0.1".into();
                settings.hosts[0].port = closed;

                Ok(())
            })
            .unwrap();

        let state = state.with_host_bundle(
            crate::install::Bundle::load(&folder),
            crate::install::Root::Home,
        );
        let error = state
            .host_agent_check(&host, "neore", "/srv/app")
            .unwrap_err();

        assert!(error.contains("could not be checked"), "{error}");
        assert!(
            !events
                .lock()
                .unwrap()
                .iter()
                .any(|event| matches!(event, Event::Prompt { .. })),
            "the check put a question to the person"
        );
    }

    #[test]
    fn another_agent_on_a_server_is_not_checked_for_the_hosts_binary() {
        let link = Link::new();
        let (state, _dir, _) = engine("fp-other", Some(&link));

        // A stand-in that would refuse everything: it must not be asked, by the check or by the start.
        *state.ssh.binary_status.lock().unwrap() = Some(Err("asked".into()));

        state
            .host_agent_check("ha-fp-other-host", "claude", "/srv/app")
            .unwrap();
        assert!(state
            .host_agent_start("ha-fp-other-host", 1, "claude", "/srv/app")
            .is_ok());
    }
}
