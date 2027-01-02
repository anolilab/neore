# DEVICES — AGENT NOTES

## INVARIANTS

- **Chat status** comes from the device too: Rust emits a SIGNED
  `neore:device:progress` report (domain `progress`: `prompting` when the
  approval window shows the call, `running` before it runs) that the relay
  forwards to `reportDeviceCallProgress` — forward-only on a `claimed` call,
  display only, it can never finish one. The chat's device row
  (`features/devices/components/device-tool-call.tsx`, picked by the
  `device_<tag>__<tool>` runtime name, `@neore/chat-ui/utils/device-tool-name`)
  subscribes to `getDeviceCallByToolCall` ONLY while the tool part is in
  flight (or left a command in the background); a finished call reads its outcome from the tool output's `status`.
- **Background commands** (`lib/jobs.ts`): a signed result's `job` sets `deviceCalls.jobId`/`jobExpiresAt` (0 once ended). A person's Stop of a
  run (`stopActiveForThread`) signs `shell_job_stop {all}` for each computer with a job or an open `shell_run`; a computer is asked only if its
  manifest advertises that tool. These stops skip the open-call budget (`usesActionBudget`); `all` is refused from a model. A job is forgotten only
  when a stop or read succeeds and says it ended, or answers `NO_SUCH_JOB_ERROR`. Every device envelope says `shellJobs: true`.
- **A command that wakes its chat** (`shell_run` `wake`; `wake.ts`, `lib/wake.ts`): `shellWake` is signed only for `impersonated === false`, a computer whose `shell_run` takes `wake`
  and a chat `wakePayer` says a turn could run in (asked again at the end); ≤ 2 a chat (`jobWake`). The computer's signed `job_end` report claims and charges ONE headless reply with
  `tools: "none"`, so nothing chains. The output waits on the call (`wakeEnd`), never in a job's arguments (request logs keep those). The prompt is marked `commandOutput`: `computeTaint`
  counts it, and the chat draws it as a row with no edit (`chat-ui` `utils/command-report.ts`). `wakeLeaseUntil` holds the chat (`agent/wake-lease.ts#wakeLeaseHeld` asks it, and the pull request watch's lease too). Whatever stops the command
  clears `jobWake`; a deleted or trashed chat calls `stopWakeJobs`. No wake while a goal is at work; a reply, a waiting request or a goal (`isChatBusy`) is asked at the report and again
  before the model, and so is `wakePayer` (a pause or a cap set since the claim). `serversToKeep` confirms a waking command until its report can no longer come (`wakeReportDeadlineMs`),
  not for its own limit: the computer's timers stop in sleep, and it enforces the limit itself. A report that cannot come is told by `expireCommandWake`; one a slept computer sends after it is dropped. Public links and snapshots drop the report. Deploy the backend before a desktop that reports.
- **A background command that waits for the person** (`waitForPerson`, `person-wait.ts`): `threads.inputNeededUntil` holds the time the
  chat's last job ends by, never a flag, so a computer that vanishes leaves no chat asking for good. Set only while a job runs, by the
  owner's own turn; one `input_needed` alert per wait. Every write goes through `setInputNeeded`; `lib/jobs.ts` clears it with the last job
  an agent reads as ended and on Stop, `addMessagesHandler` with the owner's next message (only a waking command's end is reported, and clears it). Readers compare it with the clock (web: `waitOf`).
- **A machine paired by code** (`registerHeadlessDevice`) is found again by
  `pairedByCode`, because the auth route puts the code back after any answer
  that may be lost. Whether a code may still pair lives on the owner's shard
  (`devicePairingRevocations`, written by `revokeDevice`), never on the global
  `deviceCode` row: the two stores do not commit together.
- **A removed computer is told so with proof** (`lib/removal-notice.ts`): `removeDevice` signs `{ v, kind: "removed", deviceId, removedAt }` with the device's own
  secret, under the domain `removed`, before it deletes the secret, and `/hosts/ingest` answers its next post 401 `{ error: "device_removed", payload, signature }`.
  Sign nothing else in that domain, and give the notice out only while no device row stands. Reasoning: `docs/agents/backend-acp.md`, "A computer that was removed".
