# NEORE'S OWN AGENT — RULES

The rules for `neore-host agent` (`packages/device-core/src/agent/`): one short bullet per topic, the reasoning in
[docs/agents/device-core.md](../../../../docs/agents/device-core.md) under the section a bullet names. Starting it from the desktop,
the gateway route, saved sessions and the calls of one reply run together are in [`../../AGENTS.md`](../../AGENTS.md).
Paths: a bare name is in `src/agent/`; `toolkit/…` is `src/agent/toolkit/`; `src/…` and `tests/…` are in `packages/device-core/`.

## START AND KEYS

- **What it is**: `neore-host agent` (feature `agent`, never the addon), ACP v1 on stdio as an agent: stdout frames only, diagnostics on stderr.
- **No pairing half**: it uses `ureq`, so `cargo check --lib --no-default-features --features agent` must pass. `apps/desktop/scripts/host-bundle.mjs` ships the host with it, so the keyring check and the musl static link are built with the feature.
- **Arguments**: `--policy <json>` (a starter's whole policy, which combines with no other flag) or a person's own launch (`--root <folder>` repeatable, `--allow-unsandboxed`, `--secrets-stdin`, `--help`; `launch_policy.rs`), nothing else. An unknown argument exits 2 with the usage line.
- **Order at start**: `main` hardens first (non-dumpable and no core on Linux, `PT_DENY_ATTACH` on macOS, `LD_*`/`DYLD_*` stripped), then reads the policy, then the key line before any thread exists. Hardening is never run from `run`, so a test is not hardened.
- **Keys** come from the first stdin line when the policy says `secrets: "stdin"`, else from the provider's standard variables (`mod.rs`). With `--secrets-stdin` they never come from the environment; without it, keys in the environment are read and a notice is printed once.
- **Keys stay in memory only.** A base URL carries no login, a provider error reaches a frame only as its own message without the key, and no proxy variable is read.
- **Scrubbing**: every tool result and recording is scrubbed of the values of key- and token-named variables (`secrets.rs#is_secret_name`; a model name or an address on the same line is not hidden). A macOS tool can read its parent's environment (`kern.procargs2`), which is why keys never sit in it.
- **HTTP**: the client and the event-stream reader are `src/net/`, shared with the MCP bridge: no redirect, no proxy, and a line, an event and a stream each have a limit. A Chat Completions host that is not OpenAI's is fitted only when `openai/compat.rs` names its host or model ("Hosts that are not OpenAI's").
- **The protocol loop** is `acp/` (event pump and dispatch, `session`, `turn`, `model`, `exec`, `together`, `out`). One writer (the main thread) sends every frame, so nothing follows a prompt's answer.
- **Limits**: 50 model calls per prompt, not per session; the end of standard input ends everything, also in the middle of a turn. **Cost** ("What a session cost"; `acp/cost.rs`): cumulative, saved as a `cost` line for every call that ended. The provider's own `usage.cost` goes before any price list; a cost that is only a part of the session's is not sent.
- **A turn whose model could not answer** ends `end_turn` with `_meta["neore/turnFailed"]`, never a JSON-RPC error: the host ends a whole session on an error answer. A 429 or 503 that names a wait (`retry.rs`) is waited for up to 120 s, else the turn ends `rate_limited` ("Asking a busy model again").
- **A request for permission** always offers reject-once, never an "always", and only a selection of the allow option is approval.
- **Cancel**: a cancel ends tool processes first. It sets the turn's flag, then kills the shell group, and `bash` takes its owner before it reads the flag.
- **Shell group**: shell runs belong to one `shell::Group`; an epoch counts its kills, so an `Owner` taken before a kill is ended by it. A stop signal (`launch::exit_on_signals`, whose pipe is close-on-exec) ends them too.

## STANDALONE START (reasoning: "A standalone start of the first-party agent")

- **The person's config file** is `<OS config folder>/neore/agent.json`: owned by the user, not writable by group or others, checked on the opened handle and read from it once (`trusted_config.rs`; a macOS extended-entry check, a Windows ACL arm).
- **The folder rule** is `src/config_dir.rs`, shared with the paired host's vault, and it ignores a relative `XDG_*`/`APPDATA`.
- **Inputs**: a standalone launch builds the same `AgentPolicy` from its flags and that file; flags replace the file's `roots`, and a file inside a project folder is never read.
- **A refused root exits 2 with nothing on stdout**: no folder, a relative or missing root, a whole drive, home or a parent of home, or a root inside `~/.neore`.
- **A root that holds the config file or `~/.neore`** is refused too, by ANY path it is reached by (the file, each link on the way, a dangling target). Folders are compared by path and by identity, so the macOS data volume's second name is refused as well.
- **`~/.neore/agent`** (`agent::own_dir`) is both the policy's `dataDir` and where `bash` keeps cut output.
- **Stderr**: hardening diagnostics are printed only for a start that goes on, so `--help` and a refusal leave stderr alone.
- **The shell notice** (`launch_policy::shell_notice`, from the decision the tools make) says how commands will run here; with no sandbox the network is NOT blocked.
- **Only a standalone launch** turns on `Config::admit_cwd` (`session/new` refused for a working directory outside the roots, by real path) and `Config::permission_timeout` (300 s; a request with no answer is declined).

## TOOLS (`toolkit/`)

- **Five tools**: `read_file`, `write_file`, `edit_file`, `list`, `bash`, through `actions` with `Confinement { clear_env, hide_processes, protect, refuse_hard_links, own_git_config }`.
- **The person's MCP servers** (`connected.rs`; `docs/agents/acp-mcp-proxy.md`): tools beside the five, only from a `mcpServers` entry that is this very binary as `mcp-bridge` with the desktop app's address; any other entry is left out, and no program is started for one. They belong to the session (`Session.tools`), not the agent. They ask nothing here (the app asks), and in plan mode only one marked read-only runs.
- **Policy only from the policy**: the tools read their folders and shell policy from `src/agent_policy.rs` (ungated, `deny_unknown_fields`), an argument the model and the folder cannot set.
- **Refusals**: an invalid `--policy` means every tool refuses (`dataDir` must be present, `null` where there is no settings file). A launch with no usable folder does not start, and a shared folder that holds the app's data folder is refused.
- **A model-supplied `cwd` or root is ignored.** A call's name and arguments go through `repair.rs` in `Agent::lookup` ("Repairing a tool call"): never a string, a path, a command or a patch is changed, and a call that is right is untouched.
- **`bash`** is `actions::run_as` with the session's `shell::Group`. Its `git` reads an empty global config in the run's temp folder (`Confinement::own_git_config`, `shell::git_config_env`), never the person's `~/.gitconfig`; the machine's system file stays. On Windows git does not run in the confinement at all (`windows-confinement-measurements.md`, "Git inside the confinement").
- **Cut output** of `bash` (and, with `s3a`, of any result over its cap) is kept whole, scrubbed first, in an owner-only file (`.part`, then renamed, so a cancel leaves none) in a folder under the person's home (hidden from sandboxed commands), which `read_file` alone may read (`search` and the rest refuse it); a start sweeps dead agents' folders by age.
- **A file the agent cannot know whole** (the scrubber would change its text, or a read cannot show it whole) is refused by `write_file`, which points to `edit_file`. A file a shell command printed is never a read of it (output is cut, scrubbed and the command's choice): the refusal says to use `read_file` first ("Where the tools say what they do").
- **A secret-looking file** (`looks_secret`) is read only after a permission request.
- **The agent's own git** is `git.rs`: cleared environment, fsmonitor off, hooks path null, bare repositories explicit, plumbing only.
- **Recording**: `NEORE_AGENT_RECORD` writes the session as scrubbed lines that `replay.rs` replays against a mock model; a replay cannot measure turns or tokens saved.

## ARMS (`arms.rs#Arms`; each is judged by the eval)

- **Off by default**: an arm is on only when whoever starts the agent names it in `NEORE_AGENT_ARMS`. The model, the folder and the person's own variables never set it (`validate_env_var` refuses every `NEORE_` name), and an unknown name ends the start. **One exception, for `s11` alone**: the local window's switch "Start Neore's own agent with steering" (`agent_steering`; off by default, off again by a pairing or an unpair, an enable names `expectPairingEpoch`) makes the starter name it (`acp.rs#first_party_launch`). The names are listed once, in `tests/common/arms.json`; `arms.rs` and the desktop's `ARM_NAMES` each have a test against it.
- **Tests pin** that the default tool list stays the five above and that a result is exactly what its tool made.
- **`s4a`** adds `apply_patch` ("The `apply_patch` arm"), `search` and `find_files` ("The `search` and `find_files` tools"), `outline` and `plan` ("The `outline` and `plan` tools").
- **`search` and `find_files`** (`toolkit/search.rs`, `src/gitignore.rs`) are in-process and bounded: they never open or list a name that looks like a secret, never follow a link, and record no read.
- **No ignore library**: `.git/info/exclude` and the global ignore file are not read.
- **`outline`** (`toolkit/outline.rs`) reads through the same one deny path as `search` (`toolkit/confined.rs`): an outline of a name that looks like a secret is refused, never asked about.
- **`plan`** (`toolkit/plan.rs`) reaches the person only through `Tool::plan_update`: typed entries the one writer bounds, scrubs and sends for a call that worked, so a tool can ask for no other `session/update`.
- **`s4b`** adds `process` ("The `process` tool"; `toolkit/process.rs`): a background command planned from the same `shell_run` plan as `bash` (same sandbox, cleared environment, shell and permission request).
- **`process` bounds**: owned by the session that started it, no standard input, bounded, ended by a cancel, the agent's stop and the agent's end (however it comes).
- **`process` output** is read in scrubbed windows that never start or end inside a held key.
- **`s4b` parallel calls**: the calls of one reply run together; the rules are in `../../AGENTS.md`.
- **`s2`** adds notes on results, no tool ("The `s2` arm"): no process runs for a note, a secret-named file is never opened for one or named in one, a name in a note is quoted, and the block's heading carries a code the session announces.
- **`s3a`** is context ("The `s3a` arm"): off unless named, and then the history sent is byte for byte the stored one (`tests/agent_context.rs` pins it). A fold never rewrites the stored history, and any failure of a compaction changes nothing. With a saved-session folder it adds the read-only `recall` tool (`acp/recall.rs`): a result gets a handle (`T7`, a key on its `result` line, nothing stored twice), a fold note and a summary's list name it, and no note says to run a tool again.
- **`s3a` results and numbers**: a tool result is scrubbed before it is cut or written to a file, and a read the cap cut never counts as a read of those lines; the model catalog only fills what the provider's list and the starter left out, and the numbers live in `ContextPolicy`.
- **`s6`** adds no tool ("The loop guard arm"): the loop guard (`loop_guard.rs`, `Config::loop_guard`, `End::Loop`).
- **`s7`** adds no tool ("The closing check arm"): one paragraph in the system prompt (`session.rs#CLOSING_CHECK`, `Config::closing_check`); with it off the prompt is byte for byte as before.
- **`s10`** adds no tool ("The instruction refresh arm"): at the start of a turn the `AGENTS.md`/`CLAUDE.md` chain is `stat`ed again (`context.rs#instruction_stamp`, `acp/refresh.rs`); on a change the context is rebuilt by the same reader as at open and the prompt gets one line naming the files; no change, no bytes.
- **`s11`** adds no tool ("The steering arm"; `acp/steer.rs`, `Config::steering`): `neore/steer` queues the person's words on the running turn, applied only after every call of a reply has its result and before the next request, as a `steer` line of the record through the one writer; one that cannot be applied is handed back. Answered (and `_meta["neore/steer"]` said) only with the arm on, else `-32601`; it never answers a permission request.
- **The agent's own folder** (`agent_sessions::agent_data_dir`: `~/.neore/agent`, `%LOCALAPPDATA%\Neore\agent` on Windows; resolved once into `launch_policy::Dirs::data_dir`): a `--root` that holds it or lies inside it is refused on every platform.
## WINDOWS (CI runs it on `windows-latest` and `windows-11-arm`; measured by hand on x64 Windows 10 and 11: `docs/agents/windows-confinement-measurements.md`; reasoning: "The agent on Windows")

- **The process**: at start the agent joins a kill-on-close job with no breakaway (so its tools die with it; per-run jobs nest inside) and replaces its process's DACL (`winproc.rs`).
- **The DACL**: a same-user process can only terminate it, wait for it and query limited information (no `PROCESS_VM_READ`, no `PROCESS_QUERY_INFORMATION`), so it cannot read its memory or environment block.
- **Descriptor details**: an OWNER RIGHTS entry stops the owner rewriting the descriptor, and every thread gets the same kind of descriptor, so a same-user process cannot read or set its registers or suspend it.
- **Known limit**: an elevated administrator process (`SeDebugPrivilege`) or SYSTEM still can read it. That is not a sandbox bypass, since the confinement runs tools without administrator rights.
- **Known limit**: the desktop holds a full-access handle to the agent's process from starting it, and a same-user process can duplicate that handle; the agent cannot close it.
- **Its command tool is `powershell`** (`src/powershell.rs`: `pwsh`, else Windows PowerShell 5.1, by `Dialect`). `Confinement::dialect` is the agent's choice; the chat-side tools keep `cmd`.
- **The line** goes in as `-EncodedCommand`, never quoted, with an exit-code trailer; `powershell::strip_clixml` unwraps the CLIXML that 5.1 may still wrap errors in.
- **The wrapper** calls no cmdlet until it has loaded the four core modules of Windows PowerShell 5.1 by the full path of their manifests under `$PSHOME`.
- **Arguments**: both shells get the same pinned ones, `-InputFormat`/`-OutputFormat` `Text` only: 5.1 rejects any other value and runs nothing.
- **A run that cannot join its job is not run.**
- **The timeout** is counted from the moment the shell signals that it is up (a named event `NEORE_SHELL_STARTED`; inside the confinement, where a named object of the agent cannot be opened, a file in the run's private folder `NEORE_SHELL_STARTED_FILE`), with its own 120 s limit for the shell to start.
- **Environment**: a cleared environment keeps the Windows names a program needs to start (`src/shell.rs#WINDOWS_ENV`, plus `PSModuleAnalysisCachePath`, a file path, where the parent has one).
- **Modules**: Windows PowerShell 5.1 only sees the system's own module folders (`powershell::system_module_path` sets `PSModulePath`), so a module a project or Documents folder supplies cannot load. Any other module is imported by its full path (the tool's description says so).
- **Paths**: the tools judge a model's path by text first (`src/winpath.rs`, `winpath::refuse`: data streams, trailing dot or space, device names, UNC and device paths, `C:name`) and spell an existing path in full (`GetLongPathNameW`).
- **Opening**: files open through the handle check of `src/fs.rs` (link count from `nNumberOfLinks`).
- **Confinement** (`src/winconfine/`; "The Windows confinement of the agent's tools"; mechanism, bounds, journal and limits: `docs/agents/windows-confinement.md`): one `decision()` over probed facts picks Tier A, Tier B or neither.
- **Tier A** is the OS process container: probed, never assumed, a deny list of files with several names and links from a walk before each command, and the folders that hold one read-only so no name on the way to it can change.
- **Tier B** is an AppContainer: a journalled grant that is recovered at the next start, one session at a time. An approved folder the container cannot reach (a standard user's project in a home folder: `C:\Users` is the system's) is judged at each command from the descriptors above it as they are then (`reach::judge`; one that cannot be judged counts as blocked) and refused in words before the shell starts, naming no path but the approved one.
- **Machine entries** (opt-in, elevated only, `winconfine/machine.rs`, `nul_access.rs`): `neore-host windows-allow-home-folders`/`windows-deny-home-folders` (traverse on `C:\Users`) and `windows-allow-nul`/`windows-deny-nul`/`windows-nul-status` (`ALL APPLICATION PACKAGES` gets exactly `0x1201bf` on the NUL device, so git and any `Command::output()` child run in Tier B; lost at restart: by default only the entry and its record, `--persist` adds a copy of the host and a boot task, off because an unsigned self-registered boot task was flagged as persistence; MSYS programs still fail; the shell text follows Tier B and the device, read once at toolkit build). Folders from the machine's settings, never the environment; never in a journal; a record the removal does not trust; policy values `HomeFolderGrantExpected` and `NulAccessExpected` (HKLM, default off). Removal on uninstall is by hand: `docs/agents/windows-confinement.md`.
- **With neither**, the command tool and the file tools that change files refuse unless "Require sandbox" is off. A job object or a restricted token is never a sandbox.
- **Who asks**: only the agent's PowerShell (`actions::support_for`); the chat-side tools keep `NO_SANDBOX`.
- **Fallback**: a confinement that cannot be set up for one command is a refusal with "Require sandbox" on. With it off the command runs without it, **said first in its output** (`SpawnSpec::fallback_unsandboxed`), the only path that runs a sandboxed command unconfined. Only the host's own evidence starts it: never the shell's exit 20052, which a confined command can print itself.
- **Recovery** never overwrites what it did not write (`src/winconfine/journal/judge.rs`).
- **Install list**: `install::TARGETS` (servers) is Linux and macOS only; `COMPUTER_TARGETS` (Windows) is in the manifest for this computer and never uploaded.
- **The C runtime is linked in**: `.cargo/config.toml` sets `+crt-static` for the `*-pc-windows-msvc` targets, so `neore-host.exe` imports no `VCRUNTIME140.dll` (a clean Windows 10 or 11 lacks it; the program would not start, `0xC0000135`). `host-bundle.mjs build` and its `imports <file>...` command (also run on the addon and on the arm64 release host in CI) read the import table and fail on `vcruntime140*`, `msvcp140*` or `api-ms-win-crt-*`; an exported `RUSTFLAGS` replaces the file's flags and is caught the same way. No release job builds a Windows host yet (`docs/agents/device-core.md`).
- **Signing**: the Windows binary is not Authenticode signed (the owner's step, `apps/desktop/scripts/host-bundle.mjs`).
