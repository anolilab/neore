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
- **A background command that waits for the person** (`waitForPerson`, `person-wait.ts`): `threads.inputNeededUntil` holds the time the
  chat's last job ends by, never a flag, so a computer that vanishes leaves no chat asking for good. Set only while a job runs, by the
  owner's own turn; one `input_needed` alert per wait. Every write goes through `setInputNeeded`; `lib/jobs.ts` clears it with the last job
  an agent reads as ended and on Stop, `addMessagesHandler` with the owner's next message (no computer reports a job's end by itself). Readers compare it with the clock (web: `waitOf`).
- **A machine paired by code** (`registerHeadlessDevice`) is found again by
  `pairedByCode`, because the auth route puts the code back after any answer
  that may be lost. Whether a code may still pair lives on the owner's shard
  (`devicePairingRevocations`, written by `revokeDevice`), never on the global
  `deviceCode` row: the two stores do not commit together.
- **Confirmed = signed in** (the owner's pairing alert). A web-paired device is confirmed by its first signed request
  (`recordFirstSignedUse`, `lastSeenAt`), a heartbeat or a manifest. A machine paired by code is confirmed when its code is
  redeemed (`pairedByCode`). A revoke queues the alert of a confirmed, unannounced device; the sweep announces only signed-in
  ones. A new route that verifies a device's signature, and can run before the device has sent a manifest, must record
  the first use: in its mutation through `recordFirstSignedUse`, or, when it verifies in a query, through
  `recordDeviceSignedUse` (the upload route). The result and progress reports do not need to: a call is only created for an
  online device (`lastSeenAt` set), so they never see an unseen one.
- **The one call no chat starts** (`global-instructions.ts`): the rule-file editor's "Import from this computer"
  signs `instructions_list` / `instructions_read` for the caller's own desktop (never a server or a machine paired
  by code), with no thread (`deviceCalls.threadId` is optional for it alone). The request names ids from a fixed
  list; the paths live only in Rust (`device-core/src/global_instructions.rs`), keep the two id lists in step.
  No chat reaches them: `parseManifestTools` drops the two names, `createDeviceCall` refuses them, and Rust refuses
  one whose envelope names a `threadId`.
- **Load warnings** (low memory, low disk, busy processor; `lib/load.ts`): three booleans and nothing measured, signed
  by the Rust core (`load` domain) and sent with the desktop's own heartbeat; a beat that raises none clears them.
  Judged in `apps/desktop/src/device/load.ts`. For the owner's screens only: no agent or model context reads
  `loadWarnings`. A screen shows them through `currentLoadWarnings` (online AND fresh). Servers over SSH and machines
  paired by code send none.