- **That machine speaks for itself** (`service-http.ts`, `service.ts`; `POST /hosts/service`, off unless `HEADLESS_HOST_SERVICE`):
  signed under the `service` domain with a one-time nonce, the signature first in a query, then ONE mutation per request (signature again, nonce,
  limit, the work), and only for
  `transport: "headless"`. Every refusal is the same 401, which carries our time. What it hands over goes through the same functions as the page's relay
  (`storeSignedManifest`, `recordSignedProgress`, `recordSignedResult`, `failRefusedCall`): change a rule there, not in one caller. A claimed
  call it does not name as running is handed out again; its own nonce on disk keeps that at most once. Nobody is asked there: the tool
  description says so (`unattended`), it is offered and called only in a run recorded as `impersonated: false` (absent refuses;
  `internal.ts#mayRunReach`), and its calls take `computeUnattendedTaint`: anything the owner did not type taints. Reasoning: `docs/agents/device-core.md`, "The headless service".
- **A device's name is in every tool description of it** (`chat/lib/device-tools.ts`): `registerDevice` and `renameDevice` refuse a sign-in `callerSessionNotOwn` rejects (the extension pairs only its own browser, `own-browser.ts`).
- **Confirmed = signed in** (the owner's pairing alert). A web-paired device is confirmed by its first signed request
  (`recordFirstSignedUse`, `lastSeenAt`), a heartbeat or a manifest. A machine paired by code is confirmed when its code is
  redeemed (`pairedByCode`). A revoke queues the alert of a confirmed, unannounced device; the sweep announces only signed-in
  ones. A new route that verifies a device's signature, and can run before the device has sent a manifest, must record
  the first use: in its mutation through `recordFirstSignedUse`, or, when it verifies in a query, through
  `recordDeviceSignedUse` (the upload route). The result and progress reports do not need to: a call is only created for an
  online device (`lastSeenAt` set), so they never see an unseen one.
- **The calls no chat starts** (`lib/settings-call.ts`): a click in the settings starts them, and `isSettingsTool` keeps them out of manifests, chats and
  an impersonating admin's view. A new one goes through that file. `computer-skills.ts` lists and reads the skills in the person's home folder; what is
  imported is saved by `skills/computer-copies.ts`, which remembers place, fingerprint and revision on the owner's `userSkills` row.
- **Agents that may be started while nobody is there** (`unattended`, read through `lib/state.ts#unattendedSwitchOf`; reasoning: `docs/agents/unattended-runs.md`): the pairs the signed manifest names, with the id of
  each switch-on. Only the computer's window turns one on; `switchOffUnattended` is the web's one say, for the switch-on it saw. What a computer signs of a pair it does not offer is read as off.
- **Instruction files** (`global-instructions.ts`): the rule-file editor's "Import from this computer"
  signs `instructions_list` / `instructions_read` for the caller's own desktop (never a server or a machine paired
  by code), with no thread (`deviceCalls.threadId` is optional for it alone). The request names ids from a fixed
  list; the paths live only in Rust (`device-core/src/global_instructions.rs`), keep the two id lists in step.
  No chat reaches them: `parseManifestTools` drops the two names, `createDeviceCall` refuses them, and Rust refuses
  one whose envelope names a `threadId`.
- **Load warnings** (low memory, low disk, busy processor; `lib/load.ts`): three booleans, signed by the Rust core (`load`
  domain) and sent with the desktop's own heartbeat; a beat that raises none clears them. Beside a memory or processor
  warning the report may name the one coding agent session that uses the most (id, agent name, MiB or percent): any live
  session for memory, one with a running turn for the processor, and only above a share worth naming. `lib/load-agents.ts`
  keeps its chat (never the session id) and the start of the measured turn's id, and offers a Stop only for that turn.
  Nothing else measured leaves the computer by itself; what a Diagnostics page asks for is the next item. Judged in
  `apps/desktop/src/device/{load,load-agents}.ts`. For the owner's screens only: no agent or model context reads
  `loadWarnings`. A screen shows them through `currentLoadWarnings` (online AND fresh). Servers over SSH and machines
  paired by code send none.
