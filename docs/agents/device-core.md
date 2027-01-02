# DEVICE CORE KNOWLEDGE BASE — REFERENCE

The rules are summarized in `packages/device-core/AGENTS.md` (and, for Neore's own agent, `packages/device-core/src/agent/AGENTS.md`), which agents load automatically; this file holds the reasoning and detail. Paths are repo-relative where they start at a top-level folder (`packages/…`, `apps/…`, `backend/…`); `device-core/src/…` means `packages/device-core/src/…`, bare Rust file names (`actions.rs`, `ssh.rs`, `engine/…`) live in `packages/device-core/src/`, `tests/…` in `packages/device-core/`, and `ssh-environments.md` is a design doc.

## INVARIANTS

- **Device execution** (`packages/device-core/src/{shell,sandbox}.rs`, `backend/lunora/devices/`,
  `features/devices`) is remote code execution
  on the user's machine, so the page is a RELAY only: the backend signs each
  call (HMAC, domain-prefixed payload STRING — no canonical JSON) with a
  per-device secret, Rust verifies signature/device/expiry/nonce, asks in the
  LOCAL `device` window (the only capability with the answer/settings
  commands) and signs the result, which `completeDeviceCall` verifies. Device
  tools exist only in interactive runs of a thread the user owns ALONE
  (`getDeviceToolContext`: no grant, not public/group/messenger) and are `off`
  headless whatever the mode. A call that follows untrusted content carries a
  server-computed, SIGNED `taintedBy` (`devices/lib/taint.ts`, fail-closed):
  it always prompts and never offers "Always allow"; `shell_run`/`fs_write`
  never do either. `shell_run` runs in an OS sandbox (`packages/device-core/src/sandbox.rs`:
  Landlock / `sandbox-exec`; on Windows only the first-party agent's tools have one, `src/winconfine/`) that writes only the shared
  folders + a per-run `$TMPDIR` and hides the rest of `$HOME`. Network has three tiers
  (`NetworkTier`: Off default / "Common dependencies only" / On; the settings key
  `shellNetwork`, with `allowShellNetwork` its legacy bool). The middle tier lets a program
  connect to ONE loopback port, a per-run CONNECT-only proxy (`egress.rs`) that dials a fixed
  list of registries and source hosts, and the proxy requires the TLS ClientHello's server name to
  equal the CONNECT host (no SNI, Encrypted ClientHello or non-TLS bytes end the tunnel); macOS enforces it, **Linux refuses it** (Landlock filters
  by port, not address, so the proxy's port would open on every host) rather than downgrading,
  and Windows (the agent's confinement only) has no filter for single hosts and refuses it. Off is blocked
  on macOS and Linux; on Linux that is a seccomp filter making `socket(2)` fail with `EPERM` for
  every family except `AF_UNIX` and `AF_NETLINK` (and `io_uring_setup`), on little-endian
  x86_64 and aarch64 only (elsewhere the call is refused unless unsandboxed shells are allowed, and then it keeps
  Landlock and the prompt says the network is NOT blocked); on Windows the agent's confinement blocks it in both tiers and allows it for On, and nothing else restricts it. **Local MCP servers run in the same sandbox**
  (`mcp.rs`): listing their tools for the manifest starts one too, so both paths go through
  `actions::plan_mcp_launch`; each has its own tier (default "Common dependencies only" where enforceable, else Off) and a private
  folder `<app data>/mcp/<name>/` holding its `$TMPDIR` and package caches (the user's own `~/.npm`
  etc. stay unreachable: a writable one would let a server plant a package the user later runs outside
  the sandbox). The running process is keyed on its planned policy, so changed shared folders, tier or
  sandbox setting restart it. Allowed paths and the host list are in `packages/device-core/README.md`.
  **An MCP server over HTTP** is reached through `neore-host mcp-bridge` (`mcp_bridge.rs`, feature `mcp-bridge`, never
  in the addon): one more stdio server, under the same sandbox, that relays each JSON-RPC message to one URL
  (Streamable HTTP, 2025-06-18). A server on the person's own network needs tier On (Linux cannot allow one private
  address), and the filesystem sandbox stays. The URL and headers come in through `NEORE_MCP_BRIDGE_URL` and
  `NEORE_MCP_BRIDGE_HEADERS`, never argv; only `http`/`https`, no user name or password in the URL; redirects are not
  followed and no proxy is read from the environment, so the headers go to that one host. Its error texts and stderr
  never name the address or a header value: they reach the chat, and the cloud learns only the server's name. TLS
  trusts the bundled public roots only, never a skip-verify switch. What the server says is passed on with every
  secret blanked (keys too): each header credential and its fields, cookie values, the address's host, query names,
  values and path segments, and the session id. So a credential must be at least 8 characters; a shorter session id is
  refused at `initialize`, and a shorter host is blanked where it stands as a word. When the server answers a call
  that carries the session id with a 404 (the session ended), the bridge answers it with `mcp::SESSION_GONE`, and
  every later call too without sending it (one already sent is not recalled); `McpManager::with` stops the bridge
  before it sends the call once more to a new one (any other failure is not retried on a live server). Not wired into
  settings yet.
  Where there is no sandbox the call
  is REFUSED unless the user turned off "Require sandbox for shell commands and local MCP servers"
  (stored inverted, `allowUnsandboxedShell`, so absent = required). Allow
  rules, shared folders, that setting and local MCP servers live only in Rust. **The pairing secret crosses the page exactly once**
  (`registerDevice` → `device_pair`), accepted because pairing needs a local
  click, a later page compromise cannot read it back, and a web revoke deletes
  the server copy; an asymmetric scheme was deferred to avoid new crypto
  crates. The HMAC vectors are pinned on BOTH sides — change one, update both.

- **Background commands** (`jobs.rs`, `engine/shell_jobs.rs`; backend `devices/lib/jobs.ts`). A `shell_run` of an envelope with `shellJobs`
  runs through `shell::Terminal` and is registered once spawned (never under the registry lock while spawning: the app's main thread asks the
  registry before a quit). Still running at its timeout (or with `background: true`, after 2 s) it stays, and `shell_job_output` /
  `shell_job_stop` read and stop it without a question: they start nothing and see only the calling chat's jobs. A command still inside its
  own timeout is not a job yet: a stop or narrower settings let it run to the timeout, where it is stopped as before instead of kept. A stop
  of the chat takes only what the backend signed no later than the stop, so a late stop leaves newer commands alone. Compatibility: an older
  backend never sends `shellJobs`, so the command is killed at its timeout; an older desktop advertises no job tools and ignores the field.
  **A server** (`background: true`) stays up between answers: it may live 12 hours, and needs no read while its chat is confirmed. With each beat (30 s) the page asks the
  backend about the servers that run (`checkDeviceServers`: the chat exists, is not locked and not in the trash, the computer may work for its project, nobody asked to stop it) and brings
  the answer (`keep_servers`), behind the web flag `keep-agent-servers`. Nothing signs that answer: a hostile page could only put off the end of a command the person
  allowed, to the 12 hours the question names. Whatever takes the word away (no page, no network, a revoke, a deleted chat) ends it by the rule below, so there is no message that must
  arrive. A stop is therefore written down on the call as well as sent (`jobStopAskedAt`): a laptop that slept through it would otherwise be told to go on. Without the word a server is
  as any other command, 30 minutes included. The row in the chat is good for half an hour at a time and gets more only while the computer asks. The limits are the
  same on both sides (`constants.test.ts`). The computer's own timers stand still while it sleeps on macOS and Linux; the backend's 12 hours do not, and end it within 10 minutes. On Windows they may run on, so a server there can end as the computer wakes, before the page has asked.
  Why two limits: the 30 min lifetime bounds a job anyone forgot; the 10 min without a read covers what no message can reach (a finished run,
  a closed page, a web revoke with the app closed). Both limits live in threads of the app, so a crash or a `SIGKILL` of it (or of
  `neore-host`) is covered apart, for jobs, foreground `shell_run` and coding agents' terminals alike. Linux and macOS: the lifeline (`shell::LIFELINE_WATCHDOG`), a
  pipe whose write end only the app holds; a subshell in the command's process group reads it as descriptor 3 and kills the group at
  end-of-file. It is forked twice so a bare `wait` in the command does not wait for it, and it survives `sandbox-exec` and Landlock as any
  inherited pipe does. Windows: the run's job object is kill-on-close, and the system closes the app's handle with the app. Known limits: a
  descendant that left the group (`setsid`, `set -m`) outlives a crashed app on Linux and macOS. The watchdog needs the command in its own process group (`kill 0`) and
  descriptor 3 open: closed, it kills the command at once. A Linux quirk: the shell is a subreaper, so it adopts the detached watchdog as
  a child. The shell's `wait` ignores it, but a program the shell `exec`s as its last command inherits that child, and one that reaps
  until `ECHILD` would hang until the job's limit or the call's timeout; signing in to another account pairs the computer anew, which stops the jobs. Not done: servers over SSH
  (`neore-host` has no job ops) and headless machines.

- **`device-core` has two halves** (ssh-environments.md). `actions.rs` plans
  and runs `fs_*`/`shell_run` from explicit inputs (folders, shell policy) and
  imports no pairing, envelope, approval or keychain; the desktop `engine.rs`
  verifies, asks, then calls it. The `keychain` feature (default) is the paired
  half (`approval`, `engine`, `envelope`, `hmac`, `store`). `neore-host --stdio`
  (`host.rs`, `frame.rs`) is built `--no-default-features`, trusts only its pipe,
  and re-checks the folders and the sandbox on ITS machine. Both paths share the
  vectors in `tests/common/actions.json`; a new tool or a changed result goes there.
  Desktop main-process calls go through `HostTransport` (`apps/desktop/src/device/transport.ts`).

- **Servers over SSH** (`device-core/src/ssh.rs`, `engine/hosts.rs`, ssh-environments.md): a server
  is a `devices` row of its own (`transport: "ssh"`, `viaDeviceId` = the desktop that holds it) whose secret
  lives only in THIS desktop's keychain, one entry per device id (`store.rs`). Calls, manifests, progress and
  results for it are verified and signed on the desktop with that secret, after the same local approval
  (prompt naming the server, no "Always allow"); only the approved action goes down the pipe to `neore-host`.
  Every relay procedure takes the desktop's id for a server and compares it with the row: an ownership
  check, not a security control — the guard is that only the holder of the secret can sign. `ssh` runs with
  `-F /dev/null`, pinned keys in `<appData>/ssh/known_hosts` (never the user's), `UpdateHostKeys=no` (else ssh
  would add keys behind the trust prompt) and no `BatchMode` (it disables askpass). The passphrase reaches ssh
  through `SSH_ASKPASS` and two FIFOs in a 0700 dir — no listener, no file; it has its own IPC channel
  (`promptSecret`), never `promptAnswer`. `ControlPath` is `<appData>/ssh/cm/%C`, falling back to
  `~/.neore/cm` when that overflows a Unix socket path (macOS's default userData does), never `/tmp`.
  Tests start a real `sshd` as the current user (`tests/ssh_host.rs`; `NEORE_REQUIRE_SSHD=1` makes a missing one
  fail). Windows desktops have no passphrase helper or multiplexing yet.

- **A terminal on a server** (`hostTerminal` → `ssh.rs#terminal_args`) is the local `ssh` on the terminal module's PTY,
  riding the connection's master: `host_connect` first (the trust prompt and passphrase come BEFORE any window), then
  `-O check`, then the same hardened options with `-t`, `ControlMaster=no`, `BatchMode=yes` (all asking stays in the
  device window), `ForwardAgent=no` whatever the server's flag (the terminal requests no forwarding, but a server the user opted
  into forwarding for exposes the agent socket to that account on the server anyway), and `-e none` — without it `~C` opens ssh's command
  line and a person can add a `-L` listener. `ProxyCommand=false` is deliberate: ssh tries the control socket before
  it connects, so with the master gone it fails instead of opening a connection of its own. No remote command; the
  server starts the user's login shell. Ending the master (Disconnect, forgetting the key) ends the terminal; ssh
  exits 255 and the page words it as the connection ending.

- **Host software on a server** (`device-core/src/install.rs`, `apps/desktop/scripts/host-bundle.mjs`, ssh-environments.md
  §8): the desktop uploads `neore-host` over the server's own ssh master and the server checks the SHA-256 against the
  one shipped in `resources/neore-host/manifest.json` BEFORE `chmod 700` and the rename, so a wrong digest or a dropped
  upload leaves nothing executable at `~/.neore/host/<version>/neore-host`. The remote root is a parameter
  (`Root::dir`) because the sshd tests run as the developer: they must never touch the real `~/.neore`. Release binaries
  are built `--no-default-features`; a plain `cargo build` of `neore-host` links the keyring. `host_upgrade` is a
  LOCAL-window channel only and refuses while any session is open to the target.

- **Server lifecycle** (`lifecycle.rs`, `engine/reconnect.rs`, `launch.rs`): a server the person connected is KEPT
  connected until they disconnect it. A 1 s tick (`DeviceState::supervise`, a `Weak` thread started by the napi
  constructor) sees a dead link, closes that session FIRST and `-O exit`s its master only when ssh gave the connection
  up (exit 255 or unknown: the network went away and the master may be wedged; a host that merely ended leaves a healthy
  master to share), then retries with 2/4/8/16/32 s waits, at most 5 attempts per 10 minutes, one attempt per server at a
  time and 45 s each. A background attempt asks NOBODY (no passphrase, no trust prompt): a login that needs a person, a
  changed key, a missing or outdated install (exit 2) stops the retrying at once and waits for "Retry", which is the
  ordinary `hostConnect`; only the local window's Retry (`retry: true`) starts the attempts over, a page's connect
  counts as one more attempt of the window and is refused once it is full.
  The host is started `--stdio --launch <id>`, files `<run>/<id>.pid` and removes it on exit; a lost connection leaves it
  running until the server notices, so the next session sends a `reap` frame naming the launches THIS computer started
  (kept in memory per server). The host stops an id only after its program is `neore-host` and its arguments carry
  `--launch <id>` (through a pidfd on Linux); SIGTERM makes a host kill every command's process group before it exits
  (`shell::kill_running`), since only the host's thread enforces a command's timeout. Any other
  host (another computer's, one from before a restart) is counted and left alone. The run folder is `~/.neore/host/run`
  (tests: `NEORE_HOST_RUN_DIR`, which `env -i` keeps out of a real launch). Forwarded agent: the host links the session's
  `SSH_AUTH_SOCK` from `<run>/agent-<desktop tag>.sock` and its children inherit that path. `ssh::MULTIPLEXING` is a fixed
  `false` on Windows (one ssh process per server, said in the window), not a measurement; the CI step
  `Measure ssh ControlMaster (Windows)` records whether Win32 OpenSSH could multiplex and fails when it cannot say.

- **Files on a server** (protocol 3): `list` (one folder, name-sorted, a page at a time with an `after` cursor), `tar` and
  `cancel` are host ops of the stdio pipe, reached from the LOCAL window only (`host_files_list` / `host_file_read` /
  `host_download`; no signed call, no prompt, the person is the one asking) and never by the agent, so none of it enters
  `taintedBy`. `tar` is hand-written ustar (`archive.rs`) walked by `openat` + `O_NOFOLLOW` from the folder's descriptor, the
  same confinement as `fs_list`: symlinks (inside or out), hard-linked files (`st_nlink > 1`: another name may be outside), FIFOs
  and devices are LEFT OUT, not followed and not archived,
  and the desktop never unpacks the file it saves — the host's word is not trusted to name paths or plant links. Chunks are
  raw frames (`frame.rs` `CHUNK_TAG`), not JSON, followed by the ordinary response. The reader of the connection NEVER waits
  for the disk (it carries every other request's answer): chunks queue by bytes, and a writer more than 64 MiB behind
  ends the download; an idle minute ends one too. A `list` page reads the folder's names but keeps only the page. The save path comes from a native dialog in the main
  process, never from the window. Unix hosts only: a Windows host answers "not supported". The 10,000-file budget is pinned
  in `tests/ssh_host.rs` with the numbers it was set from.

- **Coding agents on a server** (`device-core/src/{agent_host,engine/host_agents}.rs`, `apps/desktop/src/acp/{remote-process,servers}.ts`,
  ssh-environments.md S7): the desktop speaks ACP and `neore-host` only owns the process, so the whole session stack is
  shared with the computer's own agents. The `agent` request streams stdout/stderr as chunk frames (tag 1/2) and takes stdin as
  chunk frames of the same id; `hello.agents` announces it (no protocol bump), and the host kills the agent's process group on
  cancel, on its stdin ending and on SIGTERM. A server's agents and approvals live on its `Host` row, the core picks the secret by
  the DEVICE a payload names (`acp_prepare`/`acp_sign`/`sign_turn`), and a server's poster is its own. `TurnChanges` and media read
  the desktop's disk, so they are off for a server (`folderIsRemote`): a new reader of the agent's folder must stay off for it too.
  The agent's environment is built on the server, not copied from the desktop. The one thing besides the person's variables that
  the desktop sends it is the session's minted gateway token and the gateway's address, in two fields of the `agent` request
  (`AgentParams.gateway_token`, `gateway_url`; "The gateway route" below): the host refuses them for any program but Neore's own
  agent, and writes the token to that agent's first stdin line.

- **No write waits on a pipe** (`device-core/src/outbox.rs`): `neore-host` writes its stdout, and the desktop writes
  ssh's stdin, through one writer thread with a byte-bounded queue. The host's request reader and the app's synchronous
  napi calls (`host_agent_write`/`_stop`) only queue, a cancel with extra room (`URGENT_HEADROOM`); a connection too far
  behind for even that is closed, which makes the host stop every agent. Producers (an agent's output, an archive) wait
  for room instead, holding the agent back. An agent that does not read its stdin is stopped at `INPUT_BUDGET`
  (8 MiB), not buffered further. Every thread a launch spawns is joined before its request ends (the pumps `poll`, so a
  `setsid` descendant holding a pipe cannot keep one). Narrowing a server's shared folders drops the approvals outside
  them in the core (`apply_update`) and the desktop stops those sessions (`reviewApprovals`); removing a server or
  unpairing ends its sessions FIRST (`ServerAgents.remove`), because the end of each turn is signed with a secret the
  core deletes right after. The person's variables can never replace `SSH_AUTH_SOCK`.

- **Reading other agents' MCP config files for the page** (`packages/device-core/src/mcp_import/`, `engine.rs#mcp_import_plan`, `apps/desktop/src/device/mcp-import.ts`).
  The core reads (`mcp_import/`); the engine adds the person's switch and the plan. The switch (`mcpImport` in the settings, off by default) is
  changed only by `settings_update` from the local window; switching it on names the `expectPairingEpoch` the window read, and a pairing
  or unpair turns it off, as for account guidance. `mcp_import_plan` refuses with the switch off, keeps ONE plan under an id and returns
  the `Plan::detail` text (every file by full path, where a link really leads) for the desktop's native dialog; `mcp_import_run(id)`
  consumes the plan (a second call, a stale id or a newer plan is refused) and refuses when any setting was saved since the plan (the
  settings generation) or the switch went off, so what the person confirmed is what is opened. Both run on a worker thread in the addon.
  The desktop refuses a detail it cannot show whole (1500 characters) rather than cut it. The listing the desktop holds has no header,
  variable or command text; it builds the review (names, addresses, issue codes in words, a count of command servers) and the page's
  answer from it. Entry ids count from zero in each file, so a review row is `<file index>:<entry id>`. Why the ticks happen in the local
  window: a native message box cannot show checkboxes, and a script on the page then gets only what the person ticked. Project-level
  files are offered (their servers have no project scope, so the review says they join the account, off); one constant,
  `PROJECT_FILES_OFFERED`, refuses them again.

- **Worktrees of an approved folder** (`src/acp_worktree.rs`): a linked worktree sits beside its repository
  (`<repo>.neore-worktrees/<id>`), outside the approval, so it is covered only through the approved folder: the folder's
  `folderFeatures.worktrees` switch (local window, off by default, one switch per folder because two agents can share a
  folder) and an entry in the registry the main process fills after git made the folder. `consent_for(settings, agent, path)`
  and `consent_for_id(settings, agent?, folder_id, worktree_id?)` are the only places a session's folder is turned into an
  approval; the id form with no worktree id is what a start, a commit and a clone use, so they still name the approved
  folder. A server's approvals are its own list matched by text and are not touched. The registry never takes a path: the
  core derives it (`worktree_path`, pinned against `apps/desktop/src/acp/worktree.ts` by `tests/common/worktree_paths.json`),
  and `acp_worktree_register` checks the disk (the container is the folder this app made, by device and inode; the folder
  is a real directory; its `.git` file points into `<repo>/.git/worktrees/`, and the folder it names points back with its own
  `gitdir` file, which the agent cannot write, so a rewritten `.git` cannot borrow another worktree's folder; a relative
  `gitdir:` is read from the worktree). Every change of the approvals (`acp_update`, and a reinstall in `acp_install`)
  prunes the switches and the worktrees of a folder no agent is approved for. A reinstall is an update, not the person's word: it
  drops the approvals and switches, but `acp_updated_folders` keeps the folder's worktrees registered until that agent is approved for it
  again, whatever other agent is withdrawn meanwhile (an existing container is accepted only with a registered identity, so forgetting them would refuse every later worktree).
  They cover no session and the cleanup leaves them alone meanwhile, and its card lists them again once the folder is approved; withdrawing or removing the agent, changing its program by hand, or a folder that is gone, moved or a link by the next change of the approvals forgets them.
  A folder whose parent is missing too is on a drive that is not connected, not gone. What was kept for a folder also ends with its last worktree (`acp_worktree_unregister`). A switch that is only turned off keeps its
  entries, so the window can still list and remove the folders. A pairing and an unpair turn every switch off.
  **The terminal's writable set** for a worktree session is the worktree, the repository's `objects`, `refs`, `logs` and
  `worktrees/<id>` (each pinned by descriptor on Linux), with the rest of `.git` readable so git finds its configuration:
  a commit works there (tested in a real sandbox), `hooks`, `config`, `HEAD` and the repository's working tree are not
  writable. `refs` is writable, so an agent in a worktree can move any branch of the repository; the switch's confirmation
  says so. Git needs its own configuration out of the person's home, which the sandbox hides: a terminal that runs git sets
  `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, as it must for a plain folder too.
  **Starting a thread in a worktree** (`acp_call.rs#acp_start_command`, `acp_worktree.rs#start_worktree`; protocol 6): an `acp_start` may
  carry `worktree: { id, branch?, baseBranch? }`. The core judges it and never ignores it: refused on a server, for a folder whose switch
  is off, for an id or branch of the wrong shape, past the caps (10 a folder, 100 a computer), for an id another thread registered, and for a
  `baseBranch` that is not the branch of a worktree this folder already has (and never with `branch`). The command it hands the desktop keeps the
  APPROVED folder in `folderPath` (where the worktree is made beside); the agent runs in the worktree only, whose folder is `acp_session_root`'s
  answer after `acp_worktree_register`. An older build reads the named keys of a start and drops the rest, so it would start in the approved
  folder: the backend therefore never signs the key for a computer below `MIN_WORKTREE_PROTOCOL` (6, the `BACKEND_PROTOCOL_VERSION` that ships it).
  A NEW worktree may also carry `startBranches: [{ branch, repository }]` (protocol 14, `MIN_START_BRANCH_PROTOCOL`): the default branches of the
  project's repositories. The backend does not know which repository the folder is, so the desktop compares the addresses with the folder's
  `origin` (`worktree.ts#projectBranchOf`), fetches that branch first (`docs/agents/desktop-worktree-fetch.md`), and starts from the folder's own commit when none fits or the branch is not there:
  a setting of the project never stops a start. It is refused beside `branch`, `baseBranch` and `handoff`.
  A start's `model: { optionId, valueId }` (protocol 19, `MIN_START_MODEL_PROTOCOL`) is handed on as it is, and refused in any other shape: read as "none", the
  agent would answer on its default model. The core knows no models; the desktop judges the ids by what the agent reports.
  `only: true` (protocol 18, `MIN_WORKTREE_ONLY_PROTOCOL`; no other value) says that the approved folder is no answer: a folder that is no repository with a
  commit fails the start. It is signed for a chat that is one of several with the same task, which is also told the commit its worktree starts from. An
  offer whose switch is on carries `worktreesLeft`, and a change of that number emits `Changed`, so the offers are sent again.
  The desktop's one choice of a start's folder is `startFolderOf` (`apps/desktop/src/acp/worktree-start.ts`): no worktree asked, the approved
  folder; asked, the worktree, made or found again from the thread's branch, and a failure starts no agent. The one start that asks for a worktree without `only`
  and runs in the approved folder is a folder that is no repository with a commit: the session then opens without a branch and the backend
  records "this thread works in the folder itself, not in a worktree". The fixed phrases a failure may carry are listed in
  `backend/lunora/acp/lib/worktree.ts` and pinned both ways by tests.
  **What a git step may print** (`commit.ts#runGitCommand`): a step whose output is read as an answer ends git at `MAX_OUTPUT_BYTES`, and a cut listing is a failed step. A step that runs the person's hooks or sends data (`untilDeadline`: `add`, `commit`, `push`, and the commit that saves a worktree) is read to its end and only the last 64 KiB are kept (`git-long-output.ts`), since a hook that runs a test suite prints megabytes; its exit code is the answer, and the deadline bounds it. The output is never shown or sent: it can quote the environment.
  **Committing in a worktree** (`acp_commit_command`, `apps/desktop/src/acp/commit.ts#requireLinkedWorktree`; protocol 7): a commit may carry `worktreeId`;
  the core resolves it with `consent_for_id`, so a key that is there and is not a registered worktree of a folder whose switch is on is refused
  (`not approved on this computer`), never run in the approved folder, whose files are another tree's. The command carries the repository in
  `folderPath` and the worktree (`worktree: { id, path }`); every git step then runs in the worktree, so no step can stage a path of another tree. The
  desktop accepts the folder only when its `.git` is a regular file, the git directory git reads from it is a direct child of
  `<repository>/.git/worktrees`, its common directory is `<repository>/.git`, and that git directory's `gitdir` points back at the worktree's
  `.git`. All three can be rewritten by whoever can write the worktree (the terminal's writable set holds the git directory's own folder), which is
  why each is checked against the repository's own `.git`, the one thing the person made. Settings, branch, remote and staging rules are unchanged,
  and the repository's own hooks run as they do for the shared folder. A protocol-6 desktop starts threads in a worktree but drops the key, so the
  backend sends `worktreeId` only to protocol 7 (`MIN_WORKTREE_COMMIT_PROTOCOL`). The run is kept under the worktree's path: a switch off, an unpair or
  a pairing stops its later git steps, and removing the worktree is refused while it runs (`CloneRuns.isRunningIn`).
  **Setup in a new worktree** (`apps/desktop/src/acp/setup/`): the repository's `.neore/setup` runs only in a checkout this start made
  (`resolveStartFolder`'s `onNewCheckout`), and only the text the person approved in the local window, by its SHA-256 per folder. It runs
  BY PATH (`bash ./.neore/setup`), read and hashed right before the spawn. bash then reads the file as it goes, so whatever can write the
  new worktree as the person (the agent itself, when not held) could swap or extend it. Accepted: such a process already runs code as the
  person, while running the text instead (`bash -c`) leaves `BASH_SOURCE` empty, so the common main guard does nothing and reports
  success, and `cd "$(dirname "${BASH_SOURCE[0]}")/.."` leaves the worktree. It is spawned before an agent that is not held. A file with
  anything that shows nothing is refused (`shown.ts`'s set; a BOM too). The environment is `acp_setup_env`: the built list, the login
  `PATH`, the Mac character set default and `NEORE*`, and none of the person's agent variables, since the script is repository code. It is
  spawned like an agent (`agentSpawner`), registered with the commits (`CloneRuns`: quit, removal, unpair). Runs belong to the THREAD: a
  Stop of any of its sessions ends them (its command, one that overtook the start, or the backend's `stopped` on a turn's post), except
  the run of another session that a message waits for. As a precaution, a cancel that keeps the queue (every Stop in a sub-agent's thread)
  leaves them, and the backend says no `stopped` there: what waits behind the setup is still to run. No such thread has a setup today (a
  sub-agent's session opens with no worktree, and switch, move and handoff refuse its chat). The reaper's `acp_cancel` is not told apart
  from a Stop's: delivered, it ends them too, and calls off a start of the thread that waits (the reaper's end is never `stopped`). A
  Stop, or a change of PAIRING (`pairingEpoch`, not the guidance epoch, compared with the one the call was PREPARED under, since its
  receipt is written before it is dispatched), while a start makes its checkout, waits for its script or waits behind another start for
  the worktree starts no agent and closes the session as one that never opened, so the worktree stays cleanable. It is asked once the
  start has its folder (a reused worktree) or after its setup's note is owed (a new one). The pairing is asked for every other start too,
  also on a server (pairing the same computer again keeps its servers). A removed computer, or a list of those that cannot be read, calls
  nothing off: no script starts, and `AcpManager` refuses the agent in words of its own. A message sent after the Stop takes the mark off
  its session (`WorktreeSetup.wanted`; not the message of a turn the Stop named, which can arrive after it), and a Stop that arrives after
  that message, for its session or for another of the thread, leaves it (`EarlySends.holds`). Known: a chat stopped while it waits for the
  repository's folder lock still makes its checkout and is called off after it, and its next session reuses that worktree without running
  setup (the note says so). A start already called off stays so: a held script ends at the Stop, so a message sent then usually fails. A
  start in a worktree keeps its messages from the moment it is taken up (`SETUP_OPEN_WAIT_MS`; a handoff, `HANDOFF_OPEN_WAIT_MS`). Notes
  are fixed and owed to the thread (`tellThread`) until its chat has shown them and, for a failed run, an agent has read them. They are
  kept only while the app runs. Those for a script that was not run go to the chat alone (an agent told that could run it itself). The
  approval goes with the folder's last consent. A start in a worktree gets `WORKTREE_SETUP_MS` longer to open, because the backend cannot
  know whether a script will run.
- **Command servers from other agents' files, in the local window** (`mcp_import/commands.rs`, `engine/mcp_commands.rs`,
  `apps/desktop/src/device/mcp-commands.ts`, `device/window/mcp-commands-panel.ts`). The page's read never carries a command, an argument or a
  variable value, and this path never leaves the computer: it is reached only over `LOCAL_CHANNEL.mcpCommands*`, so the sender check of
  the device window is its only door, and the page's `mcpImport` switch does not gate it because no page asks (the person's click and the
  question that names the files are the consent). It reads USER-level files only: the plan is made with `Scope::User`, there is no scope
  parameter, `Plan::run_commands` returns nothing for a plan of project files, and Claude Code's own `projects.<path>.mcpServers` are left
  out (`project_scoped`), because a server scoped to a folder is not the person's account-wide choice and a planted `.mcp.json` must never start a
  program. The file is parsed twice from one handle (once for the classification the page's read shares, once for the keys a server is started
  from) and refused if the two hashes differ. The core keeps the values in a `Launch` (`Debug` prints counts, no `Serialize`); the window and
  the desktop see `CommandRow`: the command line of a server that can be ticked, variable NAMES, issue and skip codes. A `${VAR}` or a bare
  `$VAR` in a command or argument is skipped; in a variable's value it is kept as written and flagged, never expanded. A command or argument
  with a control, zero-width or direction-changing character is skipped (what is shown would not be what runs). `judge_commands` takes out
  what the settings would refuse (name 1 to 40 characters, 1000 bytes, 50 arguments or variables, a name that could share tool names, 20 servers,
  a sandbox that cannot start it at `default_network()`), at the review and again at the add. `mcp_commands_add` is one call: it re-reads every
  planned file and refuses the whole list unless each hashes as it did when the person looked, judges again against the servers saved now,
  and writes through `set_servers`, the same function `settings_update` uses (validation, cache wipe, dropped rules and tool metadata). Plans
  and reviews are separate from the page's (`mcp_commands` slot, ids from one counter), so no id opens the other kind. Env values are
  stored in the local settings as a typed server's are (`McpServerConfig.env`); nothing about them reaches a diagnostics bundle, which prints
  the number of servers only. Each ticked server is confirmed by the desktop with the line it will run, the source file and its tier, one
  native question at a time with Cancel as the default; a question that cannot be shown whole in one dialog is refused, never cut.
  The question also says whether the server would start inside the sandbox (`McpServerStatus` wording: a server the person allowed to run
  unsandboxed is not shown as if its tier held), quotes an argument that holds a space so a boundary is never lost, and names the loader and
  path variables (`NODE_OPTIONS`, `LD_PRELOAD`, `PATH` and the like) because their hidden values can change which code runs; a space that is not
  the plain one in a command or argument is skipped like a hidden character.
  **What a worktree holds** (`worktree-contents.ts#lookThrough`): a folder named exactly `node_modules`, or one whose own `CACHEDIR.TAG` is a regular file with the standard signature, is no unsaved work, a `.env` inside
  it included (packages ship such files), and only where a rule ignores all of it: git names the folders that hold nothing but ignored files (`--untracked-files=normal --ignored=traditional`), so one with a tracked or a new file never qualifies, and
  `check-ignore` is asked about a made-up name in the folder, since git also names one that no rule names when each file in it is ignored by itself.
  Every folder of the worktree is looked through, tracked ones too, for what git deletes without a word or stops at halfway: another repository, a disk mounted there (another `dev`; on Linux any mount, since a bind mount has
  the same one), a folder this account cannot read or change, a path that is too long. Git for Windows deletes through junctions, so there a link in such a folder keeps the worktree. File calls go through `src/original-fs.ts`:
  Electron's `fs` shows an `.asar` file as a folder.
  **Removing** (`worktree.ts#removeWorktree`): git deletes, and nothing here ever does by path. Git drops its record of a worktree even when it could delete only a part, and a computer that goes off leaves a part as well, so the
  registry entry is marked `removing` right before git begins. A marked entry covers no session and takes none of the folder's ten places nor of the hundred overall, and the folder belongs to that removal until `settleRemoval` says what became of it, which every pass, a removal and a start ask before anything else: while a git still deletes it (one
  outlives the app; it is found by its command line, `isBeingDeleted`) or that cannot be told, everything waits; whole (no tracked file is gone) it is a worktree like any other, judged by its chat and a Keep, otherwise the window shows it with Open alone, and it is never committed, since that would take the deleted files off the branch. The mark comes back only where git provably deleted nothing: a git that
        exited without a signal, with every tracked file still there, or one that is not installed; a git ended by a signal, or a failed step that left a tracked file gone, keeps it. A file saved between the look and the end of git's deletion is lost.
  **Cleanup of worktrees** (`apps/desktop/src/acp/worktree-sweep.ts`, `worktree-locks.ts`, `worktree-save.ts`; `envelope.rs` `Domain::WorktreeState`, `engine.rs#sign_worktree_state`): a worktree whose
  thread was archived or deleted is removed 7 days later, and only when it is clean (no tracked change, no untracked file, no non-empty ignored file outside a folder that a tool makes again, no repository of its own, no merge, rebase or cherry-pick
  under way; a stash is not counted, ancestry is not used, the branch is never deleted). The backend says where each thread stands (`POST /hosts/worktree-state`, signed under its own `worktree_state` domain,
  which only ever signs a payload of this device holding 1 to 50 distinct eight-hex ids, or ids with `kept` / `removed` (a removed one with the branch and commit its work is on, when they were read), never a path); THIS side decides, from the answer's own time against its own clock
  (`WorktreeSweep` takes `now`; the signed `issuedAt` is always the real time). Everything uncertain is a no: a non-200, a timeout, a malformed body, an id the answer leaves out, `unknown`, a missing or
  future time, a worktree the person chose to keep (`worktree-keeps.json`). `unknown` is listed in the window as "not linked to a thread" and never removed on its own. Removal goes only through
  `removeRegistered`, inside the worktree's lock (`WorktreeLocks`), which a start in that worktree also holds from the folder's resolution until its session is registered, so the "nothing runs there"
  check is made while no start can slip in; the lock also covers the report to the backend, so a session that starts after a removal opens `active` after the report, not before. "Commit to the branch and remove"
  (`saveWork`) stages everything git does not ignore, commits with the repository's hooks (`--no-verify` is never passed), pushes nothing, and the removal then looks again: an ignored file with content keeps the
  folder, unless it is in a folder that a tool makes again. A refused commit puts the index file back byte by byte (a tree of it would lose the skip-worktree and assume-unchanged marks, and the next commit would take what they hide). Where staging it all leaves nothing to commit, the index stays as staged and the next look decides. `add` and `commit` flush what they write (`core.fsync=all`): the folder is the only other copy. It runs the same repository checks as a commit from a chat (`requireRepo`). `removeRegistered` also removes the repository's empty container folder (`dropEmptyContainer`) when no other worktree of that folder is registered and the container is still the one the registry recorded (the registry forgets its identity with its last entry, and an existing container is accepted only with one, so a leftover would refuse the next worktree); a container with anything else in it stays. Because the container is shared, that step of a removal (the unregister, the check for siblings and the drop; not the git work or a commit before it) and a start that makes a worktree in it both take the repository's own lock (`folderKey`), after the worktree's own, so a start never meets a container being taken away. Asked on launch, when a session ends and every 6 hours; a session of the thread that is still open (an archived chat keeps its
  idle session until the app quits or the session is closed) holds its worktree until then. The development build's "Run cleanup as of…" moves only the sweep's clock.

- **Retiring a chat of a run** (`src/acp_retire.rs`, `apps/desktop/src/acp/retire.ts`, `worktree-sweep.ts#retire`): the person kept another chat of the same message. A signed `acp_retire`
  names a folder, a worktree, the run and the chat that is kept, and its envelope the chat that goes. Its word alone removes nothing: `refusal_of` judges it by the registry (the entry's
  `thread_id`, its `run_id`, written when the worktree was made and never changed, that it is not the kept chat's, that the kept chat's own worktree of that run is there and whole, so one always
  stays, the approval, the switch), at `acp_prepare` and again, through `acpRetireRefusal`, inside the worktree's lock before the agent is ended, before and after the commit and right before git
  deletes. Each of those also asks whether the call's time is over: the person was told by then that nothing came of it. The rest is "Commit to the branch and remove" (`saveWork`, then the removal
  that looks again), with the agent ended first (`closeSessionsIn` waits for the processes).
  - Before the folder goes: the branch and its commit are read (`headOf`), and a commit that only the worktree's own reflog holds keeps it (`worktree-loose.ts#looseCommit`, which
    reads the logs itself: what a rebase wrote on its way, a commit that came from elsewhere and one that was amended do not count) and is named in the answer, as `commit` without a `branch`, so the
    person can put a branch on it. Branch and commit are written on the registry entry with the `removing` mark (`work`), so a second call after a cut-off one, and the report, still say where the work is. A folder that is not there and has no
    such mark was moved: `not_there`, and neither the registry nor git forgets it.
  - The answer is a closed document, `removed` or `stayed` with one of `REASONS`, pinned to the desktop's and the backend's lists by tests. With the folder, what the backend has to be told is written to
    `worktree-reports.json` before the registry forgets the worktree, and stays there (100 at most, 30 days) until the backend has taken it: told again with each pass of the cleanup and with each
    call that arrives, and never for a worktree that was made again since. Cut off anywhere, a second call goes on where the first
    stopped. `KeptChats` lets one choice for a run through at a time. A quit or an unpair aborts the commit and holds the removal back; a removal git has begun is settled as any other.

- **Open sessions** (`src/acp_sessions.rs`): the core never runs an agent, so "open" is a report from the desktop, but the identity is the core's. `acp_prepare` records an *expected* session from the verified start (`agent_key`, `folder_id`, the worktree id), keyed by the backend's session id, so a report can only open a session the core itself saw signed; the desktop calls `acp_session_opened` once the agent answered its handshake (`manager.ts#startSession`, backend starts only) and `acp_session_closed` when a session ends or its start fails (`sessionChanged`). Each open session has a `serial`; a reader that outlives one call (a read that may take a while) checks `acp_session_still_open(id, serial)` before returning, so a session closed meanwhile, or closed and started again under the same id, does not match. Both lists are bounded (256 open; 64 expected, oldest dropped) and a full open list refuses a new report instead of forgetting an open session. A redelivered start never rebinds an open session, and a start verified before a pairing change is not recorded after it (`acp_prepare` reads the registry's generation first, `clear` moves it). Servers are not tracked: their starts are signed with the server's secret and their agents run elsewhere. The list is memory only, as an agent dies with the process, and `engine.rs` clears it at every pairing and unpair beside the epoch bump.

- **The files view** (`folder_view.rs`, `engine/folder_files.rs`, `apps/desktop/src/host-files/`): the page may look at the folder of an open coding thread without the bytes ever passing through the backend. The page asks the backend for a short ticket (ids and times, never a path), hands it to the desktop over its own channel (`hostLocal.hostFiles`, only the main window's top frame, the same sender check as the MCP import), and the core serves the bytes in the IPC reply. A device-call output would be stored for 30 days; this is not one. `save` hands over a whole file (at most `SAVE_CAP`, 64 MiB) for a copy the person saves from the viewer: judged as a read is, never cut, and offered by the page only where the app has the `host-files-save` capability. Why each check lives where it does: the core, not the desktop, decides that the session is open (`acp_sessions`: opened from the signed start and the desktop's report) because a caller's word is not a control; the desktop adds the one question per folder per app run, because only the app can show a native dialog, and a local audit line (relative path, size, outcome, time) in `<userData>/files-view.log`, never posted and not part of the diagnostics. The ticket is not single-use (one ticket serves many reads for five minutes), so its replay defence is the expiry, the open session and the folder's switch, all judged on every request. A path is never folded (`..` is refused, not resolved) and the walk follows no link; the open handle is then looked at for a regular file with a single name, since a hard link to a key file inside the folder passes name lists and `O_NOFOLLOW`. On Windows the hard-link count (`GetFileInformationByHandle`) and a second look at the handle's real path against the secret list are type-checked for the Windows target but have never run, since the `folder_view` tests are Unix-only. NTFS short names such as `CREDEN~1.JSO` open a file the request does not spell, so a segment with `~<digit>` is refused on Windows before anything opens (the check of the text is tested on every system). Names are compared after Unicode case folding (`.ſsh` is `.ssh` on a case-insensitive macOS volume). The manifest reports `filesFolders` (ids of folders whose switch is on) and the protocol is 8: a build below it has no ticket check, so the backend must never sign a ticket for it (`MIN_FILES_PROTOCOL`).

- **A move of a thread into its own worktree** (`device-core/src/acp_move.rs`, `fs/writer.rs#copy`/`observe`, `apps/desktop/src/acp/move/`, `acp/manager.ts#moveBlocker`/`holdForMove`; the call has no caller yet and `BACKEND_PROTOCOL_VERSION` is unchanged: the backend change that sends it raises it). What to know before changing it:
  - **The call** is `{ mode: "plan", sessionId }` or `{ mode: "apply", sessionId, token, worktree: { id, prefix? } }` (`id`: eight hex digits, `prefix`: a short branch prefix of letters, digits and `._-/`). Any other key, a path above all, refuses the call, as a restore does. The core finds the session in `acp_sessions` (a start it verified and the desktop reported open), so the folder and the agent are its own record, never the call's: no open session is `session_not_open`, a session already in a worktree `already_in_worktree`, a folder whose worktrees switch is off `not_enabled`, a server is refused. After a restart the record is gone, so a redelivery is answered from the receipt (`interrupted`), never prepared again.
  - **The answer** is `acp_move::output` through `acp_sign_list` (`acpSignList` routes by tool): `planned` (`rows`, `totals`, `more`, `unnamed`, `terminals`, `hooks`, `token`) or `ready` (`totals`, `branch`). A row is `{ change: changed|new|deleted, fate: copied|stays, path, why? }`; a copied row is judged as a restore's row, and a stay needs a `why` (`hard_linked`, `hidden`, `ignored`, `nested_repository`, `not_a_file`, `secret`, `submodule`). Credential names are listed by name as stays and are the one case judged as text plus "no `.git` segment, and really a credential name" (`writer::judged` would refuse the whole list). A name that is not UTF-8, or that the writer would not take (`:`, a backslash, a NUL, a `.git` segment, over 1,024 bytes), stays and is only counted in `unnamed`. Every other ending is a refusal word from `REFUSALS` (`acpSign`), pinned to the desktop's list by `apply.test.ts`.
  - **The token** (`move/fingerprint.ts`) is a SHA-256 over the commit and, sorted by raw name, every file the move deals with: a file that is copied with its look on disk (kind, mode, size, mtime, ctime, inode), a file that stays with its name, change and reason only, **and nothing of what git lists as ignored** (a log that keeps growing must not refuse every move; ignored names get no `lstat` and only the first 1,000 are held, the rest are counted exactly in the totals). The plan keeps nothing else, and an apply that lists the folder again with another token is `changed_since`. It covers every file, not only the 200 rows listed. The list is read from `git status --porcelain=v2 -z --no-renames --ignore-submodules=all` (and the same with `--ignored=matching`; a `#` record, which `status.showStash` adds, is skipped, and anything git wrote to its error output, such as an untracked folder it could not read, is `unsafe_state`), `ls-files -v -z` (every skip-worktree and assume-unchanged path is a `hidden` stay and none is opened or hashed; a skip-worktree path that is not on disk is a sparse hole and is left out) and `ls-files -s -z` (every gitlink whose folder holds anything is a `submodule` stay, and no git runs inside it), as bytes (`GitOptions.bytes`), through the engine's git runner with its safe flags and environment; a listing that overflows is `too_many_changes`, never an empty one. A filter other than git-lfs's in the person's own git config (`filter.<name>.clean` or `.process`) that a tracked path names (`check-attr --stdin -z filter`, asked only when such a filter is defined) is `unsafe_state`: a lossy clean filter can make a changed file read as unchanged, and then no list shows it. Bytes are copied, never git objects: `git add` converts line endings, runs filters and aborts on states that are fine for a move. The folder's index, refs and objects are never written.
  - **An apply** holds the session (`holdForMove`: no turn from the window, the backend or a hook, and the folder's hooks quiet), takes the worktree's lock then the folder's (refusing at once, `work_running`, when the folder's lock is held or a commit, a restore, a clone or another move runs there), lists the folder again, makes the worktree with `createWorktree` and **registers it in the core before copying a byte** (a crash after that leaves a worktree the core and the window know; one made and not registered would leave a container that refuses every later worktree there). Then deleted files go (deepest first, and the folders they empty), the rest is copied by the core, the worktree is read again (bytes, bits, link target; the folder is not read again, the final listing's token covers every look of it) and the folder is listed once more; a session that closed meanwhile is `session_gone`, never `ready`. **The undo** runs inside the worktree's lock (`worktree.ts#undoCreatedWorktree`). It first renames the folder to `<id>.undo` in its container (which must still be the one it was made in, by device and inode), so a file saved to the worktree's path from then on cannot land in what is deleted. Then it lists every file there and judges the folder under that name (`move/undo.ts#holdsOnlyOurs`): HEAD and the branch are still at the commit it was made at, nothing is staged, `ls-files -v` shows no hidden path, every listed file is the root's `.git`, tracked or copied by this call and every folder holds such a file, was made for a copy or is a submodule's empty one (git's status is silent about a repository made in a tracked folder, a pipe and an empty folder), and every path that differs (changed, untracked or ignored) is one this call copied or removed, holding the bytes it wrote. Only then exactly the listed files are deleted, each only while it is as it was listed, and folders only while empty, so what a program inside the folder saves meanwhile stops the removal and stays, and the files already gone are written back from the index (`checkout-index`); each file is taken to a name of the call's own and looked at again before it goes, so a save to its path meanwhile stays; a write through a file already open is not covered. Then go git's record, the branch, the registry entry and an emptied container. Somebody's work is renamed back and stays registered (or keeps the `.undo` name when something is at the path again). An undo the app stopped in leaves the `.undo` name: the next start or removal of that worktree writes its missing files back and gives the folder its own name (`bringBack`), only in the recorded container; when something is at the path too it is refused with a phrase that names the second folder. Whatever refuses keeps the folder, its registration and its branch, and the call answers its original reason; the person finds the worktree in the local window's list. A folder that cannot be removed stays registered and listed. There is no journal and no timer: the crash case is a registered worktree whose copies are partial, which the backend answers `unknown` for and the cleanup lists and never removes. The deadline is the call's own (`expiresAt` less 30 s, kept for the undo and the answer); a plan has the same deadline and, like an apply, runs as work in the folder (`env.run`: a quit asks, an unpair or a withdrawn approval stops it, a commit or clone running there is `work_running`) and ends `session_gone` when its session closes. Every step runs with hooks off: `core.hooksPath=` and `hook.<event>.enabled=false` for the events these steps can fire (`HOOKS_OFF` in `worktree.ts`), since a `hook.<name>.command` of a global config (git 2.54 and later) ignores `core.hooksPath`. Git 2.54 ignores the switch of an event too, so the first step lists the settings and every step runs with each named hook off by its name (`git-env.ts#withoutConfigHooks`; a clone does the same). An unknown error is logged by its class and step only (`acp_move apply: RangeError in the copy`), never a path or git's text; `createWorktree`'s notices (large files left as pointers, submodules not set up) are not part of the signed `ready` document, whose shape the backend parses.
  - **Copying is confined in the core** (`writer::copy`, `DeviceState::acp_move_copy`): the source is opened through the approved folder's path one component at a time with `O_NOFOLLOW` (a hard-linked file, a pipe, a device, a folder or a name over 100 MiB is refused, judged on the open handle) and must look as the plan saw it (`SourceLook`: size, mtime in ns, inode, mode; the desktop passes the plan's look with each copy, and a different one is `changed`, answered `changed_since`), the bytes and the permission bits come from that handle, and the destination is written as a restore writes (each component `O_NOFOLLOW`, a temp file made beside the name with the exact bits before the first byte, renamed over it), without a flush for each file (a restore keeps its flush), and a folder the copy makes keeps its source's bits with the owner's rwx always on. It did not fit `checkpoint_*`: those need the checkpoints switch and take bytes from the caller, and the destination takes the source's bits instead of keeping its own. The source is always the approved folder and the destination always a registered worktree of it (`consent_for_id`), and removal reaches worktrees only. A hook, a terminal or a link planted in either tree cannot make a write land outside the two. The writer is Unix only; elsewhere the move answers `unsupported_platform`.
  - **Not carried** (`stays`): ignored files, credential names, hidden-from-git paths (all of them), nested repositories, submodules (never opened, no git inside), hard-linked files, anything that is not a file or a link, a link whose target is not UTF-8 or over 4,096 bytes and a file this account cannot read (both `not_a_file`, found in the plan and never as a late `copy_failed`). A plan lists what stays and matters first, then the copied files, then the ignored ones, so the 200-row cap never hides the first. A copied file or link over which something stays (a tracked credential below a folder that is now a file) is `unsafe_state`. Refused before anything is made: a merge, rebase, cherry-pick, revert or bisect, unmerged entries, a sparse checkout, a repository whose own settings run programs (`requireRepo`), over 5,000 files, 1 GiB, or one file over 100 MiB (`too_many_changes`, never a partial copy).
  - **Tests**: `move/states.test.ts` (one row per state of the folder, against real git; the file steps are a plain-`fs` stand-in of the core's in `testing/move-core.ts`), `move/apply.test.ts` (failures leave nothing, the crash case, limits, refusals), `move/review.test.ts` (the token, stays, the undo's checks, stops, hooks), `move/addon.test.ts` (a plan and an apply through the BUILT addon; skipped with its reason where the addon is not built, a failure on Linux in CI, which builds it through `vis affected build`), `fs/writer/tests.rs` (the real confinement), `acp_call.rs` and `acp_move/tests.rs` (the parse table and the signed document). The credential names the stand-in and the core agree on come from one table, `tests/common/secret_names.json`, read by `secret_names.rs` and `testing/move-secret.test.ts`.

- **Carrying work to another computer** (`device-core/src/acp_handoff.rs`, `apps/desktop/src/acp/handoff/`; protocol 13, a signed `acp_handoff`). What to know before changing it:
  - **The call** names ids, the plan's token, `repoKey` and `seal`, and has an exact set of keys per mode (only a delete may lack its `seal`). The folder and the worktree come from the core's own record of the open session (a delete's folder from the approval), as for a move. The answer is `acp_handoff::output`: `planned` (rows, totals, `commits`, token), `captured` (counts and `seal`) or `deleted`; there is no key a branch, an address or a commit id could ride in.
  - **A git directory of the call's own** (`private-git.ts`), under the app's data and gone with the call. The first checks (`requireRepo`, the address of `origin`) run in the repository; every step after them runs in there: listing the folder, building the trees, judging, the commit, and all that talks to the remote. It has the repository's objects as an alternate, its index to read, copies of `info/exclude`, `info/attributes` and `shallow`, and `GIT_WORK_TREE` set to the folder. It does not have the repository's config, hooks or replacement refs. A scan can take minutes, and a background process of an agent can write a filter, an `fsmonitor` or an `insteadOf` in that time: none of them is read. Settings come in the environment (`GIT_CONFIG_COUNT`), read once in the repository so an `includeIf` for its folder counts.
  - **Which settings.** The person's own, without hooks, filters, includes and remotes, and without `url.*`: `git remote get-url` has applied a rewrite once, and a second time could lead elsewhere. Of the repository's, only how its files are read (`core.autocrlf`, `eol`, `filemode`, `ignorecase`, `precomposeunicode`, `symlinks`) and who commits (`user.name`, `user.email`). **The rule for contents: a file is stored as `git add` in the repository would store it, but no program runs.** Line ends, `text`, `eol`, `ident` and `working-tree-encoding` of `.gitattributes` and `info/attributes` count; a filter they name has no driver there.
  - **A file with a `filter` attribute never goes** (`filtered`; `large_file` for `lfs`), new or changed, because it would go as it is in the folder: with an encrypting filter that is the clear text. The attribute decides, whoever set it (`.gitattributes`, `info/attributes`, the person's `core.attributesFile`, a macro) and whether or not a driver of that name exists; only `-filter` and no attribute at all let a file go. Without its filter git cannot see that such a file is the same, so one that was only touched can be listed as staying. In a local commit the blob is what the filter wrote, and it goes: the scan judges it like any other, so a commit made around the filter is found, and one whose encrypted text looks like a token refuses the handoff.
  - **The executable bit** comes from the disk, or from the index where `core.fileMode` is off. A rename that changes only the case deletes the old name (`move/enumerate.ts#renamedCases`, for a move too): on a disk that ignores case the old name still finds the file, so the index and the file's identity decide.
  - **A capture writes nothing to the repository**: no object, no ref, no index, and the working tree is only read. The commit is a plumbing commit by the person's configured name (a fixed one when git knows none), unsigned, with no hook, which the confirmation says. When the folder adds nothing to the last commit, that commit is pushed.
  - **What is judged is what is pushed.** The folder is listed with a move's own enumeration (`move/enumerate.ts`: the same stays, the same refusals) and the tree is built from it. Every changed file is read back from the tree: one over 5 MiB stays (`too_large`), and so does one the shared detector flags (`looks_secret`, `@neore/ai/utils/secret-redaction`; of a binary file it reads the plain text in it, in one or two bytes a character, not what is compressed; behind a UTF-16 mark both readings). The tree is then built again without it. A tree that changes a name the list does not carry is refused.
  - **The token** is a SHA-256 over the push address, the last commit, the tree, the ids of the local commits that go along and every file with its fate. It is about content, not times. A capture reads everything again and compares. The folder's lock is not held while the remote is asked or files are judged; it is taken for one more look at the repository's config, the attributes and the files, which judges nothing twice.
  - **Local commits go along**, because a branch takes its ancestors with it, and a file in them cannot be left out. So `outgoing.ts` judges every commit the remote does not have: a credential's name anywhere in them (also in one a later commit took out again), a flagged content, or a secret in a commit's message, author or committer is `secret_in_commits`, a file over the size or a large-file-storage pointer `large_in_commits`, and the whole handoff is refused. File names come from `diff-tree`, never from `log`: the person's `log.*` settings change what that prints.
  - **"The remote has it"** is what the remote's branches and tags reach at that moment, never `refs/remotes/origin/*`: those can belong to an address `origin` had before, and anything that runs in the repository can write them. When the remote has tips this clone does not have, the commits behind them are fetched without files (`--filter=tree:0`) into a second directory, only to compare. `git fetch --negotiate-only` would be cheaper and is wrong here: a server says yes to any commit it still holds, one of a deleted branch or a fork included. A server that ignores the filter sends whole files: the fetch is stopped above 64 MiB (`HANDOFF_LIMITS.historyBytes`, some hundred thousand commits), and is not begun without twice that much free space. When it fails or is stopped the answer is `remote_moved`, never a longer list. The commit ids of the chat's own history go to the remote in that step, as in any fetch, and no other branch's: git would offer those through the alternate, which `core.alternateRefsCommand` turns off. Right before the push it is all asked again, since a branch deleted during the scan would make the push carry commits nobody was shown; what is left is the moment between that answer and the push.
  - **Signatures** (`signature.ts`): the detector flags the encoded lines of every signed commit. They are left out only in `gpgsig`, `gpgsig-sha256` and a `mergetag`, and only when they decode to an OpenPGP, SSH or X.509 signature that fills them; what is left out is still searched for the known shapes of a token.
  - **The push** goes to the literal address rebuilt from its checked parts (`remote.ts#gitAddress`): https, or ssh as `git`, on the hosts a commit may be pushed to, one refspec, a branch that must not exist yet, no tags. `origin`'s fetch and push addresses must name one repository, and no remote may be named like the address. ssh asks nothing (`BatchMode`, a known host only) unless the person configured an ssh command of their own.
  - **A push nobody heard the end of.** `push-record.ts` notes the commit and the time before the push, beside the app's other data, where nothing that runs in the repository reaches it; it survives a crash. Only `--porcelain`'s word that the ref was rejected is `push_failed` and takes the note away. Any other end is `push_unknown`: the remote can take a branch after git gave up. A delete then comes without a `seal`, to this computer alone, and compares the remote's branch with the note. While no branch is there it answers `not_on_remote_yet` for ten minutes, and "deleted" after that. Without a note and without a seal it answers `branch_unknown`, whatever the remote has.
  - **Large file storage**: a changed file kept there stays (`large_file`): git would commit a pointer whose content a push without hooks does not send.
  - **The other computer** (`receive.ts`) checks that its folder is the same repository by its own remote, fetches that one ref with no tags and no hooks, and goes on only when it holds the commit that was pushed (`seal`): everyone who can push to the repository can push to the branch, and the agent would run what it finds. The fetch runs before the folder's lock is taken (`worktree-start.ts#fetchWork`), since it can take three minutes; the branch is put there under the lock (`place`), and dropped once the new worktree's own branch holds the commit. A start that names work and cannot have it starts nothing; its phrases are in the backend's `WORKTREE_REASONS`. Messages sent meanwhile are held as long as the backend gives the session to open (`HANDOFF_OPEN_WAIT_MS`).
  - **Delete** reads the branch's tip from the remote, compares it with the seal, and deletes with `--force-with-lease` on that tip, so a commit somebody added since is never lost.
  - **`RepoKeys`** (`repo-key.ts`) hashes each approved folder's `origin`, and the core puts the hashes into the offers (`acpSetRepoKeys`, which takes nothing but 32 hex digits). The backend answers with the account's key and with whether it wants the hashes: without the flag no folder is named. **A manifest never waits for them and never fails with them** (`repo-key-offers.ts`): it goes out with what the core has, the folders are read beside it (the first 50 pairs, at most every 30 seconds, and once an hour), and another manifest is asked for when something changed. No answer is not "none": while the backend is silent, or does not know the flag, the core keeps the hashes it has and it is asked again after five minutes. The key is held in memory for the pairing it was given to; without it a handoff is refused.
  - **The detector is made for chat text** and errs towards finding: in this repository it flags about one source file in twelve (`const token = …`). Such a file stays and is listed. It takes about 0.7 s per MB, so `scan.ts` reads in slices with a pause after each, in the main process.
  - **Tests**: `handoff/capture.test.ts` and `handoff/receive.test.ts` run real git with a bare repository of the test's own behind a `github.com` address (`testing/handoff-world.ts` swaps it in the git runner; nothing talks to a network). Not on Windows yet, as a move.

- **File checkpoints** (`device-core/src/acp_checkpoint.rs`, `fs/writer.rs`, `apps/desktop/src/acp/checkpoints/`): the engine that records the files of a session root before and after a coding agent's turn and puts them back, wired into turns (protocol 9). What to know before changing it:
  - **The store** is a bare git directory per session root under the app's data (`<userData>/checkpoints/<folderId>[-<worktreeId>]/`), refused when it would be inside any shared folder (`isInside`, shared with the clone staging check). The agent runs as the person and can read or write it: it keeps copies, it is not a security boundary, and the engine maps ids only through its own `index.json`.
  - **A capture never uses `git add`.** The folder is listed here (`capture.ts`): `.git` is a boundary (a nested repository is skipped whole), names on the shared secret-name list (`isSecretPath` through the addon) are skipped, files over 5 MiB, devices, pipes and hard-linked files are skipped, and a name with a newline is skipped. Blob ids are worked out here and the blobs are written here as loose objects, from the bytes that were read and judged (never by handing git a path to open again, which could be a link put there since), so no attribute, line-ending or filter setting can change a byte; a tree is made from a private index (`update-index --index-info`, `write-tree`) and checked against what git kept; a blob is read back with `cat-file`, never checked out. A `.gitignore` is recorded even when a rule ignores it, since the next state is read under the rules of the last one; a path the rules ignore is seen and listed as skipped, so a plan never takes it for a file that is not there. A link whose target is not text is not recorded.
  - **Ignore rules**: the `before` of a turn reads the folder's own `.gitignore` files fresh, so a rule edited since the last turn applies at once (owner decision); the `after` of the turn takes the rules of its own `before`, so a `.gitignore` the agent edits during a turn does not hide what it changed. The rules are put in a scratch folder as ignore files only and read with `check-ignore --no-index`, level by level. A plan reads the folder under the rules of the chosen state, so a rule added since cannot hide a file from a restore to an earlier point: it is still a row, and later states only change its `edited` or `conflict` mark (a file on disk and in no state is a `conflict`, unticked). A restore to a point recorded after a rule hid a path reads the folder under that rule, so the path is not a row there. A path over 1,024 UTF-8 bytes (the writer's limit) is never recorded and never a row, so one such file cannot make the core refuse a whole plan.
  - **A plan** (`restore.ts#makePlan`) is the paths that differ between the chosen `before` and the folder now. `edited`: changed outside a turn (between turns, across a state that was not recorded, or since the last recorded state); `conflict`: on disk, absent from the chosen state and from every recorded later state. Both are for the window to leave unticked. Files the capture skipped are never rows. A name with `:`, a backslash, a newline or NUL, and a name git will not hold in a tree (`.GIT`, `git~1`), is not recorded. At most 200 rows (`too_many`). The token hashes the checkpoint id, the folder's tree and the rows; it is good for one apply (`index.json#used`) and is spent before the first file changes, so a restore the app stopped in cannot be applied again with it after a finish or an undo.
  - **An apply** captures the folder first (kept as "Undo restore": `refs/neore/pre-<id>`), makes the plan again from that capture and refuses `folder_changed` unless its token is the one confirmed. Each row is written through the Rust writer held to the identity the file had in that capture, so a file that changed since is skipped (`partly_restored`); rows run deletions first, deepest first, then the writes, so a file can take the place of a folder. The writer moves the old file aside before it checks the identity, and links the new one in only if the name is still free, so a save that lands in between is never overwritten. `restore-<id>.json` records each row as it is done. A journal still `applying` is an interrupted restore: `finish` runs the rows left (a file that already holds the restored content counts as done), `undo` puts back what the folder held before, for the rows that ran (and one that landed just before the app stopped), skipping any file changed since; it runs as a journal of its own, so an undo the app stops in is finished the same way. `finish` and `undo` are refused while a session of the root runs or the switch is off. A new plan or apply is refused while one is unfinished. A restore an undo has taken over is the undo's to finish, never both, and prune keeps the checkpoint an unfinished restore or undo needs and the safety copy of a restore an unfinished undo reads.
  - **Two rows about one place** (`restore.ts#samePlace`): a rename only in case on a disk that takes both names for one, and `a` against `a/b.txt`, give a delete row and a write row that meet at one file. Finish and undo tell this by the identity on disk, never by comparing names: a write does not count as done while the delete of its place has not run, and an undo takes the written file away first and puts the deleted one back where nothing is. Treating the two rows apart deleted the person's only copy.
  - **Modes**: a file that is replaced keeps its permission bits and changes only its execute bits, so a private file stays private; a new file gets the umask's bits (`0755` when it is executable). Links are restored as links, never followed.
  - **Limits** (provisional): 30,000 files, 500 MiB of new objects and 10 s per capture; 100 checkpoints, 30 days and 2 GiB per root, oldest first (`prune.ts`, in the background: see "Upkeep"). A capture over a limit is `not_recorded` with its fixed reason and the prompt goes on. A `too_large` leaves the folder's toggle ON: the next turn's `before` reads the folder and its rules fresh and tries again, so removing the tree or ignoring it in a `.gitignore` records again by itself (no `after` is walked for a turn whose `before` was too large). The refusal names, to this computer's local window only, the one top-level directory that held most of what went over (`Checkpoints.tooLargeNow`, `LOCAL_CHANNEL.checkpointsTooLarge`, a line under the folder's row until a capture is recorded); never a path deeper than that name, and never part of a record or a post. Only what is kept going over the 2 GiB budget with no way under it switches the toggle off (`onOverBudget`): nothing older to drop, or a repack that fails, which drops no checkpoint for the size because that would free nothing. A restore asked for while the folder is too large to read is refused `checkpoint_gone` (its plan needs a capture of the folder).
  - **Upkeep** (`upkeep.ts`, `collect.ts`): no turn waits for it (a repack of 1 GiB took 87 s at a turn's end). A turn's `after` asks for a look at its store and ends; `Checkpoints.start` asks for one at every store at launch and every six hours, so the 30 days hold for a chat with no more turns and while the switch is off. One queue for the whole computer. A look is short and under the root's lock: age, count, refs that no record or journal names, and a store with nothing left is removed. A repack (`git gc --prune=now`) starts at most once an hour per store (`upkeep.json`), under the lock but not holding it: every holder of the lock goes through `Checkpoints.exclusive`, which stops it first, so no object goes while a capture or a restore is at work; a new step that takes a root's lock for its store must go through it too. It runs in a process group of its own (`acp/process.ts`), since git repacks with child processes that a signal to the first does not reach, and ends with the app. One that was stopped is tried again after ten minutes, and the `*.lock` files its git processes left in the store's git directory go first, under the root's lock, before a look drops refs and before the next repack. A store with no checkpoint left but a finished restore's journal is looked at too, so that journal ages out and the store goes with it. What must go for the size is worked out before any goes (`rev-list --disk-usage`), after a first repack.
  - **When a store goes whole**: with its worktree (`WorktreeSweep` `forgetCheckpoints`, inside the worktree's lock, for every way a worktree is removed or found missing); when a look finds its worktree certainly gone (`gone.ts`: the folder is approved and there, the registry does not list the worktree, and nothing is on the disk where it was; that the registry does not list it is never enough, since a settings file that could not be read lists none); when nothing is left in it; with a folder's approval that the person withdrew, and on removing an agent with a folder that had an approval or a worktree before and has neither after (a folder that never had either is left alone). An agent's update takes approvals as well: those copies stay until the folder is approved again or they are too old. An index that cannot be read deletes nothing until the file itself is 30 days old, and a name that is not an id of this app's is never touched.
  - **A restore answers with one closed document** (`acp_sign_list`), never git's text or a path outside the plan's own rows. `checkpoints/answer.ts#runRestore` builds it: a plan's rows (a list that would pass 16 KiB is `too_many`, never cut), a finished apply's phrase and counts, or a throw of one fixed phrase; any other error is `failed`, so no git or file error text is ever signed or kept. `HostCommands` holds the document in memory only until it is signed (a receipt would keep paths for days); an apply's phrase and counts (no paths) stay in the receipt like a commit's detail, so a redelivery after a lost answer signs them again; a call cut off by a restart is refused `interrupted` from its receipt, and a redelivered plan signs a bare `accepted` (the backend reads that as no plan; the person asks again). The backend clears the dry-run list (`docs/agents/backend-acp.md`).
  - **Wiring into turns** (`session.ts`, `manager.ts`, `device/index.ts`): `run` is unchanged and still the one route to `session/prompt`; `prompt` awaits `recordBefore` after the turn has started and the session is busy, so the queue's drop and stop rules never move. A Stop during the capture ends the turn as cancelled without sending the prompt. `afterTurn` runs inside `observeEnd`, before `turn_end` is queued, only for a turn that ended by the agent's answer (a session that is ending keeps its `before` alone). One `Checkpoints` per computer is built in `device/index.ts` over the same `WorktreeLocks` as worktree starts, so every session of a root and every restore take one lock; `rootBusy` counts running, queued and being-handed-over turns of the root; a restore holds the root's hook runners quiet (`holdForRestore`). A servers' manager gets no recorder (`folderIsRemote`). Only a store kept over its size budget switches the folder's switch off, through the core's own `settings_update` (switching off names no pairing epoch); a capture that is too large does not.
  - **A restore the app stopped in** is finished or undone from the local window only (`device/checkpoint-resume.ts`, `LOCAL_CHANNEL.checkpointsInterrupted` / `checkpointsResume`, rows in `window/checkpoint-restores.ts`): the buttons are drawn only for a folder (or worktree) that has an interrupted journal, the window names ids and one of two words, and the main process asks once in a native dialog (Cancel is the default and the cancel button) before `Checkpoints.resume`, which is held to what an apply is held to (refused while a session of the root runs, queues or hands a prompt over or a commit of it runs, folder lock, hooks quiet). The restore an undo itself was cut short in is finished, never undone in turn. The answer is a fixed sentence with counts; a file or git error is never shown. Until one is finished or undone, every plan and apply of the root answers `interrupted`. **A row it stopped inside**: the writer moves the old file aside (`.neore-restore-<pid>-<n>-<nanos>`, in the same folder) before it uses the name again, so in between the name is missing. Finish and undo take that half step back first, for EVERY open row (`restore.ts#undoCutOffRows`, `writer.rs#put_back_cut_off`): a Finish that was stopped too can have been at any of them. The journal names the row that is begun next (`running`), written down before it is; where the app's own data folder cannot be synced, a power cut can leave it one row behind. The file goes back only while nothing has the name, and only from a name of this writer's shape beside it that is the captured file: inode, kind, time and size, on the device its folder is on now (the captured number of the device can change with a restart or a mount; the rows after it are held to the captured stamp, so after such a change Finish leaves them, and an undo, which reads its stamps anew, does not). It is a rename that refuses to replace. A file that was to be replaced and was written to while it was aside goes back as well, with the newer text, and its row is left, and told so. The row is left with nothing touched when a file that was to be removed changed aside (only its number would say which file it is, and a number is given out again), or when the new file had been put in place and is gone since (what that write had made ready is not beside it; the two names share their `<nanos>`, and in a leftover of an earlier version, which took a new time for each, the `<n>` follow one another): that may be the person's own deletion. So a person who deletes the ready file while the old one is aside gets the row told as left as well. **One place decides what a refusal means** (`restore.ts#ask`; `refusals.test.ts` runs every word, step and kind of row for both): `changed`, `denied`, `outside_folder` with the folder itself open, `path`, `secret` and `too_large` are about one path, so its row is left and the others go on. Any other word, an unknown one too, `aside_denied` (the writer found the file aside and may not put it back now; for any row, since the journal can name another one), and a folder that cannot be opened as a whole, stops the run with the journal still `applying`: Finish and Undo stay offered, and the window says what the person can do about it (`StopReason`: the folder is closed, a link or a closed folder is in the way, not allowed, checkpoints off), never which file. For the `running` row's put-back only `changed` leaves the row, because closing the journal takes away the way to put its file back; a link in the way of that one file therefore holds the restore open until it is gone, and so would a name that a later version's list of secret names refuses. "Cannot say" is never read as "nothing there". The writer keeps its side: whatever word a write or a removal answers, no file of that name is aside afterwards, except when neither the new file nor the old one could take the name (`WriteError::Aside`, told as `io`), and then what was made ready stays too. **"Restored" is only said when every file is there**: at the end a file that was put in place and is not seen there counts as left; in an undo also every file it had nothing to do for that is not what the folder held before the restore, by content (one the person saved under the free name, say). **Durable before it is noted down**: a restore syncs the folder after the rename and before the row is journaled (a move into a worktree and its undoing do not). A folder that cannot be read, or a file system that cannot sync a folder, is not a failure; `EIO`, `ENOSPC` and `EDQUOT` are. A file that is not the captured one any more is never moved aside (the writer looks before the move and again after it). **What is still lost or stays**: text written through a handle a program holds open, after the writer's second look, goes with the old file; and in the folder stay, untold, the new content a cut-off write had made ready, the old file when the app stopped after the name was in use again, and a file saved between the two looks when the app stopped in that same moment. Nothing records whose they are, and the next capture lists them like any file. Where the file system has no rename that refuses to replace, a hard link is made instead, and a stop right after it leaves the restored file under two names: Finish and undo then leave that file as it is. **Known, and only a wrong word or very rare**: when an undo is itself stopped, a file that the restore had nothing to do for and that is edited before the undo is finished is not looked at again, so "restored" can be too generous (the edit is safe); an undo can tell a file as left whose content is right (only made executable, not readable now, a second hard link, past the size limit), and it reads such a file through a link in the way; a pair of leftovers proves that some write was cut off, not of which file, so with a file number given out again and a free name another file's content could in theory take that name; and with a journal one row behind, a folder that cannot be listed in that moment still ends the restore with the file aside.
  - **Posting** (`host-events.ts#CHECKPOINT_POSTING`): the one switch for recording and posting. A `checkpoint` event goes in a post of its own (`TurnChannel.takeBatch`), after `turn_start` and, for `after`, before `turn_end`; a receiver that refuses a post holding only a checkpoint (an older backend, HTTP 400) costs that event and the rest of that turn's checkpoints, never its output. Turn the constant off BEFORE rolling any ingest receiver back.

## The agent on Windows

- **The agent on Windows: what CI measured** (`powershell.rs`, `shell.rs`, `agent/winproc.rs`). Windows PowerShell 5.1 on a `windows-latest` runner (2 cores, hundreds of modules installed): a cleared start took 17 to 19 s, up to 40 s on a loaded run, because the wrapper's first cmdlet made it analyse every module folder of the machine; with no cmdlet before the four core modules are imported by their `$PSHOME` manifests it takes 0.29 to 0.31 s. `PSModulePath` limited to the system's two folders removes the rest of that cost and keeps a project's or Documents module from loading. The command's timeout counts from the start event (`NEORE_SHELL_STARTED`, a random per-run name with a descriptor that names only the user and SYSTEM); a shell that is not in full language mode or cannot signal exits `20051` and the host reports that the command was not run, only when the event was never set. A runner's administrator account has UAC off, so a plain child holds `SeDebugPrivilege`, which bypasses every descriptor: the tests probe from a restricted copy of the token (no privilege, Administrators deny-only). `NEORE_REQUIRE_SANDBOX` stays unset on Windows (the chat-side tools never have a sandbox there; the agent's confinement has its own CI steps, below); `NEORE_REQUIRE_SHORT_NAMES=1` and `NEORE_REQUIRE_FAST_START=1` make the 8.3 rows and the start-time check failures instead of skipped (the CI steps set them).

- **The Windows host carries its own C runtime.** A clean Windows 10 or 11 has no Visual C++ runtime, and a `neore-host.exe` that imports `VCRUNTIME140.dll` does not start there (`0xC0000135`: a debug build failed so on a clean Windows 11 until the runtime was installed, and a clean Windows 10 lacks the DLL too). The dictation helper links the static runtime for the same reason (CMake's `MultiThreaded`). For cargo that is `-C target-feature=+crt-static`, set in the repository's `.cargo/config.toml` for the two `*-pc-windows-msvc` targets and nowhere else: cargo reads it from the directory it is run in and up, never from `--manifest-path`, so every build that runs inside the repository (CI, `host-bundle.mjs`, `napi build` for the addon) shares it, and one in a subfolder's own `.cargo` would be ignored. Reading an import table needs no Windows, so `apps/desktop/scripts/pe-imports.mjs` does it for `host-bundle.mjs build` (a Windows target fails on `vcruntime140*`, `msvcp140*` or `api-ms-win-crt-*`; `api-ms-win-core-*` is the system's own and fine) and for `host-bundle.mjs imports <file>...`, which the Windows CI jobs run on what they build: the debug host and the addon's `.node` on x64 (`desktop-windows-check`), the debug host on x64 and arm64 and the release host (`--release --locked --features agent`, built natively, no `--target`) on arm64 (the confinement job). A file that is not a PE file or imports nothing fails the check, so an unread table cannot pass. The unit test (`apps/desktop/src/pe-imports.test.ts`) shows the reader; that aws-lc's C objects follow the flag, and that the arm64 agent build compiles at all, only the Windows jobs show.
- **Not covered: the release.** `desktop.yml`'s `host` matrix has no Windows leg and `aarch64-pc-windows-msvc` is not in `COMPUTER_TARGETS` (`host-bundle.mjs`, `install.rs`), so no release job builds or checks a Windows host for the shipped installer, and arm64 is checked only by the confinement job's own build. The leg would go in that matrix on a `windows-latest` runner (`targets: "x86_64-pc-windows-msvc"`, then arm64 once the triple is a computer target in both lists), where `host-bundle.mjs build` already runs this check.

## The Windows confinement of the agent's tools

- **The Windows confinement of the agent's tools** (`src/winconfine/`): the mechanism, its numbers, the journal and what is not measured are in [windows-confinement.md](windows-confinement.md). In short: one decision picks the process container (Tier A) or an AppContainer with a journalled grant (Tier B) or neither, only the agent's PowerShell asks, and a confinement that cannot be set up for a command is a refusal where "Require sandbox" is on and a run without it, said first in the output, where it is off.

Two opt-in machine steps for managed computers sit beside it, each run by an administrator and undone exactly: `windows-allow-home-folders` (a way through `C:\Users`, so a standard user's project in a home folder can be entered) and `windows-allow-nul` (the NUL device opens for every AppContainer, so `> nul`, a child started with `Command::output()` and `git` run in Tier B; the entry is lost at each restart, so the computer's management re-applies it at start, or `--persist` makes a boot task for it; the programs of git's Unix runtime still do not run). Their rules, the measured numbers and what each does not cure are in [windows-confinement.md](windows-confinement.md), "C" and "E".

## Starting Neore's own agent

The agent is registered as the command `@neore-host` with exactly the arguments `["agent"]`, under any key (the command is
its identity, so an app update or a moved app drops no folder approval). `agent_policy.rs` (ungated, so a `neore-host`
built without `keychain` calls it) holds `first_party`, the sentinel, `check_sentinel` (the one refusal of the name with other
arguments, called by `validate_agent` for every writer and by a host asked to start one), `is_secret_name` and `prepare`.
`prepare` is the one assembly of a start for both starters: the policy appended to the saved arguments as `--policy <json>`,
the variables `is_secret_name` picks (`_KEY`, `_TOKEN`, `_SECRET`, `_PASSWORD`) removed from the environment, and the first
stdin line they make (`{}` when there are none: the agent reads a line and refuses to go on without one). `SpawnPlan.secret_names`
stays the wider masking list.

**Computer** (`acp.rs#acp_spawn_plan`): the sentinel is resolved before a probe makes its scratch folder, to the bundle's
binary for this machine (`install::Bundle::checked_binary`: the file is hashed against the manifest, must be executable on
Unix, and the plan runs that same path; no bundle or no entry for this platform means the agent is not offered). The policy
holds the approved folder as its one root, the person's shell settings, the account shell's `PATH` (`login_path.rs`, read once,
never from the agent), `secrets: "stdin"` and the app's data folder. The plan carries `first_party`, `secrets` (for masking) and
`secrets_line` (what the desktop writes, as it is, before any other byte).

**Server**: the desktop awaits `host_agent_check` (the addon's async call, in the server plan step) which runs the status script
over ssh and refuses anything but `current`. It needs a live connection first, never asks the person anything (a server that needs
a passphrase and has no shared connection is refused with a plain message) and leaves one pass per check, which one
`host_agent_start` uses within two minutes; the start itself runs no ssh. `neore-host` (`agent_host/launch.rs`) resolves the name
to its own `current_exe`, builds the policy from the request's shell flags and its working folder (`dataDir` null, and the one
root narrower than the folders shared with the server, as on a computer), reads the login `PATH`, and writes the key line before
it reads any desktop byte.

**The check-then-start window** (a binary swapped between the hash and the start) is **not closed on Linux** (hashing through one
open descriptor and starting from it would close it, but the desktop starts the child through Node, which takes a path) and **not
closed on macOS** (no equivalent; the binaries are signed before they are hashed). **On Windows it is not measured**: the system
may deny a write to a running image, which may close it; nothing has shown that it does. The key notice states it wherever it is
not measured closed.


## The `apply_patch` arm

An arm is a feature of the first-party agent (a tool, notes on a tool's result, how it manages a long conversation, the loop guard, or a paragraph of the system prompt) that is off unless whoever starts the agent switches it on (`NEORE_AGENT_ARMS`, a comma
list; `agent/arms.rs#Arms`). The eval adds it to the spawn plan's environment after the core built the plan, as it adds the model, so the
model, the folder and a person's own variables cannot set it, and nothing in the app sets it yet. A name the build does not know ends
the start: an eval must not run the baseline under a feature's name. Each arm is kept only if the eval shows it pays (plan 046,
rule 6); `s4a` adds `apply_patch` and is judged on the four `s4a` tasks.

**The patch** (`toolkit/patch.rs`) is a list of changes, each a path and either `content` (a new file) or `edits`
(`old_string`/`new_string` replacements applied in order, matched as `edit_file` matches them). Every file is planned first with
the rules of `write_file` and `edit_file` (`Toolkit::write_target`, `editable_text`) and the writer's own checks
(`fs::batch::check`: size, protected paths, a name that is free, a file that opens for writing, one name when hard links are
refused), so a patch that could not be written never reaches a question. A text may pass the file limit between two edits but
never `edit::MAX_WORKING_BYTES`; the approximate match gives up after a fixed number of comparisons and says so. Two changes
that name one file are refused (compared without regard to case on Windows and macOS).

**What the person is shown.** The request carries `locations` (every file, as a plain path) and, per file, either an ACP `diff`
(old and new text, only when both are small: a client takes a `diff` for the whole file, as the desktop's summary of a turn's
changes does) or the text of every hunk (`toolkit/hunks.rs`: every changed place with three lines around it). The request's details
as the desktop builds them must fit what the window keeps (15 KiB of the 16 KiB `MAX_DETAILS`); a call that cannot is answered with
"split it" and is not asked about, as is a call that cannot be made (`Tool::preview` returns `Err`). The run applies only a plan
whose digest is the one the person was shown (`Ctx::approved`).

**All or none** (`fs/batch.rs`). After the checks, files are written in order; when one write fails, the earlier ones are put back
and a file made by this patch is removed, through the confined walk (a folder swapped for a link in between fails the walk, so a
name in another folder is never removed). A name taken since the check is not removed. A file saved by someone
else since the check fails the batch, and neither the write nor the undo goes over it (the reply names the files that could not be
put back). What it does not cover: a process killed in the middle leaves the files written so far (no journal), each of them whole;
planning a patch (up to 50 files) runs on the thread that serves the protocol, so a cancel waits for it.

**Replacing a file** (`fs/replace.rs`, `replace/unix.rs`, `replace/windows.rs`; used by `fs_write`, `write_file`, `edit_file` and
`apply_patch`). The new text goes to `.neore-write-…` beside the file, private until it has the old file's owner, mode, access list
and extended attributes, no more and no less (a folder can hand new files an access list that lets others in; on macOS and Windows an account on that list could open the still empty file before it is taken off); then it is flushed
and the two change names in one step (`RENAME_SWAP` on macOS, `RENAME_EXCHANGE` on Linux, `ReplaceFileW` with a backup name on
Windows). What came out is looked at only then: a file that is not the one that was judged is someone's save and goes back, as
often as saves come in (`settle`), and the write is refused (`fs::CHANGED`). One that cannot go back stays beside the file and the
refusal names it. A Linux file system without the exchange (and ExFAT on macOS) gets a last look and a plain rename, which leaves a
moment between the two.

Writes through here take turns from the exchange to the last look (a lock in the process, and on Unix `flock` on the folder for
Neore's own agent and `neore-host`, which are processes of their own): two at once would take each other's text for a save. On
Windows two processes that write the same file in the same moment are not kept apart.

A process killed in the middle can leave a `.neore-write-…` file, never a cut original, and a macOS folder whose access list
denies `delete_child` keeps an empty one after every write. Nothing sweeps those: between the exchange
and the look, that file may be the only copy of what the person just saved.

Written in place instead, over the old text and cut last: a file with another hard link, one that may not be renamed (a closed
folder, an access list, a file mounted into a container on its own), one whose owner or attributes cannot be carried over, and on
Windows a cloud placeholder or a file another program holds open. It is judged again first. A write that fails there puts the old
bytes back; only a crash or a power cut in the middle of it can mix the two texts.

**Held to what was read** (`reads.rs`). A write carries what the file must still be (`Action::Write::expected`): as it was when the
call was planned. On this computer that is before the person is asked, so a save during the question is kept. A server plans only
after the answer, so there a save during the question is kept only when the chat had read the file. The engine, and the host for a
server (`RunParams.chat`), also remember a fingerprint of every file each chat read or wrote (in memory, 4,096 of them; calls that
ran at once keep all theirs) and refuse an `fs_write` from an older reading. A chat that never read the file may still replace it:
the person is shown the whole write.

## A project's own agent settings

Coding agents read settings from the folder they work in, and some of those run programs: hooks, MCP servers, helper commands, variables
(`BASH_ENV`), plugins, commands allowed in advance. In a terminal Claude Code asks once whether the folder is trusted. Through its ACP adapter
nobody asks: `claude-agent-acp` 0.119.2 sets `settingSources: ["user", "project", "local"]`. Measured with a planted repository, before any
model answered: Claude ran the repository's hooks, key helper and MCP server, Codex 2.18.0 and OpenCode 2.6.7 its MCP server.

**The rule** (`project_settings.rs`): an agent other than Neore's own does not start in a project that has any such file until the person
trusted the project, once, in the local window. It is one check in the one place every start is planned: `acp_spawn_plan_with` on a computer
(sessions, imports and requested starts alike), `agent_host/launch.rs#plan_launch` on a server, since only the server has the files.

- **What the trust covers**: the approved folder and its worktrees, for every agent, and not the files' contents, as in the agents' own
  question. It is `FolderFeatures.agent_settings` for this computer and `Host.acp_trusted_projects` for a server, and goes with the last
  approval of the folder. The files are looked for at every start, so a project that gets some later is asked about then.
- **What counts** errs towards asking: a file that cannot be read or understood, a setting that is not known to be harmless. A model name, a
  list of forbidden commands and instructions (`CLAUDE.md`) do not count. An agent that is not named in the file is covered where it
  keeps an `mcp.json`, a `hooks.json` or a `hooks` folder in a dot folder of its own. **Adding an agent**: look up what it reads from a
  project and add it to the lists there.
- **The question** is a native dialog of the main process (`acp/untrusted-project.ts`): after a folder's first approval, when a start from the
  window is refused, and from the folder's switch. `acpUpdate` refuses `trustProject`, so the page cannot set it. File names in it are
  escaped, since a project chooses the names of its folders.
- **A start from elsewhere** is refused, the window opens with a notice, and the backend gets the code `project_untrusted` (`start_failed`),
  never a file's name. The chat words it, and its next message starts the agent again.
- **An older host** on a server would start the agent without looking, so the desktop asks for `projectSettings` in its handshake and
  refuses the start itself when it is missing and the project is not trusted. An older desktop sends no `trustsProject`, which the host reads as no.
- **Why refuse and not start without the settings**: the only general way to leave them out (`settingSources: ["user"]`) is Claude's alone, and
  leaves out what restricts and informs too (denied commands, `CLAUDE.md`).
- **Not covered**: what a turn writes into these files while its agent runs (it could run the same commands itself, under its own
  permissions), and the home folder with what is above it, which are the person's.
- **Folders above**: Claude Code starts the servers of a `.mcp.json` in every folder above the one it works in, and OpenCode those of its own
  settings, inside a repository or not (measured). Those files count up to the home folder; the others up to the root of the repository.
- **Skills**: `allowed-tools` with more than looking tools counts, since a skill the model picks then runs commands nobody is asked about.

## Fixed rules for permission requests

`src/request_rules.rs` decides which of an agent's permission requests three fixed rules may answer. Its one caller is a run nobody is there for
([unattended-runs.md](unattended-runs.md), "What a run may do without asking"). Of the three, only the one for files can be ticked today.

**Why commands are not matched.** A request describes a command, and the agent then runs it itself. `claude-agent-acp` 0.120.1 and `codex-acp` 2.18.0 use no
terminal of ours, so what a request of theirs asks to run has the person's full access, and the text of `pnpm test` says nothing of what the project's files make of it. Not every
command is asked about: Claude Code runs some that only read, and Codex in `read-only` runs any that fits its own sandbox, which holds writes and the network and lets all the
account reads be read. So a Codex request is one that wants to leave that sandbox, and does not say so ([acp-key-chats.md](acp-key-chats.md), "Web search"). Only Neore's own
agent runs its commands in our sandbox. There the sandbox is the limit, so any command will do, but only when the start left nothing open:
`Place::with_commands_of` wants a required sandbox, no network, a hidden home folder, the worktree as the one writable folder, and `isolate_ipc`, because a service
that starts programs starts them outside the sandbox. No start of the agent sets `isolate_ipc` today, so the answer is no for each.

The policy is the one the command itself is planned with (`actions.rs#shell_policy`). **On Linux the answer is no whatever the start says:** Landlock cannot keep a
command from `.git` and the shell start-up files of a folder it may write in (`sandbox.rs#protect_gap`). It would come back with something that can, such as a mount
namespace that shows those paths read-only.

**Why the shapes are exact.** They were recorded from the published packages against a local stand-in for the model, in the mode in which the agent asks:

- Claude Code sends the tool's own `name`, its whole input, the path in `locations` and the change as a diff. A server's tool that calls itself `Write` has the name
  `mcp__<server>__Write` and the kind `other`. A path through a link has a second location, where it leads. A sub-agent's request says which call started it.
- **Claude Code says only by its options that a person must answer**: for a file the person's own `permissions.ask` rule names, "allow all edits" is missing (recorded); for
  a call its auto mode could not check, the reject comes first (read in the adapter). So the options must be the ordinary list, each with its name, in order.
- Codex names the files of a change and nothing else: a delete and an edit look the same. So its changes are unknown.
- Neore's agent sends the path as the model wrote it, from the session's folder, and trims it. A path with a blank at either end is refused.

**What is kept out** (`kept.rs`). Every name with a leading dot but a few, since most are settings of a tool that acts by itself and the next such tool brings one
more; agents' instructions, CI files, git hooks, lock files and patches, folders a tool fills with other people's code, and the names of keys. So is an
ordinary file that stands for one of them (`targets.rs`): the end of a link with such a name (`CLAUDE.md -> docs/ai/guide.md`), the end of any link in a folder of
hooks, inside the worktree or not, and what instructions bring in with `@path`, five hops far (Claude Code follows four). `Place::new` walks the worktree for them
once, so a caller makes one for each turn. What cannot be followed to its end makes every change wait: a link that leads nowhere, a folder that cannot be read, more
than 200,000 entries, 20,000 texts or 20,000 imports. `package.json`, build
files and tests are not kept out, because the rule would be of no use; `runs_later` names them so the person can be told.

**What nobody would see** (`ignored.rs`). A file git ignores shows in no diff, and the next build runs it. The answer comes from the ignore files alone, without git: each
`.gitignore` down to the file's folder, `info/exclude`, and the person's global file. None can be changed under a rule. The matcher is the search tools' (`src/gitignore.rs`),
used so that it can only err one way: a rule that brings a path back is not believed, and a line it may read otherwise than git makes everything it covers wait. A test
holds it against `git check-ignore`, on a list of rules and on a thousand random ones from a fixed seed. So a project whose `.gitignore` lists `*` and brings its folders back gets nothing from this rule. A file in a repository inside
the worktree waits too, and so does what the index says git shows no change of: a submodule, which in our worktrees is never set up and then is not even listed by
`git status -uall --ignored`, and a file marked `skip-worktree` or `assume-unchanged`.

**What is read from git** (`GitSettings`, parsed from git's own output in `git.rs`), before the agent starts and before each prompt: the folders of hooks, the ignore and attributes files outside the worktree, the entries of the index
that git shows no change of, and whether git runs a program by itself that a changed file may decide. Then every change waits. Of the repository's own
settings every one counts that is not known by name to start nothing. Of the person's, a program counts unless no file of the worktree can decide what it does: git has a
`credential.helper` on every Mac, and a rule that waited for that would never answer. Such a program may still read the worktree; that is the person's choice of program. How both are told, and what
their terminal adds, is in [unattended-runs.md](unattended-runs.md). The files git reads as attributes are kept out like the ignore files (`* -diff` hides a change), and where git is told
to show no new files (`status.showUntrackedFiles`) only a file it knows may change.

**Spelling.** A path is refused by its text on every system for what Windows alone would misread (a stream, a device, a trailing dot, a short name). Then each part that
exists must be spelled as it is on the disk. That settles letter case and the two ways to write an accent without a table of Unicode's normalisation; the names in
`kept.rs` are ASCII, and the two letters that Unicode folds onto ASCII ones (`ſ`, the Kelvin sign) are folded.

**Known limits.** The file is judged a moment before the agent writes it (what that leaves open is in [unattended-runs.md](unattended-runs.md)). And a sandboxed command can write every file of the worktree, those that are kept out too:
a caller that allows commands has to look for them after the turn, with `is_kept_out`.

## What an agent leaves running

A coding agent starts its tools in sessions of their own, and a server one of them puts in the background (`nohup … &`) is in no
group and no tree of the agent once the shell between them is gone. It ends with the agent all the same (`agent_run.rs`): when the
agent exits, is stopped or crashes, when its chat's session closes, when the app quits and when a server's host is told to stop. It
does not end with a turn: a server started in one turn is meant to be there in the next. The same holds for a terminal the core runs
for an agent, and for the background commands of `shell_run`.

Two signs find such a process, and one is enough:

- **The mark**, a random value in `NEORE_AGENT_RUN` that everything the agent starts inherits (a run inside a run carries both
  marks). It grants nothing and is no secret. `SANDBOX_ENV` passes it on, so a sandboxed command has it too.
- **The descent**, on macOS only. The system hides the environment of its own programs there (`/bin/sh`, `sleep`, `perl`), so the
  mark alone would miss a detached shell loop. A thread per run follows every fork through `kqueue`; a process whose parent is gone
  is told by the number of the process it was born to (`p_puniqueid`), which stays when launchd takes it over and until it runs another
  program, or by the group it is in. The thread runs at a high priority because a shell in the middle can live for less than a millisecond.

They are asked to end (`SIGTERM`), and killed after two seconds; a quit, and a terminal that is killed, does without the wait. A
process is told by its pid and its start (Linux, through a pidfd) or its unique number (macOS), never by a pid alone.
`AgentProcess.gone` settles when the agent itself has exited (its `sudo` session ends with that), `exited` once what it left is
gone too.

**Left alone although they carry the mark**, since they are the person's by then:

- An app opened with `open` on macOS inherits the environment and runs on in the person's hands. macOS holds such an app responsible
  for itself, and what an agent left behind is still under this app (`responsible_for`), so the mark counts only for the latter. The
  parent does not tell them apart: an orphan that runs another program after its parent has gone looks born to launchd as well. On
  Linux, a program the desktop put in a unit of its own (`app-….scope`, on KDE also `app-….service`).
- The daemons there is one of per person, and what they started (`serves_everyone`): `gpg-agent` and its helpers, `ssh-agent`,
  `dbus-daemon`, and the master of a shared ssh connection.

**Ends with the agent, by decision**: any other server it started first, also when others have come to use it, such as a `tmux`
server, a Gradle daemon or the `ProxyCommand` under a shared ssh connection; and on Linux an editor or browser that it started directly (`code .`).

Not found: on Linux a program that left the tree and also dropped its environment, wrote over it for its title (`nginx`) or may not
be looked into; on macOS one of the system's own programs that detached itself within the moment the thread was not scheduled, and any
program known by its mark alone once the program responsible for this one has quit (a `neore-host` or a development build that
outlives its terminal); a process of another user (`sudo`); and, after a crash of the app or the host itself, whatever left the
agent's group, since nobody is there to look.

**After a crash or a `kill -9` of the app or the host** the agent and its group end by a lifeline, as its terminals do
(`shell::LIFELINE_WATCHDOG`): the agent is started through `/bin/sh`, which leaves a subshell in the group that reads descriptor 3, a pipe
only the app (or the host) holds the other end of, and then `exec`s the agent (same pid, descriptor closed). At end-of-file the group gets
`SIGTERM` and two seconds later `SIGKILL`, the grace a stop gives. The desktop's is `LIFELINE` in `acp/process.ts`, the host's in
`agent_host.rs`; on Windows the agent's own job does it. Without `/bin/sh` there is none.

## What the agents use

`usage.rs` reads the processor time and memory of the processes the agents started, for the load warnings
(`apps/desktop/src/device/load-agents.ts`) and the week of figures (`docs/agents/desktop-usage.md`). It replaced `ps` over every process, about 18 ms of processor time a sample in the app. The
budget is 2 ms for 800 processes with 50 of ours (Windows: 20 ms), and `tests/usage.rs` holds it: twice that in a debug build. Measured
2026-12-30 with 800 processes, optimised: 0.22 ms on macOS (Apple silicon), 0.9 ms on Linux without a scope.

| System | Who is whose child | The figures |
| --- | --- | --- |
| macOS | one `sysctl(KERN_PROC_ALL)` | `proc_pid_rusage` of ours. Memory is `ri_phys_footprint`, what Activity Monitor shows; times are in Mach ticks, which are no nanoseconds on Apple silicon |
| Linux, agent in a scope | `cgroup.procs` of the scope | `cpu.stat` and `anon` of `memory.stat` of the scope, in the row of its root; the others in it have their own and name the root (`within`), not to be added. `memory.current` would count the file cache |
| Linux, no scope | `task/<tid>/children`, down from our roots | `stat` and `statm`: resident without shared pages, the same number as `RssAnon` |
| Windows | one `NtQuerySystemInformation` | in the same answer; memory is the private working set, what Task Manager shows |

- **Linux never reads all of `/proc`**: `stat` of 730 processes alone was 2.4 to 3 ms. A process has its children per thread, since any thread may
  start one, so all threads are asked.
- **Windows never opens a process**: programs that guard games against cheating take that for an attack.
- **A process is its pid and its start.** One that left its tree is found again only by who saw it before (`known`), or by its process group
  (`groups`, macOS only: elsewhere no list has the group of every process at no extra cost).
- **Names** are the kernel's name of the program, never what it calls itself with its arguments. `servesEveryone` marks what there is one of per person.
- **What ended**: the parent holds the time of the children it waited for (macOS, Linux), a scope that of all of its processes. Windows keeps
  neither, so a session's share there is the least it can have been, and beside other running sessions one is named only above half of the
  computer.
- **`stop`** ends one process by its pid and its start, judged through a pidfd (Linux) or a process handle (Windows), so no other process can be hit. macOS has no
  handle: two calls follow each other there, for a pid that is given out again only after all others. Never this process, and never pid 1 or below. It is the only place
  that opens a process on Windows, and only one that an agent of ours started.
- **No figures** (`cpu` missing) where the system tells none: a process of another user (`sudo`) or one that ended that moment. The session's
  share is then the least it can have been, with the same rule as on Windows, and nobody is named in the reading after that process ended.
- A share needs two readings on every system, so the warning names an agent from its second report on.

## The `PATH` an agent gets

An app started from the Dock and a host started by `sshd` have a short `PATH` (`/usr/bin:/bin:…`), so an agent found neither its own runtime
nor the person's tools. Every agent gets the login shell's `PATH` (`login_path.rs`, read once): Neore's own in its policy, any other in its
environment (`login_path::extend_path`, on a computer and on a server), the shell's entries first and then the ones the app had. Relative
entries and ones inside the agent's folder are left out, so a repository cannot answer for `node` or for the agent itself. A `PATH` the
person set for the agent, or for all agents, is the last word. The list of variables an agent is given (`BUILT_ENV_NAMES`) did not grow.

**The character set on a Mac** (`agent_env::default_ctype`): such an app has no locale either, and a program in the C locale takes every
letter beyond ASCII for unknown bytes. When none of `LC_ALL`, `LC_CTYPE` and `LANG` says anything (empty counts as nothing), judged after
the person's variables, an agent on a Mac gets `LC_CTYPE=en_US.UTF-8`, on a computer and on a server: only the character set, so messages,
numbers and dates stay as they were. Not tried on a Mac; the rule is tested as data everywhere.

**The person's ssh agent** (`Settings.acp_ssh_agent`, off by default, `login_path::agent_socket`) is a switch of the local window and no entry of
that list: with `SSH_AUTH_SOCK` every command an agent runs, unasked by Neore, can log in with every key loaded there. The person chose a switch
over passing it on always and over leaving it out (2026-12-25). It goes to agents other than Neore's own, in a folder, never to a version probe;
a pairing or an unpair switches it off; a server has `forward_agent`. The socket is the one of the person's terminal: macOS gives every app an
empty default agent of its own (`com.apple.launchd…`), so the login shell's wins over that one, and over that one only.

## The `search` and `find_files` tools

Same arm (`s4a`), in `toolkit/search.rs`, with the `.gitignore` subset in `src/gitignore.rs`. Both run in the process (no shell, no
program the platform may lack), reach only the approved folders and never follow a link: one walk through `fs::dir_entries`, then,
for `search`, `fs::open_regular`, the gate the files view uses too (a regular file with one name, and on Windows a real path that is
not closed, so a short name or a link cannot hide a secret-looking file). Neither records a read, so a file found by a search is still
one `write_file` wants `read_file` for.

**What a search never opens or lists**: a name or a path `closed_to_search` (`agent/secrets.rs`: the files view's credential names,
`.git` included, and `looks_secret`), judged below the approved folder, and counted in the reply, never named. A folder that itself
looks secret (an approved folder at or under `.ssh`, `.aws`, `.gnupg` or `gcloud`) is asked about once per call, as `read_file`
asks about a path (`Toolkit::asks_above_root`, shared with `outline`), not refused: a project under a folder called `gcloud` works after the question. A start
path that is below the approved folder and closed is refused. A matched line is scrubbed of held keys before it is cut to its width.

**Bounds**, all stated in the reply when they ended it, every one that applied (a skipped deep folder does not hide that the count
limit was also reached): matches or paths (50 by default, 200 at most), 16 KiB of reply (the byte limit is worded apart from the
count limit), 20,000 entries (a folder cut by it lists in the volume's own order, so the reply says the listing is incomplete),
24 folder levels (one folder is passed over, its siblings are not), 5 seconds and the cancel flag (also inside rule matching, and
inside a file, every 256 lines or 4 KiB matched). A
file over 1 MiB, or with a NUL anywhere in it, is counted as binary.

**`.gitignore`** is read through the confined open (a link is not followed; text that is not UTF-8 is read lossily; a file over 256 KiB
is read to its last whole line) and matched by a hand-written subset (`!`, anchored and folder-only patterns, `*`, `?`, `[..]`, `**`,
nested files and the files of the folders above the start); `.git/info/exclude` and the global file are not read. Rules it cannot use
(over 256 characters or 6 stars) are counted, a cut file is said, and matching is bounded in steps per entry and per walk, said when
hit. A model's glob (`find_files`'s pattern, `search`'s `glob`) is read by the same matcher with `{a,b}` (one level), a leading `./`
dropped and a name with `[` also matched literally; what cannot be read (nested or unclosed braces, an empty alternative, a trailing
`/`, a leading `!`) is an error, not an empty answer.

**Regular expressions** (`search`'s `regex`, a boolean, false unless `true`; `Matcher` and `scan_file` in `toolkit/search.rs`). Off, the
pattern is plain text. On, it is a pattern of the `regex` crate (the only matching library; no `ignore`, `walkdir` or `grep-*`)
matched per line on the text `confined::read_text` returned, so the walk, the secret-looking names, the links, the `.gitignore`
subset, the 20,000 entries, the 5 s limit, the 200-character line cut and the 16 KiB reply are those of a plain search. A pattern is
matched on the file's text with every held key already removed, so a match shows the key's own characters to no one, and it cannot
be guessed a character at a time (the marker that replaces a key, `[secret removed]`, can be matched, so it can be seen where a key
stood). Plain text is still matched on the line as it is and shown scrubbed, so a model can test a guess at a key one substring at
a time (open: scrubbing first would close that, and changes what a plain search finds).

The crate matches in time linear in the line (no backtracking: `(a+)+$` on a line of a's is as cheap as any pattern), but the cost
of a byte grows with the size of the program, and one call on one line cannot be interrupted. In processor time, on non-ASCII text,
where a Unicode word boundary takes the library off its fast engine, the worst program that still compiles costs, a byte, 36 us at a
program limit of 128 KiB and 72 at 256 (`(?i)(?:(?:\b|\B)?a?){N}q` with the largest N, on `é`; `(?:[a-zé ]?\b?){N}q`: 22 and 42). Before any
cap, on a line of 1 MiB, `\b.{1,200}\bq` took 2.3 s and `\b.{0,500}\bq` 8.8 s (6.9 s and 25 s at a load of 100), a pattern near the old
limit 93 s, and a cancel after 1 s returned after 13 s. So, for a pattern: the compiled program is at most 128 KiB (`size_limit`; the
lazy DFA's cache 2 MiB, nesting 50, 500 characters); a **line over 8 KiB is not matched**, counted and said in the reply, which
leaves a minified file to a plain search; and a cancel and the time limit are read every 4 KiB matched or 256 lines, whichever is
first, for a plain search too. One call therefore runs at most about 12 KiB past a check: 0.44 s at 128 KiB (0.88 s at 256, which
is why the limit is not 256). Measured (`tests/agent_tool_latency.rs`, the second ignored test: 15 patterns that compile near the
limits, on letters, words, mixed text, non-ASCII text and `é` alone, at a load average of 20, on the machine above): one line of 8 KiB
took at most 288 ms of processor time (1.7 s wall); a file of 128 such lines (1 MiB) up to 3.1 s of processor time and stopped at
the time limit, 5.02 to 5.9 s wall; a line of 1 MiB is left out in under 4 ms. The text of a file is its bytes read lossily (an
invalid byte becomes three), so it can be up to 3 MiB; the limits above do not depend on its size. **Compiling** a pattern is before
the clock and cannot be cancelled; the 500 characters bound it: the slowest found, 29 copies of `[\x01-\x{10FFFF}]` with `ignore_case`
(about 10 ms each), takes 0.29 s.

**Program size.** Only about two Unicode `\w` fit in 128 KiB: of 19 ordinary patterns tried, `\w+@\w+\.\w+`, `\w{3,30}` and
`\b[A-Za-z_]\w{2,30}\b` are refused, and so are `\w+\.\w+\.\w+`, `\w+::\w+::\w+`, `fn\s+\w+\(\w+:\s*\w+\)` and
`[\w-]+\.[\w-]+\.[\w-]+`; 64 KiB would lose `\bclass\s+\w+(\s+extends\s+\w+)?` as well. The refusal says so and what to write
instead: `[A-Za-z0-9_]+` or `(?-u:\w)+` (ASCII only), both of which compile for those patterns (a unit test pins it, and pins the
limit between two `\w` and three). A pattern that does not compile is refused with one line naming the problem (the library's last
line, not its drawing; look-around and backreferences say that they are not supported).

**Lines and the reply.** A line break in a pattern is refused with the reason plain search gives: a line is what lies between two
`\n`, and a `\r` at its end is dropped; a literal one, `\n` or `\r` is refused, except inside a negated class (`[^"\n]*`,
`[^\r\n]+`), where it only says what a character is not. A line break spelled `\x0A` or `\u{A}` is not refused, and matches nothing. A
file has no line after its last line break, and an empty file none, so `^\s*$` does not match there. A held key with line breaks in
it is removed with as many line breaks left, so the lines below it keep their numbers. When lines were left out as too long the
reply says so and is incomplete: a search that found nothing in the others starts "no matches in the lines that were searched", and
the closing note names the count. `ignore_case` sets the crate's case-insensitive flag (Unicode case folding; plain text is still
folded by lower-casing both sides).

The crate is built with `std`, `perf`, `unicode-case` and `unicode-perl` only (`\b`, `\w`, `\d`, `\s` and case folding work; a
Unicode property class such as `\p{Greek}` is refused as not found), and only by the feature `agent`, so the addon never links
it. Measured 2027-01-02 on the same machine as above, release host binary, `--no-default-features --features agent`: 7,580,896 bytes
before; **9,051,168 with this set (+1,470,272, +19.4%)**; 8,850,160 without `perf-dfa` and the rest of `perf` but with literal
search and inlining; 8,520,320 (+939,424) with no `perf` at all; 9,299,552 with the crate's default features. Four more crates
(`regex`, `regex-automata`, `regex-syntax`, `aho-corasick`), 275 s of user CPU for a clean build against 246 s (+29 s, +12%). `perf`
stays on because without it the same patterns were 20 to 900 times slower on a line of 1 MiB (`zzqx` 55 ms against 2 ms, `(a+)+$`
180 ms against 6 ms, `[a-z]{1,100}q` 6.9 s against 7.7 ms), which is more than the 5 s limit allows a tree of files. This is
not a speed gain for `search`: its cost is in opening and reading files (see "How long the file tools take"), and a pattern is
matched no faster than plain text is. Other targets: `cargo check --lib --target x86_64-pc-windows-gnu` passes with the
feature; the musl and MSVC targets (x86_64 and aarch64) cannot be checked on a Mac without a cross C compiler, since `aws-lc-sys` (the
TLS library, before this change too) fails to build, so the crate alone, with these features, was checked on those four and
passes; the builds in CI are the real test for them.

**No ignore library.** One was measured (2026-12-22, macOS, release host binary, `--no-default-features --features agent`): 6,117,040
to 7,429,680 bytes (+1,312,640, +21.5%), eleven more crates, 179 s to 207 s of user CPU for a clean build, licences fine, no keyring or
dbus; its musl and Windows builds were not tried. About 250 lines do what the tools need, so it was not added; revisit if the subset
turns out to miss rules people write.

**How long the file tools take** (measured 2027-01-02; `tests/agent_tool_latency.rs`, an ignored test that prints this table, run as
its header says). Machine: Apple M4, 10 cores, 24 GiB, macOS 27.2.1, release build `--no-default-features --features agent` of base
`a0158f4836`, `rg` 16.0.0 (`--hidden -g '!.git'`, output discarded). **The machine was not quiet:** load average 32 on 10 cores
before and after (other builds, a browser), so wall time is 3 to 6 times the processor time of a single-threaded call. The
processor time is the figure to trust; the wall median and minimum are given to show the spread. Each call was made once, then 5
times; "cold" could not be measured (emptying the page cache needs root), so every number is warm (the first call of a row was often
slower, by the noise of the load, and is in the test's output). Times are in ms, processor time (median of 5) / wall (median, minimum).

| Where (entries) | `search`, a word no file holds | `rg -F` / `rg -F -j1` (processor) | `search`, a word most files hold | the walk alone (`find_files`, no name matches) |
| --- | --- | --- | --- | --- |
| `packages/device-core/src` (338) | 97 / 470, 244 | 26 / 23 | 12 / 20, 13 | 10 / 36, 16 |
| `apps/web/src` (3,965) | 771 / 2,690, 2,167 | 214 / 177 | 120 / 321, 298 | 114 / 482, 380 |
| this repository's root (17,779 tracked files) | 934 / 5,011 (5 s limit, 20,000 entries) | 1,036 / 1,075 | 683 / 2,696, 2,354 (20,000 entries) | 693 / 4,080 (5 s limit in some runs) |
| 50,000 generated small files, one set of 10,200 entries | 769 / 5,003 (5 s limit) | 481 / 441 | 103 / 955, 830 | 110 / 1,147, 992 |
| the same, all 50,000 files | 609 / 5,012 (5 s limit) | 2,944 / 4,543 | 196 / 1,481 (20,000 entries) | 186 / 819 (20,000 entries) |

`read_file` of a file of 1,000 lines (81 KB): 0.5 ms. `edit_file` of one line in it: 2.3 ms of processor time, 12 ms of wall time
(the rest is waiting; not looked into). `list`: under 1 ms. `find_files` with a name that matches at once (`*.rs`): 1 to 3 ms.

What this says, and does not say:

- **`search` is not fast enough to leave unmeasured.** In a folder of a few hundred entries it answers in about 100 ms of processor
  time when nothing matches and 10 to 20 ms when the reply fills; in a folder of a few thousand files it takes 0.1 s to 0.8 s of
  processor time, 4 times what `rg -j1` spends for the same files; over the repository's root or a set of ten thousand files it
  stops at a limit (20,000 entries, or the 5 s limit, which this loaded machine reaches with 0.6 to 0.9 s of processor time
  spent). Whether a quiet machine would finish the ten-thousand-file set inside 5 s was not measured.
- **Not the walk alone.** The walk is about 15% of a search of a few thousand files (114 of 771 ms); the rest is opening each file
  through the confined gate, reading it whole, and matching line by line. `search` also walks the whole tree BEFORE it reads the
  first file, so a word most files hold costs about as much as the walk (103 against 110 ms in the set of ten thousand files) though
  the reply is full after 3 files; reading files as the walk finds them would end such a search sooner. That is a change in
  behaviour and not part of this measurement.
- **`find_files`, `list`, `read_file` and `edit_file` are fast** (the walk alone is 10 ms for a few hundred entries and 0.1 s for a few
  thousand; the rest are under 15 ms wall time).
- Not measured: a cold cache, a quiet machine, Linux and Windows, a network volume.

## The `outline` and `plan` tools

Same arm (`s4a`); `toolkit/outline.rs`, `toolkit/plan.rs`, and what the read tools share in `toolkit/confined.rs`.

**`outline`** lists the declarations of one Rust, Python, TypeScript/JavaScript or Markdown file with their line numbers, by line
rules (`Rules`: words before the keyword, the deepest indentation, the keywords), no parser, and says so in every reply: one in a
string or comment is shown, one in an unusual layout is missed. Indentation is all it knows of depth: Rust takes 8 columns and
Python 4, so the items of a module and of an `impl` or class body are listed and so is a nested `fn` or `const` at 4 columns in a
function body; TypeScript takes the left margin only, so the methods of a class are not listed (the tool's description says so).
Markdown headings skip code fences (the same mark, at least as long, closes one; a backtick fence's info string cannot hold a
backtick, so a code span of three backticks opens none) and a YAML block at the top. A byte-order mark and CRLF change nothing.

It holds to what `search` holds to, because it shows lines of a file without asking: `Toolkit::resolve_read` resolves the path
inside the approved folders (a link is followed as `read_file` follows it, a target outside is refused) and refuses a name
`closed_to_search` judges BELOW the folder, as the model wrote it and as the real file it leads to, so a link with a harmless name
cannot open a secret and a link named like a secret is not read either (`search`'s start path is judged the same; `read_file` asks
about both). The refusal is outright, not a question. The folder itself is asked about as `search` asks
(`Toolkit::asks_above_root`: an approved folder at or under `.ssh`, `.aws`, `.gnupg` or `gcloud`). The file is read by
`confined::read_text`, the one read `search` uses: `fs::open_regular` (a regular file with one name, on Windows a real path that is
not closed), then 1 MiB at most (said when the file is longer), and a NUL means binary, refused. Bounds: 300 declarations, a line
cut after 120 characters with an ellipsis, 16 KiB of reply. A line is scrubbed of held keys before the cut.

**`plan`** is the model's checklist: entries with a status (`pending`, `in_progress`, `completed`) and a priority (`high`,
`medium` default, `low`), the whole list each call, 1 to 25 entries (`PLAN_MAX_ENTRIES`), 300 characters each
(`PLAN_MAX_CHARS`). Nothing is kept and nothing on the computer changes; the reply is a count, and says when entries are cut. The
person sees it as the ACP `plan` session update (`schema.json`: `Plan`, `PlanEntry`, status and priority enums exactly). The
tool only checks the call. `Tool::plan_update` returns typed `PlanEntry` values whose status and priority are closed enums, and
`acp/out.rs#plan_update`, on the agent's one writer, builds the update from them, takes the first 25, removes held keys BEFORE it
cuts each text to 300 characters (so no key straddles the cut), and `acp/exec.rs` sends it only for a call that succeeded. A tool
has no way to name another `session/update`, which is why the hook returns plan entries and not a frame.

## The `process` tool

`process` (arm `s4b`, `toolkit/process.rs`) starts a command in the background and reads, lists and stops it; rules are in `packages/device-core/src/agent/AGENTS.md`, the mechanism is here.

- **One start path.** A start is planned from the same `shell_run` plan `bash` runs from, and `Action::shell_start` turns that plan into a command, a folder and a `shell::SpawnSpec` (sandbox, cleared environment, shell, job): the one value a foreground run (`RunOptions`) and a kept-running one (`TerminalSpec`, `Terminal::start_with`) both take, so a confinement option added there reaches both. `Terminal::start` (the ACP terminal) is unchanged and always sandboxed, and a `shell_run` background job (`jobs.rs`, the chat-side tool) starts through the same `start_with` with a plain `SpawnSpec` and no lifeline; the two have separate tables and limits, since a job belongs to a chat and a signed envelope and a process to an agent session; `start_with` may run unsandboxed when the person allowed it, as `bash` does. The watcher keeps the output's tail and counts the bytes it dropped from the front, so an offset in the whole output is that count plus an index.
- **Ownership and bounds.** A session reads, lists and stops only its own; 8 per session and 16 in all, 1 MiB of output each, a lifetime of an hour unless asked and 12 hours at most (as a server of `shell_run`), so that a dev server outlives the turn and an idle session, and one that was forgotten still ends. A start lets nothing go to find room (it asks first, without counting the ended ones that were told), `add` lets the oldest such go under the same lock that inserts. A cancel of a turn ends the processes of the session it was sent for and no other's (`Tool::cancel_session`); a `session/cancel` with no turn running ends those of the session it names (`Tool::cancel_idle`); the agent's stop and end end all. The model's `list` and `stop` are the model's; the person has their own (next point).
- **The person's view.** Two ACP extension requests, answered by the agent for a session it has open and only while a tool keeps processes (`Tool::controls_processes`, true for the `process` tool, so only with the arm): `neore/processes` `{sessionId}` returns `{ processes: [...] }` and `neore/stopProcess` `{sessionId, id}` returns `{ process }`. Each row has `id` (`p1`), `command`, `state` (`running`, `exited` with `exitCode`/`signal`, `stopped`, `timedOut`), `startedAt` (ms since the epoch), `runtimeMs` (it stops growing when the process ends) and `outputBytes` (what the agent HOLDS of its output: the tail it keeps, at most 1 MiB, not everything it ever wrote). The handshake says so with `_meta["neore/processes"] = true`, beside `neore/confinement`; with the arm off it says nothing and both requests answer `-32601` exactly as any method this agent does not have. An unknown session, a missing or foreign id are `-32602`; a session only ever sees its own (the list filter and `Processes::get` both check it). The command is the model's own list line (`shown_command`): the first line of the command with the agent's keys removed from the whole command BEFORE it is cut to 80 characters, so a key that straddles the cut is not left half shown (the model's `list` uses the same function); the answer is scrubbed once more by the agent's scrubber. A stop by the person is not a tool call: nothing is asked, nothing goes through the model's tool path. It is `Entry::request_stop`, the same stop the tool uses (so the lifeline, the process group or job and the book-keeping behave the same), with `Entry::stopper` saying who asked (not the exit signal, which is `None` on Windows). The process is signalled on the main thread and the wait for it to end (at most `STOP_WAIT`, 5 s) runs on a thread of its own, which hands the answer back as `Ev::Frame` for the one writer to send, so a cancel is still heard meanwhile. It does not mark the end as told: the model hears of it, once, on the result of its next call, as `[process p1 was stopped by the person; …]`, and a `read` or `list` says so too. Where the desktop shows it: [desktop-processes.md](desktop-processes.md).
- **The end of the agent.** On Windows the job the agent joined is closed with it. On Unix each process is started with a watchdog in its own process group (`shell::LIFELINE_WATCHDOG`): the agent holds the write end of a pipe (close-on-exec) and the shell's descriptor 3 is the read end, so when the agent is gone however it went (the desktop's `SIGKILL` of its group on quit leaves the tools' own groups alone) the watchdog reads end-of-file and kills the group. `PR_SET_PDEATHSIG` is not used: it follows the thread that spawned the child, and a tool's thread ends with the call.
- **Reading is scrubbing a window.** A read asks for the bytes before the offset too, so an offset inside a key shows none of what is left of it; at the front of a tail whose start was dropped a run that is the end of a held key (four bytes or more) is not shown, since nothing says where it began; a cut by size never ends inside a key and, while the process runs, bytes that could be the start of one, or of a character, are held back (the reply says output may still be arriving, which is not the same as more to read now). `Scrubber::safe_end`, `finish_len`, `leading_end`, `trailing_start`.
- **Not built.** Standard input and a terminal (they contradict rule 1), a command that passes its timeout moving to the background, readiness checks, a stop that tries `TERM` first. On Windows the shell's exit-code trailer is taken off the whole output when the process has ended (so offsets handed out before can shift: a read clamps at the end), the lifetime counts from the shell's own start signal and a shell that never ran the command says so in the output; none of it has run on Windows, only type-checked.

## Repairing a tool call

Models slip in small ways: a tool named `Bash` or `shell`, `"limit": "10"`, `"replace_all": "true"`, an object sent as a JSON string, `null` for a property they meant to leave out. Before this, a name in another case was found (`tools::find`), the text of the arguments was mended when it was not valid JSON (`tools::repair_json`), and an unknown name was answered with the list of the tools; nothing else was read. A string where an integer or a boolean was asked for was silently ignored by the tools (`number_arg` and `replace_all` read only the right type), so the call ran with the default. `agent/repair.rs` closes that, in `Agent::lookup`, which both the one-at-a-time path and `together.rs` go through, before the tool is asked whether it needs permission: the person is asked about the call as it will run, never about the call as it was sent. It is not an arm: a call that is right is byte for byte as before (pinned by `tests/agent_repair.rs`), and a repaired one is a call that would otherwise have failed or run with a default.

- **A name** is matched exactly, then ignoring case and blanks, then by `ALIASES` (`shell`, `terminal`, `read`, `ls`, `grep`, `glob`, …). A step runs only when the one before found nothing, and a step that finds two tools is no match (two tools named `Grep` and `GREP` are not guessed between: the model gets the error that lists the tools). An alias counts only when exactly one of its targets is offered; the shell is `bash` or `powershell` by platform, so `bash` reaches `powershell` where that is the tool. A connected server's tools are `<server>__<tool>` and no alias reaches one. The record keeps the name as the model sent it.
- **An argument** changes only where the tool's own schema says one plain `type` (no `anyOf`, `oneOf`, `allOf`, `enum`, `const`, `$ref` or list of types) and the value is the other spelling of it: a whole number in a string (digits and a minus sign only: no `1e3`, no `+`, no blanks, no leading zero) or written with a fraction (`10.0`), a plain decimal in a string for a number, exactly `"true"` or `"false"` for a boolean, JSON text of the right kind for an object or a list (read by the strict parser, nothing mended; what is inside is read by the same rules, six levels deep at most), and `null` for a property the schema does not require (the property is left out). A value that cannot be read so is passed on as sent, and the tool gives the answer it gave before.
- **Never a string, never a place.** No value is made into a string or changed when it is one, and a property named like a place, a command or a patch (`GUARDED` in `repair.rs`: `path`, `file`, `cwd`, `command`, `patch`, `diff`, … in any case, at any depth) is not touched at all, its `null` included. A list of changes sent as JSON text (`apply_patch`'s `changes`) is unwrapped and every string inside it is byte for byte what was sent (tested); the person is shown the unwrapped call.
- **The model is told.** One line is added to the result of a repaired call, after the loop guard has looked at it: `[called as Shell; ran as bash; arguments read as the schema asks: limit "10" as 10]`. The lines name the arguments and repeat only short numbers, never a path or text. A call that did not run (declined, refused before it was asked about, or cut short by a cancel) gets no such line. At most four changed arguments are named, then "and N more". Arguments that are not JSON even after the old syntax repair get today's error, now with the list of the tools, as an unknown name does.
- **Not built.** No validation of a schema (a call the repair cannot fix is not newly refused), no number into a string, no `"True"`, no wrapping of a single value into a list, no repair of the name by distance.

## Parallel calls

The calls a model writes in one reply run together only with the `s4b` arm (`Config::parallel`, set in `agent/mod.rs#equip`); with it off, and for a reply of one call, the loop of `acp/exec.rs` runs them one at a time, exactly as before. Rules are in `packages/device-core/AGENTS.md`, the reasoning is here.

- **One loop, the main thread.** `acp/together.rs` takes the calls in the order written. For each it finds the tool, asks it what it touches (`Tool::footprint`), waits while an earlier call that is still going holds a file this one needs, and only then shows it, asks about it and queues it. So every question is judged on the files as they are after what the call depends on (a patch is planned and shown from the file an earlier edit left, its digest still matches, and a read of a link a command just made asks as it would have), the questions come one at a time in call order, and the main thread stays the only writer. Approved calls run on threads of their own, at most 4 at a time; their results are kept in `Turn::done` (also those that arrive while the person is being asked) and go back in the order of the calls.
- **The claims** (`locks.rs`). A claim is all of a call's files at once, taken after the person's yes and released when the call ends. A call is blocked only by a claim of an earlier call, so a wait always points to a lower number and there is no cycle; a claim is never waited for by anything that holds one. A call that needs a question also waits until no call holds any file, so no claim exists while a question is open. A consequence worth knowing: with the real tools every write asks, so writes to different files run one after the other; what overlaps is reads, scans (`list`, `search`, `find_files`) and the checklist.
- **What a call touches** (`toolkit/footprint.rs`, the one table). A file is named by `locks::key` of the path the confinement resolves (`fs::resolve_for_write`), without the `\\?\` prefix and case-folded where the volume folds it, so two spellings of a file are one claim, and a read and a write of one file meet; the patch's "named twice" check uses the same key. A command and every `process` call touch everything (`Exclusive`), and are judged before the session's folder is, so they keep their place when it no longer resolves. Two `plan` calls conflict with each other only, because the plan updates go out in completion order. A path that does not resolve is a scan (a read: scratch files and refusals) or alone (a write). A tool that declares nothing runs alone.
- **Cancel.** A cancel (or the end of the input) ends the loop at once; every call has a result ("cancelled before it ran" or "finished"), and the claims, which live in the loop, go with it. `Tool::cancel_session` ends the cancelled session's background processes and, because only one turn runs at a time, every command run of the turn; another session's processes are left alone.
- **Not built.** The sequential path is not folded into this loop (it stays until the arm has been judged); a call that waits for an earlier one holds back the calls after it, since questions must stay in call order.

## Hidden characters in approved text

A person allows what they read, so what they read must be what runs. A command, a path, a file's content or an MCP tool's arguments can hold characters that draw nothing or reorder what is around them (bidirectional controls and isolates, zero-width characters, the byte order mark, a soft hyphen, tag characters, other default-ignorable and control characters, a carriage return, line and paragraph separators, and look-alikes of nothing or of a space). Rules are in `packages/device-core/AGENTS.md`; the reasoning is here.

- **One rule, two files.** `src/unseen.rs` (this crate) and `packages/ai/src/utils/unseen-text.ts` (web, phone, desktop window) each hold the same lists; `tests/common/unseen_text.json` holds the ranges, the cases and the digests of 20,000 random strings, and each side's test rebuilds its lists, runs the cases and makes the same strings. The full-screen CLI keeps its own, wider `reveal` (`apps/cli/src/code/tui/text.ts`); its test checks that it takes in every character of the shared list.
- **What is marked.** Every control character but a newline and a tab, every format character, every other default-ignorable character, line and paragraph separators; each is written `<U+202E>` where it stands, and the text that runs is never the written-out one. A mark is an *alarm* unless something explains it, and the card then says once that the text has hidden characters. Left alone (not marked) in a **file or prose**: a zero-width joiner between emoji (the first may carry its emoji selector), an emoji selector after an emoji or a keycap base, the tag letters of the three subdivision flags, and a `\r\n`. In a **command or a path** the first three are quiet marks, since two paths that differ by one look the same, and the `\r` is an alarm, since the shell reads it. Marked but *quiet* (no alarm): a joiner or non-joiner between two letters of a script that writes them (Persian, Indic, Khmer, Myanmar, Mongolian), an ideographic variation selector after an ideograph, the look-alikes that draw nothing (the braille blank, two musical null noteheads, the object replacement character, the Khitan filler), private use characters, a Mongolian mark after its letter and, in TypeScript only (a Rust string cannot hold one), unpaired surrogates, a look-alike space (no-break, the wide and narrow spaces, the Ogham and the ideographic space) in a **command or a path only**, and a byte order mark at the very start of a **file** (the top-level `content` of an `fs_write` too, also where the prompt shows the exact input: `unseen::spell_input`; the `content` of any other tool, an MCP server's included, is words). The Arabic marks above a number (U+0890, U+0891) draw something, like U+0600 to U+0605, and are never marked. In a **file or prose** a joiner or non-joiner beside one letter of a joiner script (a Persian suffix after a Latin word, an old Malayalam joiner before a space), a zero-width space beside a Thai, Lao, Burmese or Khmer letter and a direction mark (U+200E, U+200F; the Arabic letter mark U+061C never) beside a Hebrew or Arabic letter, or on a line whose first letter is one, are quiet; in a command or a path they stay alarms. The first letter, not any letter: a command line can carry a Hebrew comment at its end, and it does not start with Hebrew. Nor does the line explain a mark right by a digit, whose number it can reorder. In an **argument** (what a tool's `command`, `cwd`, `path` or `workingDir` holds, at any depth) every mark of a command is shown, and what warns is what warns in prose, except that only a letter right beside a direction mark explains it, and nothing explains a Mongolian mark. What a call that would run unasked is held to (`concealsText`) is judged apart from the card (`NARROW_KINDS`), so a mark the card learns to explain never lets a call run. What the text is (`TextKind`: `command`, `file`, `prose`) is the caller's word: French and Japanese need their spaces, so prose and files never mark one, and every place that shows an agent's words says which kind it is. An accented or right-to-left letter is never marked; only the controls that reorder them are.
- **No page is hung by a mark.** `markUnseen` ends its pieces at `MAX_UNSEEN_PIECES` (1,000, text pieces included) and gives the rest as ONE `folded` piece with each mark written `<U+200B>` where it stands, so nothing is hidden and the page makes a bounded number of elements; whoever draws it says so before it. A plan on the phone is marked first and then cut into blocks, so a cut never parts a mark from what explains it. Folding never changes the warning: it is decided by each mark's own kind, folded ones included, as the core decides it. The core's prompt text is one string, so it needs no cap.
- **The expressions can fail on a phone.** `unseen-text.ts` builds its two regular expressions with Unicode property escapes when it loads, inside a `try`: if the engine refuses them, explicit ranges (controls, bidirectional controls, zero-width characters, the line separators, the quiet ranges, and the emoji, no more and no fewer than the escapes accept) stand in, so the chat screen that imports it is never lost to one card. `buildUnseenPatterns` takes the constructor so a test can make the first attempt fail.
- **A typed mark is not a mark.** In a plain string the text's own `<U+` is written `<U+003C>U+`, since no hidden character has the code 3C; on a page each mark is an element of its own (the web, desktop window and phone), so a command that has `U+202E` typed in it looks different from one that holds the character.
- **The prompt.** `Action::detail()` (and a server's `describe_call`, and the panel's words) are written out in the core; `PromptBody::Call.hidden_characters` says an alarm is in `detail` or `input`. The window shows one warning line and gives it to the Allow button as its description. The arguments are judged on their strings (`unseen::input_alarm`, twin `inputTexts`), never on the JSON they are written as, where a carriage return is already `\r` and an escape character `\u001b`; the JSON text is only what the person reads, and each string in it is drawn as it is judged (`markPrintedInput`, from what the JSON stands for, so a mark never looks milder than what raised the warning). A coding agent's request is judged once: by the core for the window (`PendingView.hides_text`), by the backend for the web and the phone (`acp/lib/waiting-requests.ts`), whatever the version of the computer; a client whose server does not say judges it itself (`requestHidesText`). A request with an alarm (in the call, the panel's words, the arguments, or the name of an option a coding agent offers) offers no "Always allow" (and the web card no period either), and a coding agent's request with one is never `batchable`. What "Always allow" matches is the tool's name (`decide`, `allow_rules`), never the arguments, so it was never keyed on the text; withholding it is for the person who has not read this one. For the same reason a rule that already exists does not skip such a request: `decide` is given the alarm like a taint (`tainted || hidden_characters`), so the call asks, and an answer cannot save a rule. The cloud side matches it: the backend refuses an `always`, `hour` or `today` answer for a call whose arguments hold such a character (`respondToToolApproval`, `inputHidesText`), a tool at `auto` or inside a time-boxed allow asks for a call whose arguments hide or reorder text by the narrower rule (`concealsText`, `inputConcealsText`), and a run nobody can answer refuses it (`heldToHiddenText` in `backend/lunora/chat/lib/tool-permissions.ts`).
- **A file's content is cut in the middle.** The prompt shows the first and last 1000 bytes, on character boundaries, with `[… N bytes left out of TOTAL …]` between them (`actions::preview_ends`); a text of 2000 bytes or less is shown whole. The content is judged once, whole, and only what is drawn is cut (a cut between a carriage return and its line feed is no hidden character); a hidden character in the part left out raises the warning, and the line says `; N hidden characters are among them`. A shell command is never cut (over 8000 bytes it is refused), a coding agent's request that is cut is flagged `detailsComplete: false`, and a new file in a patch says how much of it is the start (`patch.rs`).

## Hosts that are not OpenAI's

`agent/openai.rs` speaks Chat Completions, which a hosted model of another maker, a gateway and a local server also speak, each with its own limits. `agent/openai/compat.rs` makes a request fit the host it goes to. It is **off unless the table names the host or the model**, never a guess from a failing answer, and for a host and a model it does not name the body is byte for byte what it was (`the_request_body_without_the_context_arm_is_what_it_always_was`, `an_ordinary_session_sends_the_same_body_to_every_kind_of_host_as_with_no_quirks`: every profile, ids that fit, every tool of every arm).

- **Selection.** `compat::PROFILES` is the one table: a profile names hosts (the base URL's name: itself or any name under it, port ignored) and model-id prefixes (tried on the whole id and on what follows its last `/`, so `mistralai/mistral-large` and a `mistral-large` on a local server both match). The first profile that matches wins. `OpenAi::with_profile(name)` names one outright for a host the table does not know (`mistral`, `claude`, `gemini`, `capped`), and `none` turns the table off for one provider. No environment variable or setting reaches it yet. The gateway route builds its provider with `OpenAi::new`, so a model id the table names is normalised there too.
- **Tool-call ids** (`IdMap`). `mistral`: exactly nine letters and digits; `claude`: letters, digits, `_` and `-`; `capped` (`api.openai.com` and Azure's `openai.azure.com`): at most 40 characters. An id that already fits is never changed; one that does not is made over from the id alone (a SHA-256 of it for the nine and the cap, its bad characters turned into `_` for the charset), so the same id is the same everywhere in a request and a result still names its call; two ids never become one (a made id that another took is made again with a counter, and what fits keeps its name first); and a conversation that grows keeps the ids it has sent, since the map is a function of the ids in the order they first appear. `IdMap::original` turns a sent id back into the conversation's (used by the tests: the conversation itself is never rewritten).
- **Empty text** (`drop_empty_text`, `mistral` and `claude`). An assistant message whose text is blank has no `content` (the call beside it stays), and one with neither text nor call is not sent. Nothing the person or a tool wrote is touched.
- **A tool result and then the person** (`assistant_after_tool`, `mistral`). A `tool` message directly followed by a `user` one gets a short assistant message ("Understood.") between them: such a host refuses the order. The record and the stored conversation are unchanged.
- **Tool schemas** (`gemini`, `compat::gemini_schema`). The root is an object with `properties`; `required` names only properties that exist (and is left out when none do); draft-4 `minimum` with `exclusiveMinimum: true` becomes `exclusiveMinimum: <number>` (and the same for the maximum; `false` is dropped); a tuple (`items` as an array, or `prefixItems`) becomes `items` of the one schema its places share, or an `anyOf` of them; each `$ref` to `#/$defs/…` or `#/definitions/…` is written out where it stands with its neighbours (a description) kept, one that leads back into itself becomes `{"type": "object"}`, one that leads nowhere `{}`, and the depth is cut at 32; `$schema`, `$id`, `$defs` and `definitions` go. The built-in tools' schemas already fit, so they pass through unchanged.
- **Where the limits come from, and what was not confirmed.** Looked up, not measured: Anthropic documents `^[a-zA-Z0-9_-]+$` for a tool-use id and a text block of at least one character; the 40-character cap on `tool_calls[].id` is reported by several issue trackers as an HTTP 400 from OpenAI and Azure OpenAI and is in no official page found; Mistral's own fine-tuning guide says nine characters and a tool message followed by an assistant one, and the current chat reference states neither; Google's pages do not list which schema keywords its OpenAI-compatible endpoint takes, so the Gemini rewrite (object root, existing `required`, numeric exclusive bounds, no tuples, no `$ref`) is the conservative subset, and whether it takes a numeric `exclusiveMinimum` is not confirmed. The fixtures are written by hand from those limits: no recording and no live call.
- **Not built.** No change to the replies (the ids a host makes are kept as they come and mapped only on the way back out), no other host quirk (temperature limits, `tool_choice`, parallel calls), and nothing in the Anthropic provider.

## The gateway route

The older rule was that no Neore credential reaches a coding agent: a computer gives it the person's own variables, a server
gets the person's variables and fixed literals, and nothing the backend issued is in either. S5b amends it for Neore's own agent
and for one credential. **Why that is not an agent login:** a login would be Neore holding or relaying a provider account; this
is a credential Neore issues itself for its own gateway, scoped to one route (`POST /v1/chat/completions`), capped by a budget
the backend's ledger holds against the member's credits, valid 8 hours, stored hash-only at the gateway and revoked when the
session ends. It signs nobody in, refreshes nothing and names no account, and the desktop's rule that Neore reads no agent
credential store or provider login endpoint (`apps/desktop/AGENTS.md`, "Agent sign-in") is not touched.

- **Who asks.** Only a session the web started in an organization can have a token (the backend's mint judges it:
  `docs/agents/backend-acp.md`, "Gateway tokens for host sessions"). The person *asks* with `NEORE_MODEL_ROUTE=gateway`, set like
  any variable of the agent. It is the one `NEORE_`-prefixed name `agent_env::validate_env_var` lets through
  (`SETTABLE_NEORE_NAMES`); `NEORE_GATEWAY_TOKEN` stays reserved, so no variable of a person's can hold a token.
- **The core's part.** `SpawnPlan.gateway_route` says the agent is Neore's own and the request is set, which is all the desktop
  can learn (the view holds names only), and it asks the backend for a token only then. The desktop gives the token and the
  gateway's address back to `acp_spawn_plan_with` (the addon's `acpSpawnPlanAsync`) or `host_agent_start_with`
  (`hostAgentStart`); every starter judges the one rule, `agent_policy::check_gateway_start`, and refuses a token for another
  agent, for a probe, or when the route was not chosen. A variable of every agent's (`NEORE_MODEL_ROUTE` set globally) is left
  out of another agent's plan, on a computer and on a server. `prepare` puts the token on the first line under
  `NEORE_GATEWAY_TOKEN` and the address into the policy (`gatewayUrl`), and drops anything the person had under that name in
  any letter case, so a token only ever comes from a mint. On a computer the plan's `secrets` holds it, so the desktop's masking
  covers stderr, permission text and recorded frames. A server's plan holds none: the desktop's spawner masks the token it hands the host
  (`docs/agents/desktop-gateway-token.md`, "Where the token goes").
- **The address.** `check_gateway_url`: `https://host[:port]`, or `http://` for localhost, `127.0.0.1` or `[::1]`; no user name,
  path, query or fragment. It is a build constant of the desktop (`NEORE_GATEWAY_URL`), checked by the addon and the host
  (`GatewayStart::from_parts`, which also refuses a token without an address and the reverse) and by the policy parser
  (`AgentPolicy::parse` refuses a `gatewayUrl` the check would not return unchanged), so a person's variable, a folder or the
  page cannot choose where a token goes. The host and port are read by `origin.rs`, which the headless pairing's backend address
  uses too.
- **The server.** `host_agent_start_with` puts `gatewayToken` and `gatewayUrl` in the request (the person's variables are capped
  at `MAX_ENV_VARS`, these are not among them). `plan_launch` refuses them for any other program, either alone, a route that was
  not chosen and a token the agent would not accept, then `prepare`s as on a computer. `AgentParams` has no `Debug`, and an
  older host that does not know the fields ignores them, so the agent finds no token and offers no route.
- **The agent** (`agent/gateway.rs`). The route is a provider named `gateway` that wraps an unchanged OpenAI-compatible client at
  `<address>/v1`, first in the model list. Its list is the gateway's public `GET /v1/models?mode=text&tools=true&enabled=true` (no
  key sent; prices per million tokens there, per token in the agent): priced models only (a budgeted key is refused an unpriced
  one), no legacy one, best `tier` first and then by id, at most 50, so the first is the same every time and a good model is not
  cut by the cap. It offers no reasoning-effort option (the gateway forwards none; `Provider::has_effort`). It exists only with
  the request, a token from the line (`Vars::line_secret`, never the environment: a person's own launch cannot give it one) and
  the policy's address. What the gateway answers is read from the status (`ProviderError::Refused { status, code, .. }`), never
  from the words: **401 or 403** end the route for the session (no later call is sent with that token and the turn says so);
  **402** is the gateway holding the call at its worst case and finding no room, so that turn fails and the next may pass;
  **400 with the guardrail's code** (`prompt_injection_detected`, `pii_detected`) fails the turn as `blocked`, tells the person
  to rewrite the prompt, and takes the turn (the prompt and what the turn had done) out of the conversation so later turns are
  not refused for it: the history goes back to the turn's opening prompt (`Session::turn_start`, `leave_turn`), one rule for a
  live turn and for a load of a record whose turn ended `blocked`, so a turn a load picked up (the next prompt joined it) leaves
  with its calls and results, and one a compaction moved leaves what the summary holds of it (`fold::turn_start_after`); a stream the gateway ends with `finish_reason: "error"` is a failed call (`openai.rs`), asked again when
  nothing was shown. The agent does not move a conversation to another provider (a model id only means something to the
  provider that listed it); a session that outlives the token goes on with a model of the person's own key, chosen by the
  person, if they set one.
- **Not closed.**
  - A token is in the memory of the desktop's main process from the mint until the agent has it and, for a server, crosses the
    ssh connection to the host as part of the request; neither is more protected than the person's keys on those paths.
  - **A server's plan holds no `secrets`** (the host moves the keys, on its side), so the token is masked on the desktop by its spawner, which builds the
    mask from the plan and the token it hands the host (`remote-process.ts`); the agent's own `Scrubber` masks it on the server too.
  - The gateway's guardrail also **masks personal data** (emails, card-like numbers) in every system and user message, in the
    person's prompts and in `AGENTS.md`/`CLAUDE.md` guidance too, on this route, with no notice to the person or the model.
  - The model list is the gateway's, whose tiers and prices are the gateway's own; no list of preferred models is kept here.
## The `s2` arm

Notes on tool results (plan 046 S2; `toolkit/notes.rs`, `toolkit/notes/walk.rs`). With the arm on, a result gets short facts
appended after a `[notes <code>]` line; with it off the result is exactly what the tool made. The notes are made on the tool's own
thread from the agent's state and the file system, with no model and no process (the plan's external checkers for shell, Python,
JS and Go are not built: they need a sandboxed spawn whose working folder lies outside the approved folders, which `shell_run` does
not offer). The code in the heading is made at start and announced in the session's first message, so a line in a file or a
command's output that looks like a heading is not taken for one. Three parts, each a note of its own:

- **Edit check.** After a write of a `.json` file: whether it parses. A failure is said when the file is new, or its text before
  parsed strictly, or it was said failing before; text that parses once comments and trailing commas are allowed (`.oxlintrc.json`,
  `tsconfig.json`) is never called broken. The write that clears a failure is said too.
- **Command list.** The command's status (a failing status is the first line of the result already) and the files created,
  changed or deleted in the session's folder, from a walk before and after (confined folder reads, no link followed; `.git`,
  `node_modules` and the other folders of `folder_view::SKIPPED_FOLDERS` are named as not compared where they exist). A file is the
  same when its size and the SHA-256 of its bytes are (files up to 64 KiB); a larger or unreadable one by its modification time,
  the one place a quick rewrite on a coarse volume can go unseen. Over 20,000 entries, 8 MiB hashed or 3 s, or on a cancel, there is
  no snapshot and the note says nothing was compared. Each of created, changed and deleted has a share of the 8 names shown.
- **Stale read.** A file the model read or wrote (within the session's folder, up to 256 KiB, 32 per session) that differs on disk
  from what it last saw, by size and the hash of its bytes, never a timestamp. A write made over text that was newer than the
  model's last read says so; a part of a file read after the file changed leaves the old baseline, so the change is said.

**Said once, and only if delivered.** A note's changes to what is watched (the new baseline, a cleared failure) are applied only
when the note fits its budget (1,000 bytes a result, 2,400 a reply, errors first; `Tool::begin_batch` starts a reply), and nothing is
composed for a call whose cancel flag is set. What it cannot close: a cancel that arrives between the notes and the delivery.

**What a note may contain.** Names below the session's folder, quoted and escaped (`"` and `\`, control, line-separator and
bidirectional characters as `\u{..}`), scrubbed of the agent's secrets before they are cut, cut in the middle when long. A name
that `looks_secret` is never opened for a note and never named (a command that changed one says only that some did). The `list`
tool's own output is unchanged by the arm, so its names are still bare.
## The `s3a` arm

Context that lasts a day, off unless `NEORE_AGENT_ARMS` names `s3a`; it adds one read-only tool, `recall` (below), only when the agent also has a folder for saved sessions. `equip` (`agent/mod.rs`) turns it into `Config::context_policy`
(`acp::ContextPolicy`, whose numbers are this implementation's own, for the eval to tune) and `Config::cache`. Every threshold is a
share of the **room**, the model's window less the `max_tokens` a request asks for, because a server that holds prompt and reply to
the window together refuses a prompt over it.

**Folding** (`acp/fold.rs`, `acp/compact.rs`). Past `fold_at` (60%) the tool results older than the last `keep_recent` (8) become a
note: the tool's own title (`Tool::title`), the size and the first line. Failures (an error result, or a command whose result starts
`exit code N`, N not 0) and results under 300 bytes are never folded. The stored history is not rewritten: the session keeps the
position of each folded result (message and block; a call's id is not unique when a server sends none) and the note is put in place
per request, so what is sent is the same bytes from call to call. A batch must give back 5% of the room, and one that does not is not
tried again before a new result. After a fold or a compaction the reasoning blocks of the messages before it are not sent (a block
is bound to the conversation before it, and a changed history is refused with a 400 on current models); those after it are.

**Compaction.** Past `compact_at` (80%, after folding) `fold::plan_compact` says where to cut: before an assistant message, with at
least `tail` (25%) of the room after it. The model writes a summary of the stored messages before the cut (no tools, nothing shown, at
most a quarter of the window in output) and the history is replaced once by `[the lead, the messages after the cut]`. The lead keeps
the summary and every prompt of the person that a compaction has taken out, as separate fields (`fold::Lead`), so a second compaction
never nests a summary in a request and the task and each rule they gave outlive the messages that carried them. They are restated
oldest first: the opening prompt cut at `OPENING_CHARS`, those in the middle at `PROMPT_CHARS` each and `PROMPTS_BUDGET` bytes
together (the newest kept, and the header says how many are only in the summary), and the last one never cut, since it is the request
the work is on. The swap is made only if every call still pairs with its result and it gives back 5% of the
room; a reply that did not end the normal way (`Completion::clean_end`: the output limit, a refusal, a filter), an empty one, a failed
call or a cancel leaves the history as it was, and no new attempt is made before 8 more messages. The summary call counts against the
50 calls of a prompt and in the usage and cost.

**Reading a result back** (`acp/recall.rs`, `agent_sessions::Folder::result_of`). A note that says "run the tool again" is wrong for a
command that cannot safely be repeated: its output is gone from the conversation and a second run may differ or repeat what it did.
With the arm, the record and the tool, each result of more than `fold_floor` bytes gets a **handle** (`T7`) when it is made: one
more key (`"h"`) on the `result` line the record already writes (scrubbed and cut at `MAX_FIELD` like every line), so nothing is
stored twice and a result whose line could not be written has no handle (`Agent::save` says whether it wrote). The session keeps
the handle by where the result sits (`FoldState::handles`, moved by a compaction and dropped with the messages a refused turn
takes out; a load derives it from the lines, `saved/record.rs`, and carries on from the highest handle written). A fold note
names the handle ("Call recall with T7 to read it again."); one with no handle says the output is gone and that running the tool
again may differ or repeat its effect, and no note tells a model to run a tool again. A compaction's summary is followed by a list
that the agent writes, not the model (`fold::with_index`: `T7 Read big.txt (7200 bytes)`, at most 60 entries, the newest kept,
earlier lists carried into the next summary), and the text the summary is made from tags each result with its handle. `recall`
takes a `handle` and an `offset` (bytes) and nothing else: it reads the one record of the session the call is made in
(`Ctx::session`, an id of the exact shape, a regular file, never a link), reads it without repairing a line the writer may be in
the middle of, scrubs what it returns again and cuts it to the result cap (`Ctx::result_cap`, else 30 KiB) with the offset of
the rest. It asks nothing (`needs_permission` false: it can read nothing the person's folders hold) and holds no file
(`Footprint::Free`). It is registered only with the arm and a folder for saved sessions; without them there is no handle and no
tool, and the history is sent as it was.

**Caching.** With the arm on, an Anthropic request marks the system prompt, the last tool and the last block of the last two messages
(never a reasoning block). Tokens the provider's cache read or wrote are carried apart (`Usage::cache_read`, `cache_creation`) and
priced apart, see "What a session cost" below. The context meter counts them all.

**Result cap** (`toolkit/spill.rs`). A tool result over `ContextPolicy::result_cap` (`cap_share` of the window at three bytes to a
token, within `cap_floor` and `cap_ceiling`) reaches the model as its head, its tail and the path of a file that holds the whole.
The floor is the most a shell result is (`SHELL_RESULT_MAX`, from `bash`'s own cut), so `bash` cuts once. The text is scrubbed
before it is cut and before it is written; the cut is on characters and whole lines and never between a CR and its LF; the file is
in the agent's scratch folder (private, under the person's home, never in an approved folder, made again if it is gone), which
`read_file` may read, and its own read is cut without a second copy. `Kept` bounds the files in total (`MAX_TOTAL`, oldest first) with
the arm on, and `bash` saves through the same `keep_whole` (its cut is as it was with the arm off). A read the
cap cut covers no lines and blocks nothing, so it cannot license `write_file`. A fold note of a kept result
names the file and the whole size (`fold::kept_whole`).

*What the cap covers.* Every built-in tool's result and error passes `cap_result` (`builtin.rs#run_kind`), so `list`, `search`,
`find_files`, `outline`, `process` and a read that is cut are kept whole the same way when one is over the cap; the limit is `ContextPolicy::result_cap`
(10% of the window at three bytes to a token: 38,400 bytes at 128,000 tokens, never under `SHELL_RESULT_MAX` and never over
160,000), and with `s3a` off nothing is capped or kept beyond what each tool always did (`bash` 30,000 bytes, `search` 16 KiB,
`read_file` 2,000 lines). `search`, `find_files` and `outline` stop at 16 KiB and a `process` read at 30,000 bytes, all below the
cap's floor, so they never spill; in practice it is a long `read_file`, a `list` of a folder with many long names (1,000 entries)
or a long error text that does; the tests give the call a cap of their own size.
Not covered: a connected MCP tool's result, which `connected.rs` cuts at 64 KiB without a file.

*The file.* Written by `keep_whole` from text the scrubber has already cleaned: a key in the left-out middle or across the cut is not
in the file or the answer, and nor is half a key at a cut that was made before the scrub, which no scrub can see. Those are the
2,000-character cut of a long line of `read_file`, which is scrubbed first; the first MiB of a longer file shown by `read_file` or
`outline`, and the capture limit of a shell command (8 MiB), where what could be the start of a held key at the end goes, and a whole
key that the cut went into with it (`Scrubber::without_cut_value`: `trailing_start`, then `safe_end`). One case is not covered: the
note a filtering proxy adds to the output of a command that failed (`refused_note`) is put after the cut, so a half key just before
it stays (only with the "common dependencies only" network tier, a non-zero exit and a cut inside a key). It goes into
`<prefix>-<n>.txt.part` (mode 0600, in a 0700 folder, in chunks with the cancel flag read before each) and renamed at the end: a cancel or a failed write removes the part, so the model is never pointed at a partial file, and only a whole
file counts toward the bound. Who may read it is unchanged: `read_file` alone, through `read_contents` (a path whose real path is in
the agent's own folder; another agent's folder beside it, a link that leads out and a `..` are refused), never `search`,
`find_files`, `outline`, `list`, `write_file` or `edit_file`.

*The sweep.* The agent's own folder goes with the agent (`Toolkit::shutdown`). The folders of agents that crashed or were killed
(`agent-<pid>-…`, no process with the pid, untouched for `STALE_AFTER`, three days) are removed by `sweep_stale_scratch` at **every**
start: `bash` keeps its cut output there whatever arm is on, so the sweep does not wait for `s3a` (it did until then, and a crash's
`bash` output stayed for good).

**Catalog** (`catalog.rs`, `model-catalog.json`). The window, the price and the prompt-cache prices of the models the gateway lists,
compiled in and written by `pnpm --filter @neore/desktop catalog:snapshot` (a file marked `seed` holds no prices). Beside the
gateway's list a snapshot keeps the models we retired that their maker still sells, since the agent may ask the maker itself: those
the maker's own list on models.dev names, a deprecated one too, until the maker takes it off. Every other id must be one the gateway
lists and enables (`services/llm-gateway/src/agent-model-catalog.test.ts`), so a model that leaves the registry needs a new snapshot. `Config::catalog` fills what is still missing after the provider's list
and the starter's own values: the window unless `NEORE_AGENT_CONTEXT` was set, and the price, with its cache prices, unless
`NEORE_AGENT_PRICE` was. A name that more than one entry answers to is the smallest window and no price; a model not listed has the
default window and no cost line. A `NEORE_AGENT_CONTEXT` the starter named is the window of every model (`session.rs#window`) and goes
before the provider's own figure too, so the thresholds of arm `s3a`, which are shares of the window, follow it (a model with a long-context
mode lists 1,000,000 and would otherwise move them fivefold); not named, nothing changed. One validity rule for an entry, in `Catalog::parse` and in `model-catalog.ts`: a window of at least
`MIN_WINDOW`, and a price only with both halves above zero; the two cache prices are optional (a file without them loads), and 0 is a price.

## Asking a busy model again

`acp/model.rs#model_step` asks again after a busy or dropped model (`ProviderError::Transient`: a 408, 409, 425, 429 or 5xx status, a connection that failed or stalled, a stream that ended early) up to `Config::retries` (4) times, after 2 s, 4 s, 8 s, 16 s (`pause_before`: `Config::backoff`, doubling, never over 30 s), and up to `Config::empty_retries` (5) times after an empty reply. Every ask counts against the 50 calls of a prompt. A retry is shown as a line of the agent's reasoning, never as a tool call, and a cancel ends the pause. Before this, a header naming a wait was not read, so a 429 that said "wait a minute" was asked again after 2 s, and a certificate the provider's host did not have accepted was asked again four times (30 s) before it was reported.

- **What is read** (`agent/retry.rs`, pure functions of the header text and a clock that is passed in): on a 429 or a 503 only, `retry-after-ms`, else `retry-after` (whole or decimal seconds, or an HTTP date, a date that has passed meaning now), else the reset headers of the two protocols, the earliest of them (`anthropic-ratelimit-*-reset`, RFC 3339 times; `x-ratelimit-reset-requests` and `-tokens`, durations such as `6m0s` or `20ms`). A header that cannot be read is skipped, and a number over a day counts as a day. The reset headers name when a bucket is full again, not which bucket was spent, hence the earliest, and not when a try will be let through, hence what they ask is never more than the 120 s below: only `retry-after` and `retry-after-ms` can make a turn end. Every other status keeps its meaning whatever it says about waiting: a 5xx or 529 is still the ladder's.
- **What is done**: the wait is the longer of the ladder's pause for that try and the asked one (`ProviderError::Throttled`, `retry::pause`), so a server that says `0` is still given the ladder's time and one that asks for 30 s gets 30 s. A wait over `retry::MAX_WAIT` (120 s, longer than any rung of the ladder) is not slept, at any try, the last one included: the turn ends as any failed turn does, with the reason `rate_limited` and the words "it asks to wait N before the next try, and this agent waits at most 2 min: try again then", and the person decides. Nothing here changes the ladder when no header is there.
- **Never asked again**: a refused key (401, 403), a request the provider refused (400, 404, 422 and the other 4xx not listed above), a conversation too long after the shrinks, and a certificate that was not accepted (`net::is_certificate`, a `Fatal` error).
- **Tests** do not sleep through a wait: `tests/agent_robustness.rs` cancels the turn as soon as the retry notice, which names the pause the agent chose, is shown; the parsers are tested with a clock that is passed in.

## What a session cost

`usage_update.cost` is the session's cumulative cost in ACP (`agent/acp/cost.rs`, `turn.rs#usage`).

- **One call**: what the provider says it charged goes first (`usage.cost` of a chat completion, US dollars, finite and not below zero). Else its tokens at the model's price: fresh input, cache reads (`prompt_tokens_details.cached_tokens`, Anthropic's `cache_read_input_tokens`), cache writes (`cache_write_tokens`, `cache_creation_input_tokens`) and output each at their own.
- **The cache prices** are `NEORE_AGENT_CACHE_PRICE` (`<read>,<write>` dollars per million tokens) when given, else those of the list the model's price came from (the gateway's `cached_input_per_million` and `cache_write_per_million`, or the catalog's). Tokens with neither are priced at the input rate, and the update's `_meta` says so (`neore/costApproximate`) with the counts (`neore/cacheTokens`). A list's price for prompts above a size is not known here, so such a call is priced too low unless the provider states its cost.
- **The sum** is kept in whole picodollars, so many small steps do not drift.
- **Saved** as a `cost` line with the total so far, before the total is reported, for every call that ended (a compaction's summary, an empty reply that is asked for again, one with no known price and one whose turn was then cut off or refused included). A load goes on from the last one.
- **A record with a reply that has no `cost` line before it in its turn** was written, or added to, by an older build. Its total is only a part, so the updates name no cost at all and `_meta["neore/costUnknown"]` says why: the backend keeps the last cost it was given, which is then never replaced by a lower one but also does not grow.

## Saved sessions

What `packages/device-core/AGENTS.md` summarises. S3b of the first-party agent plan; on by default, not an eval arm (it is judged by its tests, not by a gain).

- **Where**: `agent_data_dir()` is `~/.neore/agent` and, on Windows, the user's local application data (`%LOCALAPPDATA%\Neore\agent`, which a roaming profile does not copy). The records are in `sessions/` there (mode 0700, files 0600; an existing folder with wider rights is set to 0700), the agent's scratch folder in `tmp/`. `NEORE_AGENT_SESSIONS_DIR` names another folder (a starter's choice: the eval puts it inside its own data folder, and the test harnesses give each run one of its own). They are on the machine the agent runs on: the computer, or the server for a server session. They are not on the backend.
- **Format** (`agent/acp/saved.rs`, `Record`): `neore-<32 lowercase hex>.jsonl`, one JSON object per line, `v: 1` in the `header` line. The kinds are `header`, `cfg` (model, effort, mode), `prompt`, `cost` (`picoUsd`: what every call has cost so far; "What a session cost"), `steer` (the person's words added to a running turn between the results of one reply and the next request: joined to the last user message in both views by `add_prompt`, and it moves no `turn_start`, `turn_open` or `unfinished`, so a `blocked` end and an abandon still cut the whole turn; an older build skips the line), `assistant` (the reply, a `message` in the shared block codec of `provider.rs`), `start`, `result`, `end`, `splice` (a compaction: the `cut` and the `lead` the arm `s3a` keeps, from which the first message is made again), `resume`, `abandon`, `stopped`. The file is made at the first prompt. An unknown kind is skipped.
- **Order**: a call's `cost` is written before its reply, the reply before its calls run, `start` before each call, `result` as each call ends, `end` when the turn is over. A crash can lose only the line being written; a torn last line is dropped and the file cut back to the last whole line before anything is added.
- **Derived, not stored twice**: `restore` runs every line through one `State::apply`, also the lines a load adds, and gives the *transcript* (everything: what `session/load` replays) and the *history* (what the model is sent: compaction splices applied). The prompt of a turn that was cut off joins the last message in both, by the one function `add_prompt` (so an index in a later `splice` means the same message live and restored). Folds are not recorded: they are made again from the history when the arm `s3a` wants them.
- **Cut off**: a call with a `start` and no result is told to the model as "interrupted; its effect is unknown; check before repeating it", a call with no `start` as "interrupted before it started; it was not run"; neither is run again. A turn is not given up because it was loaded: a turn that ended the agent and was gone on with, three times in all, is given up at the third load that finds it cut off (`MAX_ENDS`): the model's history is cut back to the turn's first prompt and a note, the transcript keeps everything. Words that open a new turn (the last one ended, or was given up) start the count again.
- **Not saved**: reasoning blocks (their signatures bind them to the exact request), the person's variables, a server's environment, the first standard-input line, `session/new`'s `mcpServers`. Strings over 512 KiB are cut with a note. A line over 2 MiB or a file over 32 MiB ends the saving of that session (said once on standard error) with a `stopped` line, kept room for; `session/load` refuses such a record, so the host opens a new session and the backend falls back to a full handover.
- **Loading**: only a session of the exact id shape; another is ACP's not-found error (`-32002`). A model that is not offered any more gives way to the first model **of the same provider** (every model value is `<provider>:<id>`, so the record already says which provider; no new field), and the answer's `_meta["neore/modelChanged"]` `{ from, to }` says so; a model whose provider is set up and whose list did not arrive is kept. When that provider offers no model (it is not set up now, its list arrived empty, or the saved value names no provider) the load is refused with `-32603` and `data: { reason: "model_unavailable", provider }` (`provider` only when it has the shape of a provider name) instead of resuming on another provider: the conversation is never sent to a provider the person did not pick. The refusal comes before the session exists, so nothing is replayed and nothing is written to the record (`tests/agent_saved.rs` compares the file's bytes). The answer has the options and modes (`session_result`), no `sessionId`. A same-provider change is not written to the record, so the note repeats on each load until the person picks a model or the model is offered again.
- **Loading, on the desktop** (`apps/desktop/src/acp/saved-model.ts`, `session.ts#openAgentSession`): the load answer's options already name the model it runs on, and `reportOptions` hands them to the backend, so the picker and later prompts show it. The person is told once, in the app's words (`<from> is no longer offered; this session now uses <to>.`), as the first lines of the session's first reply: the same one-time notice path as the gateway notice (`sayNotice`; both are said together when both apply). The `model_unavailable` refusal is **not** answered by opening a fresh session (the generic `load_failed` path would hand the conversation to the first model of the list, which may be another provider's): the start fails with a `ModelUnavailableError`, worded by the app from the provider name alone (never the agent's text), and the saved session is untouched, so it stays in the list and opens once its provider is set up. The reason reaches the person only through `EarlySends.failed` (`acp/early-sends.ts`): a message already waiting for the session ends as failed with `the agent did not start, so the message was not sent: <reason>`, and a message that comes within 5 minutes is refused with `the agent did not start: <reason>`; with none waiting it is only logged on the computer. Unlike `agent_signed_out` it has no code of its own on the backend, so a thread whose start was refused says nothing by itself: a follow-up if it should (it needs a backend change). Known limits, none tested: the note is said with the first reply, after the person's next prompt has gone out; a session saved on the `gateway` route that is loaded with no route is refused too (the words then say "set gateway up again"); an import of such a session fails as well, though an import sends nothing to a model; and the model list is cut at `MAX_MODELS`, so a provider whose models all fall past the cut reads as offering none.
- **Removed**: after 30 days without a write (`RETENTION`, swept at every start of the agent), by the delete of one session or of all (`Folder::remove`, `remove_all`: only regular files of the id shape in that one folder, never a link, a removal that fails is tried again, so a scan or an index holding a file open on Windows does not block it) and, from the desktop, by an unpair and the removal of a server. A thread deleted on the web and a computer unpaired from the web are not signalled to the desktop: their records stay until one of those.

## Privacy: saved sessions

The statement plan 046 requires for S3b. No page of this repository states what a coding agent keeps on a paired computer
(`docs/privacy.mdx` is the account-data and consent page and says nothing about the computer; `docs/devices.mdx` says only how
each way of unpairing treats saved sessions; `docs/agents/acp-context.md`, `review-checklist.md` and the `backend/lunora/acp` and
`devices` AGENTS files state nothing about what stays on a computer), so the statement lives here until the user-facing page is
written (that page is outside S3b, and it must carry every sentence below, in the words of the person reading it). The window's own
text (`window/device.html`) says the same in short; `device/saved-sessions-text.test.ts` ties the number of days in both to `RETENTION`.

- **What is kept.** Neore's own agent saves each session as one file on the machine the agent runs on: the conversation (what
  you wrote, what the agent said, the tools it called and what they returned), the folder, three settings and what it has cost. It never saves
  your variables, the token of a Neore-served model, or a server's environment. **Keys the agent itself holds are removed from
  what it writes. A key you paste into a prompt, or one an approved read of a file such as `.env` shows the agent, is saved as it
  is, in clear text.** It exists so a thread can pick the conversation up again.
- **Where.** On the computer: `~/.neore/agent/sessions` (Windows: `%LOCALAPPDATA%\Neore\agent\sessions`). For a server session:
  the same folder in the server's home. **Never on Neore's servers**: the backend keeps what it keeps for any host thread and
  none of this.
- **How long.** Deleted when the agent next starts on that machine after 30 days without a change to the file (`RETENTION`; the
  sweep runs at each start of the agent, not on a timer, so a machine where it does not start keeps them longer).
- **How you delete it.** In the desktop's local window: one session ("Delete saved record" on a session of Neore's own agent),
  every session on this computer ("Delete all saved sessions", which also takes those opened by another copy of the app or
  another profile of the same user: the confirmation says so), and every session on a connected server (the server's row, the same
  warning). **Unpairing this computer in the desktop app, and removing a server there, delete only the sessions THIS app opened**
  (it lists their ids, `saved-session-ids.json` in its data folder), on this computer and, over each connection that is up, on the
  servers: a second computer or another build that reaches the same account on a server keeps its own. With no list for a place
  (sessions opened before the list was kept) nothing is deleted there and the window says so. **A server that cannot be reached
  keeps them**, and so does one whose host software is older than the request or that failed to delete: the window says which, and
  names the server. A pairing to a different device is an unpair of the account's sessions on this computer, and the servers it
  kept are gone with it (their sessions stay on them); a pairing again of the same device keeps everything.
- **What does not delete them.** Two signals the desktop does not get: a thread **deleted on the web** (the desktop learns only
  from the answer to its own `session_open`), and a computer **unpaired from the web** (`revokeDevice`; there is no signal to the
  desktop for it). Records of either stay until one of the removals above or the 30 days; delete them in the local window. The
  removal of an account does not reach a computer either.
- **A session that is still running** when its record is deleted keeps going and is not saved any more; it is not made again. An
  unpair ends this computer's sessions of Neore's own agent before it deletes, so none writes a new record afterwards.

**How a delete works** (so a change to it keeps these properties). The mechanism is described once, in the module header of
`agent_sessions.rs` ("Which folder"). The desktop never names a path: the local window names the app's session id, the main
process maps it to the record's id (`AcpManager.savedRecordOf`, a session of Neore's own agent only) and the core judges the id
(`not a saved session id` is the window's "no saved record"). The host request is `forget_sessions` of `neore-host --stdio` (not a
signed device call and not a backend route; `PROTOCOL_VERSION` is not moved for it); it takes `{ sessions: [ids] }` or
`{ all: true }`, never a path. A server is reached over its **live** connection only (`host_forget_sessions`): a removal or an unpair
must never wait for a passphrase, so a server that is not connected is `unreachable`; an older host answers "unknown op" (`outdated`),
a host that could not delete `failed`: one word each, never the host's text. A removal or an unpair holds the server (`ServerAgents.hold`)
from the end of its sessions to the core's forgetting of it, so a start the backend sends meanwhile cannot write a record the delete did
not see. An unpair writes this computer's ids as pending before it changes the pairing and deletes them after, and a start retries a
marker that was left: a quit in between loses nothing. `NEORE_AGENT_SESSIONS_DIR` is set by the starters (`agent_policy::prepare`), not by
the person: every `NEORE_` name is reserved against the variables they give an agent (`agent_env.rs#is_reserved_env_name`), so a `HOME`
they set for the agent's tools moves the agent's tools and not its records. A blank value is no value for both.

## The loop guard arm

`s6` is an arm that adds no tool (`NEORE_AGENT_ARMS`, as for `apply_patch`; `Config::loop_guard`, off unless named): it ends a turn whose
model keeps taking the same failing step, which would otherwise run to the cap of 50 model calls (`agent/loop_guard.rs`).

**What counts.** Only a failing step: a tool that answered with an error, or a command that ran and ended non-zero, by a signal or at its
timeout. The shell tool says so with a typed flag (`Tool::run_checked`, `Ran::command_failed`); its text is never parsed, so a command that
succeeded and printed `exit code 1` is not a failure. A step is the same when its tool, its arguments and its failure are. The arguments are
the call's, with object keys sorted and every `path` spelt one way (a leading `./` dropped; on Windows lower case and `/` for `\`), scrubbed of
the agent's keys, then hashed; a number in them counts, so paging by `offset` is a new step each time. A call whose arguments could not be
read (cut off, or not JSON) is keyed on what the model sent. The failure is the whole set of the output's lines, in no order, each without
what changes between two identical runs: durations (`0.5s`, `12 ms`), clock times (`12:00:01`), dates and timestamps, long hex addresses,
the id of a test thread, a `*_ms` field. Every other number is kept (an assertion's value, `line:column`, a count of errors), so any
progress in the output is another step, and the path a failure quotes is spelt as the arguments' are. An output that always differs (a
random name in it) is never found to repeat: a miss, not a false stop. Only digests are kept; nothing of a call is printed.

**Repeat and alternation.** The third identical failing step gets a note on its own result ("this is the third identical failing step;
change approach") and the fifth ends the turn. Calls that succeed in between do not hide a repeat: a fix that works, or that changes what
the failure says, is another step; the same failure coming back after an edit is not. One call (the same tool and arguments) that fails two
ways in turn, A-B-A-B, is warned about at four steps and stopped at six, whatever succeeded between them; two different commands that each
keep failing the same way are not a pattern.

**How the turn ends.** After the stopping call's result is in the history, every other call of the same reply gets its own "cancelled
before it ran" result, so nothing is left running and the next prompt of the session finds a whole history. The prompt is answered
`end_turn` with `_meta["neore/turnFailed"]` reason `loop`, the failed-turn path (never an error answer), with a line to the person in the
transcript. The desktop keeps the typed reason on the turn (`TurnState.stoppedBy`), and the eval runner reads it from there: a stopped run is
judged by its check as any other, goes on to its next prompt, and says it was stopped (`RunRecord.loopStopped`).

**With the calls of a reply run together** (arm `s4b` as well): the calls all ran together, so none is cancelled; the guard reads the
finished calls in the order the model wrote them, once they have all ended, and a stop ends the turn after this reply with every result in
the history. The turn-failure reason that tells the host a turn was stopped is read in one place in the desktop (`session.ts#turnFailureReason`),
for the failure sentence the saved-session and eval code read back (`turnFailureCode`) and for `stoppedBy`.

**How the eval judges it.** A 30% bar cannot gate this arm (a stop at the fifth repeat against a run to the cap is about an 80%
reduction); `arms.ts` holds the rule that judges it instead, once.

## Where the tools say what they do

Two refusals the model met without a way to know in advance, in a measured set of 182 runs, are now answered in the tools' own words (no arm: the
words changed, what is allowed did not).

**Where a shell command may write.** 51 of 182 runs got "Operation not permitted" from a command that wrote to `/tmp` or `/var/folders`, or
kept a file in `$TMPDIR` and found it gone. The shell tool's description (`toolkit/mod.rs#SHELL_DESCRIPTION`; on Windows
`powershell::DESCRIPTION`, which the Windows confinement backs: approved folders and the run's own temp folder are writable, the person's home
is not) now says it: a command can write only in the approved folders and in a temp folder that is new for each command and gone when it ends
(the folder is made in `spawn` and dropped with the run, so it is per command, not per session); `/tmp` is not writable, the rest of the home folder
is hidden, and a file a later command needs belongs in the working folder.

**A file read through the shell.** `write_file` replaces an existing file only when the session read it whole with `read_file`, and the text it
read is the text on disk now (`Toolkit::was_read`: a digest of what the read returned, whole, complete, unchanged). 8 of 182 runs read the starter
with `cat` in the shell and were refused. Counting that read was **not** done: it would need the command line parsed to know which file a
command meant (`cat a b > c`, `head`, a pipe, a heredoc), and a command's output is cut in the middle, scrubbed of secrets, and whatever the command
chose to print, so it cannot stand in for the file the write replaces. That would change what is allowed. Instead the tool's description and the
refusal say that a file a shell command printed does not count, and to read it with `read_file` first and write it again (or change part of it with
`edit_file`), which the model can do in the one next call.

**`git` in the agent's shell.** 30 to 46% of runs of one pilot met "unable to access `~/.gitconfig`: Operation not permitted" from `git`, because
the sandbox hides the home folder. **Cause (macOS):** the profile denies `file-read*` under `$HOME` and allows only `file-read-metadata`, so the file
*exists* (a `stat` works) and an `open` is refused with `EPERM`, not "no such file"; `git` treats a missing global config as nothing and a refused
one as fatal (`access_or_die`), and a refused `~/.config/git/ignore` or `attributes` as a warning on every `status`. Linux (Landlock) answers an
open of an existing file outside its rules with `EACCES`, which `git` treats the same, and Windows hides the person's profile too (`src/winconfine/`),
so the same refusal is expected on both (measured on macOS only; the Linux run of the new test is the check).

**Fix, chosen and why.** `Confinement::own_git_config` (set only by the first-party agent's tool path, `agent_policy.rs`; carried as
`sandbox::Policy::own_git_config` so `bash` and `process` start from one plan) makes `spawn` write an empty file `gitconfig` in the run's own temp
folder and set `GIT_CONFIG_GLOBAL` to it and `XDG_CONFIG_HOME` to a place under that folder that holds nothing
(`shell::git_config_env`, built on `shell::empty_global_git_env`, which a local MCP server's environment uses too, with `/dev/null` as the global
file: it only reads). **The machine's system file is kept** (no `GIT_CONFIG_NOSYSTEM`): the sandbox never hid it (Linux lists `/etc` as readable, the
macOS profile denies reads only under `$HOME`), so its filters, `core.autocrlf`, `safe.directory` and credential helper still apply, and
`GIT_CONFIG_GLOBAL` alone cures the refusal. The code sets it on every platform, Windows included (nothing turns `own_git_config` off there), but
**on Windows none of this matters today: `git` does not run in the confinement at all** (see the end of this section). The other way, answering "no such file" for that one path, would mean a hole in the sandbox profile (a rule that treats one
path under the hidden home differently), a different mechanism per OS, and a pinned profile that the chat-side tools share; an environment is the
same on all three and touches no profile. **What leaks: nothing.** The person's `~/.gitconfig` stays unreadable; the run sees an empty file it
cannot use to learn anything about them (`git config --global --list` is empty even where their file holds a name, a signing key or a credential
helper). **What changes:** a commit in the agent's shell has no global identity (it already could not read one), so the model must pass
`-c user.name=… -c user.email=…`. Setting them in the repository's own config does not work where `.git/config` is protected (macOS, `protect.rs`: exit
255), and `git config --global` writes the run's own file, which is lost with the temp folder though it exits 0. The Unix tool's description says all
of this (the person's global settings are not applied; pass the identity with `-c`); the PowerShell one makes no such promise (below). A person with a `~/.gitconfig` used to see `git` fail loudly
and now sees it succeed without their global ignore file, hooks path or signing; the description is how the model learns it. `XDG_CONFIG_HOME` is also the empty place for any other tool the run
starts (it could not read the person's `~/.config` either). A `git` older than 2.32 ignores `GIT_CONFIG_GLOBAL` and behaves as before. A file that
cannot be made leaves the run as it was. The tests: the real sandbox runs `git status` in a repository and it works with nothing on its error
stream, and, where the person's own `~/.gitconfig` exists, the same run with the variables removed fails with "unable to access" (the control);
a `shell.rs` unit test (macOS) plants a home of its own with a `.gitconfig`, so the control does not depend on the host; the machine's system
config is read in the confined run as it is outside it; the variables' construction is a unit test on every OS; the chat-side plans carry none of it.

**On Windows `git` does not run in the confinement (measured, not caused by the variables above).** On Windows 11 Pro 26200 and Windows 10 Pro 19045
(x64, a standard user, Tier B; Tier A is not available on either) every `git` call of the agent's `powershell` tool exits 128 with
`fatal: could not open '/dev/null' for reading and writing: Permission denied`, with git for Windows 2.56.1 installed; the numbers, the variants
and the unconfined control are in `windows-confinement-measurements.md`, "Git inside the confinement". It is not diagnosed why the `NUL` device cannot
be opened there. The PowerShell tool's description therefore says that git does not run in the sandbox and promises nothing about an identity or a
global configuration; a person who allows commands outside the sandbox gets git as usual. This predates the git variables and affects every Windows
run of the agent's shell today.

## The closing check arm

`s7` adds no tool and changes no behaviour of the loop (`NEORE_AGENT_ARMS`, as for `apply_patch`; `Config::closing_check`, set in `equip`, off
unless named): the system prompt gets one more paragraph (`acp/session.rs#CLOSING_CHECK`) that asks the model, before it finishes, to read the
task again and check each rule it states and each edge case it names; where the task does not say how something is worded or named (an error
message, a name, a format), to use the conventional wording of the language's standard library or of the well-known version of the problem; and,
where the project has its own build or test command, to run it and read what it prints. It names no task and no test, and it is left out in plan
mode (nothing is changed or run there). With the arm off the prompt is byte for byte what it was (`session.rs` pins the text itself); `tests/agent_binary.rs` checks through the binary only that the paragraph is in the prompt with `NEORE_AGENT_ARMS=s7` and not without it.

**Why an arm.** It changes what the model is told and nothing in the app measures yet whether that helps: in the runs measured the model's own
checks left an unstated case untested in most of the failing runs, but the cases that decided those runs were recalled wording, which a paragraph
may not touch. **How the eval judges it.** On success, not on turns: the exercises where agents differ, with repeats and an interval, and whole-set
success no lower (`arms.ts#ARMS.s7.judgedAs`). Turns and tokens are only reported. It is kept only by the owner's decision.

## The instruction refresh arm

`s10` adds no tool (`NEORE_AGENT_ARMS`; `Config::instruction_stamp`, set in `equip`, off unless named). Without it a session reads the `AGENTS.md`/`CLAUDE.md` chain once, when it opens (`context.rs`), so an instruction file the person or the agent edits later is never seen. With it, the start of each turn (`turn.rs#prompt`, through `acp/refresh.rs#refresh_instructions`) takes a stamp of the chain with `stat` alone (`context.rs#instruction_stamp`: each file's name relative to the approved folder, its size and its time of last change, for `AGENTS.md` and `CLAUDE.md` in every folder from the approved one down to the working folder; nothing is opened or read, so a turn with no change costs a few `stat` calls and sends no byte more). Same stamp as at open: nothing else happens. A different stamp (a file edited, added or removed, including one the reader would not use): the context is made again by the same function as at open, so the 32 KiB and 64 KiB limits, the confinement to the approved folders (a link out is not followed), the refusal of a file that holds or links to secrets and the "too large or unreadable behaves as at open" rule are the open's own. If the rebuilt text differs from the old one, the system prompt gets one line after the context (`Note: the project's instruction files changed since this session opened (AGENTS.md edited, pkg/CLAUDE.md added); the instructions in this prompt are the current ones.`, at most five names, each one line, cut at 80 characters), which stays until the next change so the prompt is stable between turns; if only the stamp changed (a `CLAUDE.md` beside an `AGENTS.md`, a file nothing reads) nothing is said. The stamp is taken before the files are read, so a write in between shows at the next turn. A saved session's load takes its stamp as it opens; the note is not saved (it is derived from the files, like the context). It uses only `std::fs::metadata`, so it is the same on Windows. **Known limit:** an edit that keeps the size and lands inside one timestamp tick of the earlier write is not seen until the next change; the git branch line of the context is still read once, at open. **Why an arm:** it changes what the model is told mid-session, and nothing measures yet whether that helps; judged on success (`arms.ts#ARMS.s10.judgedAs`), kept only by the owner's decision. With it off the prompt is byte for byte what it was (`tests/agent_instructions.rs`).

## The steering arm

`s11` adds no tool (`NEORE_AGENT_ARMS`; `Config::steering`, set in `equip`, off unless named; `agent/acp/steer.rs`). Web chat steers a run at a step boundary; a host run of the first-party agent used to wait for the whole turn, so a wrong turn cost minutes of tool calls. With the arm a message sent while the turn runs reaches the model on its next request, never inside a tool call.

- **Wire**: the request `neore/steer` `{ sessionId, steerId, text }` is a private extension (the protocol defines no steer), answered only with the arm on, and the handshake says so with `_meta["neore/steer"]: true`; off, the method is `-32601`, the existing fallthrough, and nothing else in a run differs. It is read by `Agent::handle`, so it is also seen while a model call, a tool or a permission request is waiting; it never touches `turn.answers`, so it cannot answer a permission request, and its own request id is kept as it came on `Turn::steers`, apart from the agent's request ids.
- **Answers** (the request is left open until it is decided): `{ steerId, applied: true }` once the words are in the history the next request sends and in the record; `{ applied: false, reason }` otherwise: `no_turn` (no turn runs, or another session's does: the sender sends the words as a prompt, so no race loses them), `full` (a fourth steer waiting, or over 100,000 characters together; characters, not bytes, so a line stays under the record's field limit and the record equals the history), `cancelled` (a stop was seen) and `turn_ended` (the turn ended first: the cap, the loop guard, a failure). A repeated `steerId` that waits, or a request with no session, id (1 to 64 characters) or text, is `-32602`. Each steer still waiting when a turn ends is answered in `prompt()` right after the turn returns, before the prompt's own answer (one writer); `End::Closed` (the end of the input, the output closed) answers nothing, and the sender reads silence as not applied.
- **Where applied** (`run_turn`): after the results of a reply are pushed and no end is pending, before the next `model_step` (so `manage_context` sizes it). Each steer joins the last user message through `add_prompt(.., true)` (the one function a prompt enters a history by), one `steer` line is saved for each by the one writer (scrubbed, then cut) and its request is answered. A reply with no calls that has a steer waiting goes on with the turn (a `max_tokens` cut reply too) instead of ending: `add_prompt` opens a new user message, and one more model call is made. A blank line is shown between the two replies (one `agent_message_chunk`, sent only then); the record and the history carry none. A turn that is cancelled, or has used its `step_cap` calls, applies nothing (a steer never buys a model call past the cap) and returns its steers.
- **Not moved**: `turn_start`, the loop guard's count and the cap are untouched; the record keeps `turn_start` and `unfinished` as they were (`saved/record.rs`), so a `blocked` end and an abandon cut the whole turn, steers included. The text goes to the provider as it was typed (as a prompt does); only the record is scrubbed.
- **Races**: a steer that arrives while a tool runs waits for the results; while a cancel is being served it is answered `cancelled` at once; after the turn ended it finds no turn and is `no_turn`. A steer applied is applied once: its line is written and its answer sent in the same step, and a crash before the line loses only that steer. If the next model call then fails or is cancelled the steer stays in the history, as a prompt of that turn does.
- **The desktop's side** (`apps/desktop/src/acp/session.ts#steer`): the handshake's `_meta["neore/steer"]` must be exactly `true` and the core's `firstParty` flag set, on this computer (a server's folder is left out for now); `steerControl` is that, plus a running turn of the person's own whose prompt the agent has (not one it began itself, not one still waiting for a linked server or the folder's record) and no Stop under way. The answer is awaited with no timeout (a tool can run for minutes). Taken: `applied`. Handed back (`no_turn`, `full`, `turn_ended`, and `cancelled`): sent at once as an ordinary prompt through `send`, so it queues behind the turn or starts. It is judged after the wait like any prompt: if a Stop or a failed turn dropped the queue meanwhile it is `dropped` with the rest of the queue, whatever the agent said (a stop that keeps the queue, `keepQueue`, keeps it too, so it is sent); a move that took the thread meanwhile refuses it (the error goes to the caller, who puts the words back); a prompt that would start at once runs the caller's `beforeRun` first, and one that began while the caller judged makes these wait behind it, judged again when their turn comes. The agent ending or an answer that cannot be read: `lost`. "Method not found": the words are queued as a prompt and the session never asks again. `reportFromHandshake` adds `turns.followUp: steer` for such a session; `use-runner-capabilities.ts` hides native steering from the cloud composer only (`steerRun` refuses a host stream); the host composer reads the report itself and offers "Add to this turn".
- **Tests**: `tests/agent_steer.rs` (mock model, a tool the test lets go; it sends a request the agent does not have after each steer, which is answered in order, so the steer was read), the record's unit tests (`saved/record/tests.rs`) and one for the fold (`fold.rs`). One test runs the same script with the arm on and off and compares the frames after the handshake, the record and the model's requests.
- **From the web and the phone** (protocol 15): a signed `acp_send` may carry `steer: { turnId }` (`acp_call.rs#send_steer`, `AcpCommand::Send::steer_turn_id`): exactly that one key, an id, and no `context` (a steer carries no guidance); anything else is refused, never run as a prompt. The desktop acknowledges it at once and runs it apart (`AcpManager.steerRemote`: the agent's answer can wait for a tool for minutes, the call's time is shorter), so it is not replayed after a restart (`commands.ts#isReplayable`). `Session.steer` is told the turn (`expectTurnId`: another turn running now is not steered into) and to hand back (`handBack`): words the agent could not take, or that no steerable turn could, are then started by the manager as a prompt typed on this computer (`sendLocal`, with its fork hold); words a Stop met are dropped. Applied words stand in the turn's text as a blockquote labelled "You added" (an interim form; the owner approved a turn event and a part of its own, not built yet). The web's "Add to this turn" (`host-composer.tsx`, named so it is not taken for the queue's own "Send now") is offered only while the thread's report says native steering (`followUp: steer`), and the mobile app has no control for it yet.
- **The report** (protocol 16, `acp_call.rs#send_steer`): `steer` may also carry `report: true` (the key is a boolean `true` or absent; `false`, another type or any other key is refused), and then `AcpCommand::Send.steer_report` is set: the desktop tells the backend what became of the words (`steer`, `steer_outcome` events, `docs/agents/backend-acp.md`) instead of quoting them in the turn's text. The backend signs it only for a computer that reports protocol 16 or more.
- **The person's switch** (decision 5 of the steering plan: a local, off-by-default setting may turn this arm on, and no other arm has one): `Settings::agent_steering` (`store.rs`), changed only by `settings_update` from the local window (`agentSteering`; turning it on names the `expectPairingEpoch` the window read, like `acp_remote_sign_in`) and switched off by a pairing or an unpair (`revoke_account_consents`). `first_party_launch` (`acp.rs`) removes any `NEORE_AGENT_ARMS` from the environment and, with the switch on, sets it to `s11` (`agent_policy::{ARMS_VARIABLE, STEERING_ARM}`, pinned to `Arms::VARIABLE` by a test). Only a start of Neore's own agent on this computer: another agent, a probe's other arms and a server are untouched, and an eval that sets `NEORE_AGENT_ARMS` itself sets it after the plan, as before. The switch changes nothing for a session that is already running. With the switch on and a computer at protocol 15, the web's "Add to this turn" is offered for a running turn of such a session (the desktop's report says `followUp: steer`); a message typed in this app's own window, on the phone or in any other client still waits for the turn to end.
- **Left out on purpose**: withdrawing a steer, hooks that steer, images, the cloud loop, teammate steering.

## The `s12` arm (a formatter after an edit)

Off unless `NEORE_AGENT_ARMS` names `s12`; it adds no tool (`toolkit/format.rs`). After `write_file`, `edit_file` or `apply_patch`
has written a file, the project's own formatter is run on that one file, so the text the model wrote matches the style the
project's hooks would enforce, and what the model sees next is the formatted result.

**Only a program file of the project.** The formatters are the project's own `node_modules/.bin/oxfmt` and
`node_modules/.bin/prettier`, and nothing that is found by a name. **Rust and Go are deliberately not included** (a possible later
change): `rustfmt` and `gofmt` are found by name on a `PATH`; what `rustfmt` then runs is decided by rustup (the person's toolchain,
or a `rust-toolchain` file of the project, which may name a `path` in more than one spelling) and by an edition that has to be read
from a manifest (`edition = "2021" # comment`, `edition.workspace = true`, a manifest above the approved folder). None of that is a
program file that a question can show and a digest can cover, and the first version of this arm had to handle each of them.

**The table** (`format.rs`; an extension with no row here is never formatted). Every row is a formatter that reads the file on
standard input and prints the result on standard output, never one that rewrites the file itself, so the file is replaced by the
agent, through the same write as `edit_file`. **That is not a confinement of the program:** it is the project's own code, run in
the sandbox of `bash`, and inside the approved folders it can change any file, as a command of `bash` can (and on Linux, and
wherever there is no sandbox, it is not kept from `.git/hooks` and the shell start-up files either: `sandbox::protect_gap`). The
prompt says so. Each row was run inside the agent's own sandbox on macOS (standard input in, `2>/dev/null`).

| Extension | Formatter | Found by | Command |
| --- | --- | --- | --- |
| `.ts .tsx .mts .cts .js .jsx .mjs .cjs .json .jsonc .css` | `oxfmt`, else `prettier` | a config of that formatter (`oxfmt.config.{ts,mts,cts,js,mjs,cjs}`, `.oxfmtrc.json`, `.oxfmtrc.jsonc`; `.prettierrc`, `.prettierrc.{json,json5,yml,yaml,toml,js,cjs,mjs,ts,cts,mts}`, `prettier.config.{js,cjs,mjs,ts,cts,mts}`) in the file's folder or above it, **and** the tool itself at `node_modules/.bin/<tool>` in the same way; its real path must lie inside the approved folder, and the file must be readable and at most 64 MiB (it is hashed in full, as a stream) | `<real path of the tool> --stdin-filepath=<path> < <path>`, run **from the highest folder (inside the approved one) that holds the tool's config, a `.prettierignore` or a `.gitignore`**, with the file's path from there |

**Ignore files.** The tool reads its ignore file (`.prettierignore`, and `.gitignore`) from the folder it is run in, and from no other.
It is run from the highest folder with a config or an ignore file, so that the project's own root ignore rules apply. An ignore file
that lies **nearer the file than that folder** (a `pkg/.prettierignore` with `gen/`, a nested `.gitignore`; a link named like one
counts too) is not read by the tool, so what it leaves out cannot be told: **no formatter is planned for a file below one.** Its
patterns are not judged (a plain skip; `src/gitignore.rs` could check them later). An ignore file that is a link **above** the folder the tool runs in
plans none either: a file that is not a link would have been that folder, and the tool does not read a link from below it.

**The `PATH`.** The project's tool is a script that finds `node` or `sh` on the `PATH` the command gets (the agent's own, kept by the
cleared environment). **No formatter is planned if that `PATH` has a relative entry (an empty one is the working folder), one
inside an approved folder (a link into it counts), or is not set at all** (a shell then has a default of its own, which on some
systems holds the working folder): a file of the project could then stand in for `node`, and no question shows that. The
alternative, to resolve and stamp the program the script starts, was not taken. **Not covered, and not refused:** the shim that a
package manager writes into `node_modules/.bin` (pnpm's) starts `$basedir/node`, the file next to it, before it looks at the
`PATH`, so an executable `node_modules/.bin/node` of the project stands in for `node`. It is the project's own file like the tool;
the prompt says the program is the project's own code.

**Config files.** The tool loads the nearest config, and a config is itself a file the tool formats (`.prettierrc.mjs`,
`oxfmt.config.ts`): formatting it would run the text that was just written. **No formatter is planned for a file named like a config of
either tool** (`names_a_config`), and none for a patch that touches one (`plan_patch`, the title and the footprint agree). A config
the model wrote in an earlier call is the person's own yes to that write, not to a formatter run.

Left out, because the invocation cannot be verified here: the `package.json` `prettier` key, `pnpm exec` and `npx` (a package
manager may fetch a program), any other language, and a formatter found only on the person's `PATH`.

**Permission flow.** No command runs silently. A write, an edit and a patch already ask every time (a request never offers
"Always allow"). With the arm on and a formatter planned for the file, the request also carries a `Preview` that names the
formatter and the exact command line, its limits and the file, and the request's title says "then formatted by `<tool>`".
The digest of the plan is what the person said yes to (`Ctx::approved`): the tool, the working folder, the command line and a
fingerprint of the whole program file (its SHA-256, read as a stream; a file that cannot be read, or is over 64 MiB, is no formatter). The run formats only if the plan made again at that
moment has that digest, so a config that appeared **and selects the other tool**, a tool that was swapped and a program file that
changed between the question and the run mean "not formatted", said in one line. **Not covered:** what the program loads (its plugins,
the modules it imports, a helper it runs, the config it reads: **a nearer config of the same tool leaves the digest unchanged**),
and a change to the program file between the hash (made when the plan is made) and the start of the run, which a command of the
project that is still running (a background `process`, arm `s4b`) can make. A program path that is not UTF-8 plans no formatter,
so the path that is run is the one that was hashed. The prompt says "your yes covers this command and the program file as it is now, not the code that program
loads". The request's text says plainly that this is the project's own code that can read and change any file in the approved
folders, and not a fixed command of Neore's. `apply_patch`'s digest also covers the formatter of every file. The title of a patch names the formatters of the files that are formatted, the first five that have one, as the run does. A request that carries a preview has
`content` and `locations` besides the fields of a plain change, so the reader of fixed rules (`request_rules/reader.rs#neore`),
which knows only the bare shape, reads it as "ask": no run nobody is there for can allow a formatter. A call with a formatter
planned is a barrier for the calls of one reply that run together (`Footprint::Exclusive`), as a command is. **A formatter is
planned only where it can be run** (`plan_run` at selection: a sandbox that can be planned and one that blocks the network), so
no command is promised where none would run. A write or an edit that was asked about whole without a formatter and is over the
size the person is shown (15 KiB) only because of the formatter's text is asked **bare**, with the title it always had (the
pending card too: the preview and the title are settled before the card is sent), and is not formatted (nothing was said yes to;
`Ctx::approved` holds `PREVIEW_DROPPED`, and the model is told `not formatted: the request was too large to show the command with
it`, not that it was another formatter); `apply_patch`, which is always shown, is refused for its size as before.

**The run.** The command goes through `actions::plan_builtin_with("shell_run")` and `actions::run_as`, the way `bash` does, with
what the person's settings say replaced: the network is `Off` whatever tier they chose, and a run with no sandbox, or with
`network_gap`, is not made (never `allow_unsandboxed`). Timeout 10 s, output capped (2 MiB; a cut output is a failure), the
run belongs to the session's shell group, so a cancel ends it, and the environment is the agent's cleared one. The path in the
command is quoted strictly (single quotes; a name with a control character is never formatted). Standard error is discarded
(`2>/dev/null`), since the outcome's text mixes it with the output.

**What is written back.** The formatter's text replaces the file only through `fs::write_with`, held to the fingerprint of the
bytes the tool had just written (set directly, so a text with a replacement character is held too), with the tool's own write rules: a file that changed in between is left as it is
(said in one line). Line endings and a byte order mark are restored: a file that is all LF or all CRLF keeps it (a file with
both is not formatted), a BOM is kept or left out as it was. Nothing is formatted when the name matches the secret-name rules
(`looks_secret`, the files view's list), when the text is not valid UTF-8, or when it is over 1 MiB. A formatter that exits
non-zero, prints nothing for a non-empty file, prints text that is not UTF-8, is cut at the output cap or runs out of time leaves the
text as written, and the result says so in one line (`not formatted: <reason>`).

**What the model sees.** One line, `formatted with <tool>: N line(s) removed, M added`, and the diff of the formatter's change
(`hunks::unified`, at most 60 lines), or `not formatted: <reason>`. A formatter that changes more than half of the lines (changed
lines over the larger of the two line counts) is applied and the line says so (`rewrote N% of the lines`), not hidden. A file the
formatter changed is **not** recorded as read whole (the model never wrote that text): `write_file` over it needs a new
`read_file`, while `edit_file` works on what is there. The notes of arm `s2` are made from the formatted text.

**Platforms.** The step is gated by a **run-time** check (`cfg!(unix)` in `find`; the code is compiled everywhere): the command is a
POSIX shell line with a redirection, and the Windows confinement has its own tiers and shell. On Windows the arm is accepted and
does nothing: no formatter is found, so no preview and no command. macOS:
`sandbox-exec` denies the network and every write outside the approved folders and the run's temp folder; a program under the
home is allowed where the profile lists it. Linux: Landlock and the seccomp filter; on a CPU the filter does not cover, the
policy carries `network_gap` and the formatter is not run. Only macOS was run for this change.

## A standalone start of the first-party agent

- **A standalone start of the first-party agent** (`device-core/src/agent/launch_policy.rs`, `trusted_config.rs`, `config_dir.rs`; the rules are in `packages/device-core/src/agent/AGENTS.md`). Why it is shaped this way: the policy is what bounds the agent, so every input that can widen it must be one the person alone controls. The order of trust is the launch's flags, then the user-level config file; a file in the project folder is never an input (a project could otherwise grant itself folders or "allow unsandboxed"), and a relative `XDG_*`/`APPDATA` is ignored because it would resolve against the launch directory, which may be the project (the paired host's vault used to accept a relative `APPDATA` or `HOME`; it now shares this one rule and ignores them too, so a relative value can no longer put its record in the launch directory). The file is opened once and judged on that handle (a regular file first, so a pipe cannot block the open; then the owner, then group/other write, and on macOS an extended entry that lets anyone else write, since the mode can say 0600 beside one; on Windows the access list), then read from the same handle up to the size limit, so nothing can swap it between a check and the read. A link to a good file is followed, since dotfile managers link configs, and it is the target that is judged. **A model that can write inside a root can replace the file that sets its own roots**, so a root may not hold the config file by any path it is reached by: the file with its folder resolved, each link on the way, and the place the last link leads to even when nothing is there yet (a dangling link). A root is also refused when it holds the home folder (or a parent), is a whole drive, or holds or lies inside `~/.neore`, the agent's own folder (`agent_sessions::agent_data_dir`, `%LOCALAPPDATA%\Neore\agent` on Windows: the policy's `dataDir`, made 0700 with its existing mode tightened, and where `bash` keeps cut output, which sandboxed commands must not reach). Folders are compared by identity (device and inode; on Windows volume serial and file index) as well as by path, because a second name for one folder survives canonicalisation: `/System/Volumes/Data/...` on macOS, a share name on Windows. `AgentPolicy::resolve` still compares by path: it is also the desktop's path, which this slice does not change. With no root the start fails: the launch directory is never a fallback (that is the CLI's own choice, which passes `--root`). `session/new` is checked against the roots by real path because a launcher that is not the desktop may name any folder; a start with `--policy` is unchanged and its tools still refuse a folder outside the policy when they run. The permission timeout is 300 s: long enough for a person reading a call at a terminal, short enough that a client that never learned `session/request_permission` cannot hold a turn forever; a late answer finds no waiting call and runs nothing. The start's line about shell commands comes from `sandbox::policy_for_call`, the decision the tools themselves make: where a sandbox exists `--allow-unsandboxed` changes nothing and the commands run in it; where none exists the flag is the only way to a shell, and then nothing is confined and the network is not blocked. Hardening diagnostics wait until the start is known to be real, so `--help` and a refusal print nothing else (on Windows hardening always has something to say).

## The agent from outside

- **The agent from outside** (`tests/agent_conformance.rs`, `tests/common/acp_checker.rs`, `tests/fixtures/acp_agent_frames.json`; how to launch it from another client: `docs/agents/standalone-agent-recipes.md`). A second ACP client, written from the protocol's schema and sharing no protocol code with the desktop's client or the other tests' helpers (it reuses `Run`'s process plumbing and the scripted model), starts the binary the way another program would and refuses any line on standard output that the schema does not accept: an extra key outside `_meta`, an enum value, an update outside a turn, a permission request for a call never shown, a key written back. The fixture is the SUBSET of ACP v1 that the agent writes today; `apps/desktop/src/acp/acp-schema-fixture.test.ts` pins it to the SDK's published schema (its fields, required fields and enums), so drift fails there. When the agent writes a new kind of frame, add it to the fixture and the test shows whether the protocol has it. A recipe is by what a client can configure, never by a client's name.
- **Form questions from a coding agent** (`packages/device-core/src/acp_question.rs`, `apps/desktop/src/acp/{question,session}.ts`, `apps/desktop/src/device/window/question-{card,form}.ts`; ACP `elicitation/create`, form mode, SDK 2.8.0, protocol v1). The reasoning behind the rules in the two AGENTS.md files:
  - **Capability.** `initialize` carries `elicitation.form = {}` for an `AgentSession` whose manager was given a `QuestionGate` (every session of this computer and of a server: new, resumed, forked), `elicitation.url = {}` for a connection opened to sign in and never both, and neither for a probe or an import connection (no turn, nobody to answer). The agent withdraws a request with `$/cancel_request`; `jsonrpc.ts` hands the handler the agent's request id, and `session.ts#withdraw` cancels that question in the core. A permission request and a `terminal/create` withdrawn the same way leave the core's queue too (`acp_permission_cancel`: off this window and refused as `already_answered` from another device), and the request's own signal (`AgentRequest.withdrawn`) stops an allow that crossed the withdrawal and ends a command that was already starting. The question is in the core's queue as soon as `acpQuestionAsk` has returned its promise (the napi call queues on the calling thread and only the wait runs on the blocking pool; `acpPermissionAsk` does the same), so a Stop or a withdrawal can never find an empty queue and there is no retry.
  - **A permission request may carry its call's id alone.** The protocol allows it, since the call was described in an update before. `acp/known-calls.ts` keeps what each call that has not ended said (title, kind, input, locations, content; a child's calls too), and `session.ts#decide` fills in what the request left out: its own words always win. A request about which nothing is known stays incomplete: another device may not allow it, and the window says that the agent did not send everything.
  - **Which request is posed.** Only a form of this session (`mode: "form"`, our `sessionId`) while a turn runs. A link, a request outside a session and a mode the host does not know are `decline`; a form while no turn runs is `cancel`; a `sessionId` of another session is an `INVALID_PARAMS` error. The turn-ownership races are those of `decide` (turn ended while waiting, Stop, session close, agent exit): `observeUnanswered` closes the open questions as `cancelled` before the turn's end, and a late answer is dropped. A question never waits on a permission request or other traffic: each is its own JSON-RPC request.
  - **The mapping** (`question.ts#mapForm`): own ids `f0`, `f1` ... (10 fields at most), the agent's key only as a label when it gave no title; `string` with `enum` or `oneOf` is a `choice`, an `array` of `items.enum` or `items.anyOf` is a `multi_choice`, choices are 1..50 labels (a repeated label gets " (2)", and two different values whose labels only meet because they were cut make the form unsupported), an unknown OPTIONAL field is left out, an unknown REQUIRED one, more than 10 fields, no field, a malformed schema or a form too large for one post (`questionFitsOnePost`) is `unsupported` (`cancel`). `pattern` is never enforced. Texts are masked with the session's `scrub` before they are cut (labels at 200 UTF-16 units, descriptions at 500, the message at 2,000, with an ellipsis; every cap of the feature is in units, as the backend's validators count, and a cut never splits an emoji; only the agent's own `minLength`/`maxLength` stay in characters). A property member that is `null` reads as absent. A form nobody could answer (more picks required than choices, a required text with `maxLength` 0, a minimum above a maximum, whole numbers wanted between two that hold none) is `unsupported`, control and bidi characters are removed, and a label is one line. The `content` for the agent is built with no prototype, so a key such as `__proto__` is only a key.
  - **Secrets.** The words are judged on whole words of the key, title, description and `_meta` keys after camelCase, `_`, `-`, `.` and digits are made separators: password, passphrase, passcode, secret, token, API / access / private / signing key, credential, PIN, OTP and one-time, verification, security, login, backup and recovery codes. "keyboard", "tokenizer", "author", "pinned", "primary key" and "country code" are not refused; "design tokens", "token budget", "a pin on the map" and "secret santa" are, on purpose (a wrongly declined form costs a question asked in words, a missed secret costs a secret in a chat). Only a field that can carry a secret is judged: a text by every word, a number or integer only by PIN and one-time-code words, and a choice, a multiple choice and a yes or no never. Joined and abbreviated names count (`clientsecret`, `authtoken`, `dbpassword`, `github_pat`, seed or recovery phrase, connection string, `DATABASE_URL`, `dsn`). When the form has a text field, the message, a field's title and description and the form's own title and description are judged where they ASK for one (paste, enter, provide, share, what is, need ... a secret word within a few words); "Where should the token be stored?" passes. The backend refuses a text answer its own detector recognises.
  - **The core's checks**: known and distinct ids, the kind of each value, required present, text length (4,000 UTF-16 units at most; an agent's own bounds in characters), finite numbers, whole integers, bounds, choice indexes in range, distinct, exactly one for `choice`, pick counts, a light check of `email`, `uri`, `date` and `date-time` (one table for the core and the window: `tests/common/question_formats.json`). The core also re-checks the fields on `ask`; a form it will not ask is `cancelled`. A refusal names a field id and a fixed phrase and repeats no value.
  - **No answer is kept.** The answers travel in the backend's signed call, then the core's queue, then to the agent and the backend's turn post (`question_resolved`). The receipt log holds only the call id, its expiry and, for a refusal, the core's short reason; the turn state file holds ids; the audit line holds the agent's label and the outcome; the poster logs nothing about a question. `acp_answer` is not replayable and is not held with its envelope as a send is.
  - **Window.** A card per question next to the permission bar (`#acp-questions`), English only, `textContent` only, labels tied to controls, required marks, field messages, "Send answer" and "Decline"; a card is kept as long as its question waits, so what is typed survives another question arriving or an answer from the web. It works for a session with no backend. A waiting question is a running turn, so keep-awake and the quit guard already count it. An answer the core refuses (`f0: wrong length`) is shown at its field in plain words (`question-form.ts#coreFailure`).
  - **Posting and rollout.** `question_request`, `question_resolved` and `question_refused` go in a post of their own, in the order queued (after `turn_start`, a request before its end, both before `turn_end`), like checkpoints (`TurnChannel.takeBatch`, `dropRefusedApart`): a backend that refuses a post holding only those events (one that predates them, or will not take one) costs the question's events for that turn and never its output, and the answer the agent got is unchanged. Deploy the backend that knows the events (and `acp_answer`) BEFORE a desktop that posts them; to roll the backend back first, nothing needs switching off, because a refused question post is dropped. The answers the backend gets are masked like a typed prompt; the agent gets them as typed.

## Other addresses of a server

The same server can be reached on an office network, on Tailscale or on NetBird. The person adds those addresses in the local
window; "Find on Tailscale or NetBird" lists the computers there (`apps/desktop/src/device/overlay-peers.ts`: the installed client at a
fixed path, `status --json`, only on that click, shown in that window only).

- **Why the address is not trusted.** `192.168.1.20` is another machine on every other network. A route is used only if it presents a key
  already pinned for the paired address, so before the first connection there are no routes. A wrong key there is no alarm: it is
  expected, and the next address is tried.
- **Why it is chosen per connection.** Leaving the office ends the ssh session (three missed keep-alives, 45 s); the background
  reconnect then chooses again and lands on the tailnet or the paired address. An open connection is not moved to a better route.
- **Why the socket has the server's name.** ssh checks no host key when it joins a master that is already up, and its `%C` token covers
  the dialled address alone. Server B paired at `192.168.1.20` and server A with that address as its office address would share a socket,
  and A's commands would run on B (reproduced in review with OpenSSH 10.6). `ssh-keyscan` does not help: it never checks a signature.
- **Limits on a hostile answer.** The scanner is stopped after 4 s in all; its own `-T` is an idle limit a dribbling server resets.
- **What it costs.** The addresses are probed at once, so dead ones cost one 1.5 s wait together; one that accepts gets 3 s for its keys.
- ssh rewrites an unusual spelling of an IP address (`127.1`) before it looks up the key, which `HostKeyAlias` also avoids.

## `sudo` for coding agents

A coding agent has no terminal, so `sudo` in one of its commands used to fail, and the way round it was to paste the password in
the chat. With the switch on, an agent on this computer starts with a folder in front of its `PATH` whose `sudo` is
`neore-host sudo-run`. That hands its arguments, folder and three standard streams to the app over a private Unix socket. The app
asks the person in the device window and runs `sudo` itself. The agent's command gets the output and the exit code.

- **Why the app runs it.** The first version let the agent's own `sudo` call an askpass program of ours. The agent owns that
  `sudo`'s environment: it could name an askpass script of its own that ran ours and kept what it printed. Now nothing an agent
  chooses is between `sudo` and the password. Do not go back to an askpass program in an agent's environment; the one there
  (`neore-sudo-hint`) only says what to use instead.
- **The two steps.** For each command the app starts `neore-host sudo-exec`: an environment of its own, a session of its own, no
  terminal, and one end of a socket pair as its input. It closes its memory to other programs, says it is ready, gets the password
  over that socket and gives it to `sudo -S -v` through a pipe, which checks it and runs nothing. The app then says go, and the process
  runs `sudo -n <args>` with the caller's folder and streams. This works because `sudo` without a terminal remembers a password for
  the children of one process, and that process is ours. It forgets it at the end (`sudo -k`). A password is kept, or saved for Touch ID,
  only when `sudo` asked for it, which its prompt shows: with `pam_tid` or a ticket for everybody it succeeds without a look at it. One
  is forgotten only when `sudo` says that it is wrong. A wrong one counts twice where `pam_faillock` counts them (measured with sudo
  1.9.15): `sudo` asks again at once, and the end of its input is a failure too. Asking the person while that `sudo` waits would be the way out. A second version asked through an
  askpass program of the app's own `sudo` instead, which had to be recognised by its parents' process ids; nobody has to be now.
- **Who may ask.** A command is taken only from a process that descends from the agent of that session, by the kernel's word
  (`SO_PEERCRED`, `LOCAL_PEERPID`, and the parents of that process). The desktop names the agent's process after the start
  (`sudoSessionStarted`). An id is given to a new process when the old one ends, so `sudo_process.rs#Peer` keeps when the caller
  started (and its `SO_PEERPIDFD` on a Linux from 6.5 on) as soon as it connects, and looks again after its parents. The whole request
  has to be there within 5 s. What stays is the moment between a connection and its `accept`.
- **What the person sees is what runs.** The whole command line as a shell would take it, with every character that does not show
  written out; over 8 KiB it is refused, never cut, and the window has no scrollbar of its own over it. Letters of scripts that join, stack or run from right to left are written out too. `Line::settle` puts the file itself in
  place of a bare name, from the folders only root can change first and then from the caller's `PATH`, and `sudo` gets that: it has nothing
  to look up, whether sudoers has a `secure_path` or not. So `pip3` is macOS's own also where Homebrew's is first in the `PATH`. A line that
  one version of `sudo` or another reads in another way is refused: an option after a variable, a variable after `--`, `--` as the
  value of an option, an option not known here, and a word with a `=` that is no `NAME=value`. sudo 1.9 runs `=./x` as a file and
  sudo-rs `A-b=./x`, which a review found by putting millions of lines through all three parsers. Loosen none of these without that. The folder is the command's own; `sudo -s` shows the shell of the account.
- **What the agent does not set.** The command gets a `PATH` of the system's folders, with the one its program was found in last, and
  no `HOME`, `SHELL`, `USER` or `EDITOR` of the caller (`sudo_client.rs#environment`). `sudo` sets `HOME` to root's then. Otherwise
  `sudo -s` runs the agent's `$SHELL`, `sudo crontab -e` its `$EDITOR`, and on a Mac, whose sudoers keep `HOME`, any `sudo zsh` its
  `~/.zshenv`, as root and with nothing of it on show. The price: a program that `sudo` starts finds no other program of the user's
  own by name, and root's settings, not the user's. A folder counts as the system's by who can change it, not by where the links in it
  lead: an approved root shell that starts one into `/Applications` runs what is there, as with sudo's own `secure_path`. `sudo -e` keeps them: its editor runs as the user, and the window says that the
  agent decides what is written.
- **After a no** the same agent cannot ask again for 10 s, so it cannot ask until somebody gives in.
- **Keeping it.** The app keeps the password when the person ticks that, for one agent process: until it ends, the switch goes off,
  the pairing changes, `sudo` refuses it, or 8 hours pass on either clock. A question goes from the window when its command or agent
  ends. A stopped command gets a TERM through `sudo`, since only root may signal it. That `sudo` passes on no signal sent by a
  process of its own group, so the one that sends it (`sudo -n /bin/kill`) runs in a group of its own (`sudo_client.rs#wait`). Where sudoers allows only commands as
  another user, nothing of ours can stop one that is running.
- **Touch ID** (a Mac only; `engine/sudo_touch_id.rs`, `touch_id.rs`, `packages/device-core-node/src/touch_id.{rs,swift}`; switch
  `sudoTouchId`): the one way a `sudo` password reaches the disk, and a choice of the person's own. [Below](#the-sudo-password-behind-touch-id).
- **What it does not protect from.** A program of the same user that reads the app's memory or replaces the app's own files, which
  could as well read a password typed in a terminal. (The one other program that touches the password gets it only after it refused
  debuggers and core files. On a Linux that lets a user trace their own programs, one that looked in before that still can.) One that changes what an agent itself runs: another agent of this user can write into this one's folder
  of scripts or its project, and what it left there then asks as this agent, without a question while the chat keeps the password.
  And the command itself: it runs as root, a file it names can change between the question and the run, and an approved `sudo sh` or
  `sudo tee` still reads what the agent sends to its input.
- **On record.** Every command is a line in the audit log, also when the kept password was used without a question: the agent, the folder,
  the program and how many arguments it had. Never the arguments, since one can be a password and the log stays.
- **Where it does not work.** Neore's own agent and the commands an agent hands back to the app run in the shell sandbox, where no
  `sudo` can work (`PR_SET_NO_NEW_PRIVS`). An agent on a server would need its question carried over SSH; it is not offered there.
  A command that left its agent (`nohup … &` after its shell ended) is refused. A login shell that sets `PATH` again (macOS's
  `path_helper`) puts the system's `sudo` first: `neore-sudo` is the same program under a name nothing else has. A sudoers file with
  `timestamp_timeout=0` lets no password carry over to the second step: the command is refused with sudo's own words.
  `timestamp_type=global` lets sudo itself remember the password for every program of the user while a command runs; that is the
  administrator's choice and the same in a terminal. A rule that spares one command the password is only seen with `sudo -n`.
- **Tests.** `tests/sudo.rs` goes the whole way with the built host and a stand-in for `sudo`; CI also runs the installed one with a
  throwaway user (`.github/scripts/sudo-prompt-test.sh`). Never point a test at the `sudo` of the computer you work on: a wrong
  password there is logged and can alert its administrator.

### The `sudo` password behind Touch ID

Until this existed, a `sudo` password was in no file. With the switch on (off by default), the person may tick a box while typing it,
and the app saves it, encrypted, once `sudo` accepted it. The next question for a password then has a "Use Touch ID" button. The idea
of a password behind `biometryCurrentSet`, bound to its target, is from [t3-approve](https://github.com/BrennerSpear/t3-approve) (MIT);
its button in a page, its port on the loopback and its sending of passwords to other Macs are not.

- **The order.** The window shows the command, the person clicks, and only then macOS asks for a finger (`prompt_touch_id`, for the prompt
  at the front of the queue and no other). The prompt stays queued meanwhile, so the command stays in view and typing works. The sensor's
  question is taken back when the command ends, the prompt is answered another way, or the password is deleted.
- **The key.** Each saved password has its own P-256 key, made in the Secure Enclave with `biometryCurrentSet` and
  `WhenUnlockedThisDeviceOnly`: no password, watch or later finger in place of the ones set up. The password is AES-GCM under what that key
  and a key used once agree on (HKDF). The binding (user id, hardware id, the app's data folder, the paired device id) is part of the
  key's derivation and of what is authenticated.
- **Only in a signed build.** `readiness` answers "missing" unless the running process has a team's signature, the hardened runtime and
  no entitlement that lets foreign libraries in (`touch_id.swift#isSealedApp`); the switch then says why it stays off. An agent runs as the
  same user. It can start an app without the hardened runtime with a library of its own (`DYLD_INSERT_LIBRARIES`), read the item as
  that app, and ask for the finger itself with no command on show. macOS builds are not signed yet (`.github/workflows/desktop.yml`),
  so **nobody can switch this on before they are**. Do not loosen this for a development build. Nor when the app was started with any switch: with `--remote-debugging-port` a program can
  rewrite the command on show in the real, signed app (`isStartedPlainly`). The packaged app's fuses close Node's own doors (`after-pack.cjs`).
- **The place.** One item in the login keychain (service `dev.neore.sudo`, account: a hash of the data folder), which does not sync. It
  is opened by its place, since any program can make a keychain of its own the default. The keychain gives an item's data only to the app that made it, so another program of the same user needs the person's consent there and
  a finger after it. An item is only ever added, never written into: one that somebody planted would keep its own list of programs.
  Deleting does not read it, since reading can ask the person.
- **The marker.** `sudo-touch-id.json` beside `device.json` says that a saved password may be used and holds a hash that stands for the
  fingerprints. Without it nothing is read, and a start deletes what is left. No reader needs the keychain to show the settings.
- **When it goes.** `Vault::delete`, the one way: either switch off, a pairing (the same device again too), an unpair, "Forget", a refusal by
  `sudo` (also of the copy a chat kept, and where `passwd_tries` is 1), other fingerprints, or a record that cannot be read. It ends the use
  first (the marker and the epoch) and the item after that; "Forget" and a switch that goes off do so even when the settings cannot be saved.
  What was asked under an older epoch neither saves, releases nor deletes. An item the keychain does not delete is told to the person, is not
  used, and is tried again at the next start. A cancel, a wrong finger, a lockout, a closed lid or an Enclave that does not answer deletes nothing.
- **No lock over a question.** macOS can put a dialog of its own before the person in any keychain call, and the app's own thread reads the
  settings. So `state` is never held while the sensor or the keychain is asked, and whoever saves or deletes waits a second at most.
- **Other fingerprints** are noticed when the settings or a question are shown, and at the latest by the key, which then does not work.
- **The key and signing.** A key the keychain itself holds needs an entitlement and so a provisioning profile, which this app has not.
  CryptoKit's wrapped key needs neither: it was tried with an ad-hoc signature, with and without the hardened runtime and
  `apps/desktop/build/entitlements.mac.plist`. The price is that a wrapped key is not tied to this app: whoever has the item can have macOS
  ask for the finger under another name. That is why the item is in the keychain and the build must be signed. `neore-host` links none of
  this and needs nothing.
- **What only a signed build can prove.** That `isSealedApp` says yes to Neore (its rule was tried on other signed apps); that the notarized
  app loads the addon with the Swift parts of macOS under library validation; that macOS names "Neore" in its question; and that the
  keychain knows the app again after an update.
- **What only a finger can prove.** No test gives one. `packages/device-core-node` tests the keychain calls in a keychain of its own,
  the encryption with a real key of the Secure Enclave that wants no finger, and that a key that wants the person refuses without them; the rules around it are tested with a
  stand-in for the sensor. A person has to try once: save, use, cancel, a wrong finger, and add a fingerprint.
- **CryptoKit ends the process** over some damaged wrapped keys instead of throwing, so the record carries a checksum that is looked at first.
- **What it does not protect from.** The same as a password typed here, and someone whose finger is set up on this Mac. A saved copy also is
  something to go for where before there was none: the signature, the keychain and the finger stand before it.

## The headless service

`neore-host run` on a machine that paired itself by code (`src/headless/work.rs`, `client.rs`, `rules.rs`; backend:
`devices/service-http.ts`, `devices/service.ts`; user docs: `docs/devices.mdx`).

**Why it speaks for itself.** A desktop's calls are relayed by its page over the person's session. A headless machine has
no session, only its device secret, so every request is signed with it under a domain of its own (`service`), which no
other route takes and which verifies nothing else. The payload names the device, the operation, the time and a one-time
nonce, and the signature of the document sent beside it (`inner`), so a captured request is worth nothing later, for
another operation or with another document. The secret is never sent. The documents themselves (manifest, progress,
result) are the ones a desktop's page relays and go through the same functions (`storeSignedManifest`,
`recordSignedProgress`, `recordSignedResult`), so there is one set of rules for them. Only a `transport: "headless"`
device is served: a desktop's secret must not open a second way to its calls that skips the page.

**One mutation per request.** Signature, nonce, limit and work commit together on the owner's shard. A revoke that lands
first refuses everything, a replay takes no call, and the nonce comes before the limit so that a replay spends nothing.
The shard is crossed by the same runners as every other host route (`lib/http-shard.ts`), which is what the pairing uses,
so pairing, serving and the chat meet the same row (see issue #1207 for machines paired while they did not).

**Polling, not a held connection.** The machine asks every 2 s while a chat used it in the last two minutes, else every
5 s; the backend says which, so it can be changed without a release. That is inside the 20 s a call waits to be claimed.
`lastSeenAt` is written every 25 s only, because each write re-runs the owner's device list. Each poll writes one nonce row,
kept 21 minutes.

**At most once.** A call is claimed when it is handed over, and handed over again while the machine does not name it as
running: the answer may have been lost. The nonce is on disk before the call runs, so the second copy is refused, and the
machine gives it back saying that it may or may not have run. Without that the chat would wait for the deadline.

**Rules instead of a prompt.** A desktop asks about `shell_run` and `fs_write` every time and never offers "Always allow".
Here the owner's own `neore-host allow`, on the machine, is that answer, given beforehand. Two things stay as they are on a
desktop: the sandbox is always required (there is no rule to go without), and taint lifts every allowance. A device
result is itself outside content (`taintOfTool`), so a chat gets one step with the machine; the tool description tells the
model to ask for everything at once. The rules are read for every call and never cached. A shared folder may not hold, or lie in, the
pairing folder, the program or the service folder: a call that could write one of those could change its own rules. A shell command
is also refused when the pairing folder is not hidden from it: the sandbox hides only the home folder, less its toolchains, and a
file pairing keeps the secret there. Both are compared by their real paths, since a link in the home folder can lead out of it.

**A shared folder is that folder, not its name.** On macOS a command could remove the shared folder and leave a link to a private
one under its name; the next call resolved the stored path again and followed it. Three things close it. The rules store
the folder's device and inode and use it only while the path is real and leads to that very folder (`rules.rs#Folder`); a
later `allow` never resolves an earlier folder anew. The checked paths go to the runner as they are (`host.rs#run_request_owned`).
And no sandboxed command may remove or rename a shared folder itself, or a folder between one and another it lies in
(`sandbox::Policy::pinned`; Landlock refuses it anyway, because the parent is not writable). **The desktop had the
hole too:** a person sees each prompt with the resolved path, but an "Always allow" for reads asks nothing. The pin is in
every policy, so it covers the desktop, its servers and the first-party agent. Where one shared folder lies in another, Landlock cannot pin
the inner one, so `actions.rs#shareable_roots` drops an inner folder that is now a link (`swapped_inside`). The desktop does
not compare inodes: a folder its person moved and linked themselves, outside every shared folder, keeps working there as before.

**No local service acts for a command** (`Policy::isolate_ipc`, only here). On a desktop a person approves each command, and the
prompt says that local services are not isolated. Here nobody does, and a service that starts programs starts
them outside the sandbox (`systemd-run --user`, Docker, `launchctl submit`).
- *Linux:* `seccomp.rs` refuses `socket(AF_UNIX)` with the network on as well, where only `AF_INET`, `AF_INET6` and `AF_NETLINK` are left.
  `socketpair` stays for the connected kinds, which programs use to talk to their children; a datagram end is refused because
  it can be sent to another address. A process of another architecture (32-bit, x32) is ended, and `io_uring` is refused, since each makes
  sockets by another number. A processor without a filter runs no command.
- *macOS:* the profile denies making launchd jobs, talking to launchd, mounting (a mount would stay after the command), opening through LaunchServices, every Mach service but a short list
  (`MACH_SERVICES`), Unix sockets but the name resolver's, and signals to or control of outside processes. The denied program names are not
  enough, because a copy of `launchctl` has another name. CI asks the real launchd (`NEORE_TEST_REAL_LAUNCHD`).
- *What stays:* with `--network`, a service on this machine's own TCP ports is reachable like any other host's.

**Only the owner's own words reach it.** A desktop's person decides on each call, so its tools are offered to any turn of theirs. Here the
turn itself is the asking. Tools are offered and calls created only for a run recorded as `impersonated: false` (an admin acting as the
owner, a browser extension's grant and a run that does not say are refused: `devices/internal.ts#mayRunReach`). And
`computeUnattendedTaint` counts every marked text of a user row (`lib/not-typed-text.ts`, an outside agent's, the app's own), a
document's text, a message fetched from another chat, and folded or handed-over history, whose marks are lost. The desktop keeps
`computeTaint`: there the wider rule would only make a chat that began with a suggestion ask again for every read the
person chose to always allow. What it does not judge is the system prompt: a project's instruction files and skills steer a
turn here as anywhere, so the projects the owner picks for the machine are part of what they trust.

**Told apart: a wrong clock and a removed device.** Both are the same 401, which carries the server's time. More than nine
minutes away it is the clock, and the machine keeps trying; otherwise four refusals in a row end it (exit 3).

**The service files** (`service.rs`). A systemd user unit or a launchd agent of the user, for the absolute path of the program
that installs it; refused in a temporary folder or below one that everybody can write. `NEORE_HOST_DIR` is written out,
because a service manager has not the person's shell variables. An agent file in `~/Library/LaunchAgents` is loaded at the
next login by itself, so it carries `Disabled`, which `launchctl enable` (`--now`) overrides, and an uninstall
disables the label again because that override outlives the file. systemd limits restarts (5 in 10 minutes); launchd cannot, so
`run --service` counts its own starts there (`starts.json`). `--service` also takes the login shell's `PATH`
(`login_path.rs`) and makes endings that a restart cannot change a success. `KillMode=mixed`: systemd's SIGTERM must reach the program
alone, or it would end the command the program is about to finish. `$` is not escaped in `ExecStart`'s program path:
systemd puts no variable there.

**What it logs**: fixed sentences, and for a call its id, tool and outcome. Never a path, an input, an output or an address of a
call. An error before it starts may name the pairing folder.

## MCP servers from other agents' config files

From `apps/desktop/AGENTS.md`, word for word (the sentences that lost a part or all of themselves there):

- A native dialog names every file whole before Rust opens any ("Allow for this session" is only the first accepted one's label; every question still asks).

- **The files of an open thread** (`host-files/index.ts`, `hostLocal.hostFiles`, capability `host-files`) ride the same sender rule: a signed ticket and a relative path only, the core's checks (session open, folder's switch on in the local window) first, one native "Allow for this session" per folder per app run (Cancel sticks until restart), a rate limit, and a local audit line in `files-view.log`; bytes go back in the IPC reply and nowhere else.

## MCP config files of other tools

From `packages/device-core/AGENTS.md`, word for word (the subject that the item keeps as one line of rules):

- The one reader that keeps a command line and variable values is `commands.rs`, for the local window's own review (`engine/mcp_commands.rs`, user-level files only, no scope parameter, a project plan refused): its rows carry the command line and variable NAMES, the values stay in a `Launch` that has no `Serialize` and a `Debug` of counts, and `mcp_commands_add` re-reads every file and refuses unless each hashes as it did at the review, then writes through `set_servers` (the one place the server list changes).