- **What the agents use, on another device** (`usage.ts`, `lib/usage-end.ts`; calls `acp_usage_read`, `acp_usage_stop`, protocol 21, `MIN_USAGE_PROTOCOL`): only while the
  owner has a Diagnostics page open, which asks every few seconds; their own desktop only, never under impersonation, no thread. The answer holds names of programs, figures,
  pids and session ids, never a path or an argument (`device-core/src/acp_usage.rs`). It is never the call's `output`: it waits in `deviceUsageAnswers` for the page, which reads it
  by a QUERY (the runtime keeps a mutation's result for a day) and drops it, and a job deletes it after 60 s. The table is out of the export, `AUDIT_TABLES` and every log; a change log
  (`.cdc()`) would keep it, so none may be turned on without leaving this table out. A read's `deviceCalls` row goes with its end; a Stop's stays, as the list of what was done.
  A Stop names a session id, never a pid. Reasoning: `docs/agents/desktop-usage.md`.
- **Sign-in from another device** (`auth.ts`, `lib/auth-end.ts`, `lib/auth-document.ts`; calls `acp_auth_status`, `acp_auth_start`, `acp_auth_step`, protocol 11, `MIN_AUTH_PROTOCOL`): the owner's own desktop only (never a server or a machine paired by code), never under impersonation, only while the computer's signed `acpSignIn` switch is on (`devices.acpRemoteSignIn`, set only in its local window) and the agent is among its `acpOffers`. A call has NO thread (`createAcpCall` takes none only for these kinds), names an agent key, a method id and an attempt id, and has its own open-call budget (`MAX_OPEN_ACP_AUTH_CALLS_PER_DEVICE`, 2). The computer's answer is a closed document (`parseAuthDocument` mirrors `device-core/src/acp_auth.rs`; anything else reads as no answer). **It is never kept as the call's `output`**: `completeDeviceCall` skips it for these tools, `onAcpCallEnded` hands it to `onAuthCallEnded`, which writes the state to the `agentSignIns` row and `devices.agentAuth` (state and methods only). The `https` link and the agent's own words beside it live in the row ONLY while `state` is `waiting` and are cleared by every end (a terminal answer, a failed or expired call, the reaper `sweepAgentSignIns`, `revokeDevice`, the erasure); the export holds neither.
- **Sign-in from another device, continued** — `agentSignIns` stays out of `AUDIT_TABLES`, and no log line, error or reason holds a field of the document: a reason is one of the fixed words. A late answer (another attempt, an older `revision`, a finished row, or a Check asked before the one `devices.agentAuth[].checkedAt` holds) changes nothing; one sign-in runs per computer, and a start deletes that agent's earlier rows, so an answer finds one row. The waits are the backend's (`chainAgentSignInWait`, scheduled by a start or wait that ends non-terminal); a cancel never schedules one. Never relay a pasted code: there is no such field. Reasoning: `docs/agents/desktop-agent-sign-in.md`.
- **Browser tools** (`kind: "browser"`): the one kind whose envelope carries `agentId` and `agentName` (`createDeviceCall`), taken from the
  thread's agent and only when that agent is the device owner's own: they choose the browser profile, so never take either from a request.
- **The person's own browser** (`own-browser.ts`, `lib/extension.ts`; `transport: "extension"`; threat model, read it first: `docs/agents/extension-agent-browser.md`): the Neore extension as a device. Behind the flag `agent-own-browser`, asked when it pairs and again for every run that would be offered it (`chat/lib/device-tools.ts`, only for a person who has one). `storeSignedManifest` keeps its three browser tools and drops everything else it signs. A run not known to be the person's own (`impersonated !== false`) is tainted, so the browser asks before every call. Consent per site is the extension's alone: never store, send or change it here.
- **Simulator tools** (`kind: "simulator"`, `lib/simulator-output.ts`): their signed output is JSON with words and a small JPEG, and only that is taken
  for a picture. `chat/lib/device-tools.ts` puts it in the browser tool's `screenshot` fields, so it is stored as a chat file, signed for its owner and hidden
  in a snapshot as that one is (`agent/tool-output-media.ts`: always stored, never kept in a row), and takes it out of the `deviceCalls` row once the run has it; the call does it by itself ten minutes after the result
  (`dropDeviceCallPicture`), for a run that died. A new kind of tool is refused by an older backend with the whole manifest: `NEWER_TOOL_KINDS` in the web app.
