# ACP — AGENT NOTES

## INVARIANTS

- **Host-run threads** (`backend/lunora/acp/`, `apps/desktop/src/acp/`, acp-agent-host.md) — a coding agent runs on a paired computer and the
  thread is `threads.runner = "host"` (`acp/lib/host-thread.ts`; deliberately
  not a create field, so a client cannot mint one). The desktop MAIN process
  posts the output to `POST /hosts/ingest` (signed with the device secret under
  the `turn` domain, `Rust DeviceCore.signTurn`, which signs nothing but a turn
  post for this device); the page is not in that path, and the backend origin
  is baked in at build time (`NEORE_BACKEND_URL`), never taken from the page.
  Non-obvious: every event takes one `(turnId, seq)` slot and writes one
  `persistentChunks` row (tool, permission and the end of the turn too), because
  `lastSeq` is read off `by_streamId_seq` and never kept as a counter on the
  stream row — a write per post would re-run `getActiveStreamForThread` for
  every viewer. The reaper window moves forward only after half of it is gone
  for the same reason. The device owner comes from the `.global()` `shardRoutes`
  row `device:<id>` (cached per isolate), the signature is checked on the
  owner's shard, and the per-device limit sits AFTER that, inside
  `applyHostEvents`, so a forged post never spends a victim's budget. The
  harness is one database for every shard, so "a post into another user's
  thread is refused" is proved by the explicit owner comparisons in
  `applyHostEvents`, not by shard isolation. A host stream ends through
  `endHostStream` from every path (the host's `turn_end`, the reaper, a revoked
  device, Stop), which sets the status and `hostState: ended` in one write. A pause for a permission writes ONE `tool_approval` inbox row, with no `approvalId` and the title only, and only if it is still open `HOST_PERMISSION_ALERT_GRACE_MS` (30 s) after it began (`raiseHostPermissionAlert`); closing the pause marks that row read; the phone's Approve and Deny for it are built from its key and the first request still pending (`sendPhonePush`, `hostPermissionPushNames`), with no tool, command or target in the alert, and no Approve for a request that runs a command or that the agent called an `execute` tool (`host-channel.ts`); an answer from the phone's alert (`channel: "push-action"`) is refused for a chat locked since (`docs/agents/backend-acp.md`).
  **Files a host reply shows** (acp-agent-host.md §4.8): only a Markdown
  IMAGE in the reply (`![](path)`, never a plain link) is looked at, at the end
  of the turn, by the desktop main process. Rust (`DeviceCore.acpReadMedia`,
  `fs::read_media`) resolves it against the approved folder alone and opens it
  through the same confined walk as `fs_read`; a path out of the folder (`..`,
  absolute, a link out) is refused by the canonicalisation BEFORE any open (the
  test makes the outside files mode 000 to prove it). Type is the file's bytes
  AND its extension agreeing, from a short list with no SVG/HTML/script. The
  upload goes over TUS to `/hosts/uploads` (`acp/upload-http.ts`), each request
  signed in Rust under the `upload` domain (`DeviceCore.signUpload`); the
  ingest's `media` event carries only the upload id, which the INGEST ACTION
  finalizes for the device's owner (`acp/upload.ts#finalizeHostUpload`) and
  stores as `storageKey`/`fileId` itself — a device-sent key is dropped. A
  finalize failure never fails the post (the desktop would stop posting the
  turn); the file is noted as not attached. A finalize deletes the staged
  upload, so its result is remembered per (owner, upload id) in `actionCache`
  and a resend of a post whose answer was lost reuses it (one file row); the
  device's `hosts/ingest` budget is spent BEFORE the finalize
  (`spendHostBudget`, then `applyHostEvents({ budgetSpent })`) so a post that
  would answer 429 never uses an upload up. Device creates have their own
  limit, `hosts/uploads/create`. The core judges a reference's TEXT first
  (`fs::lexically_inside`, no backslash or drive forms in
  `media::is_plain_path`) so agent text cannot make the system resolve a
  network or automounted path. Content-addressed storage makes a
  later edit of the file leave an earlier message alone. The reply's text parts
  carry `providerMetadata.neore.runner = "host"`, which makes the reader skip
  Markdown images (`hostMarkdownComponents`): a remote one would be fetched.
  The size caps and the type list are PROVISIONAL (not measured) — one pair of
  constants, `acp/lib/constants.ts` and `device-core/src/media.rs`, pinned
  equal by `media-limits.test.ts`.
  Host turns write no usage row and charge no credit.
  **File-event hooks** (`apps/desktop/src/acp/hooks/`, acp-agent-host.md §4.10)
  read `.neore/hooks.json` from the approved folder — repository content, so inert until the
  local device window approves that file's SHA-256 (re-read and re-hashed when a hook fires),
  and a hook can only send a prompt to the already-open session. The watcher drops events
  during and shortly after any turn; do not shorten that window or let a hook start a session. `acp_*` device calls have
  their own claim window (60 s) and open-call budget (3 per device); the backend
  queues `acp_cancel` itself (`devices/lib/acp-call.ts`) because
  `createDeviceCall` refuses anything the manifest does not list.
  **A host thread can have several sessions** (harness switch S3): a switch to another host agent ends the thread's session
  and opens the next in the SAME thread, so `sessionOfThread` is the newest by creation and an older one stays as an `ended` row.
  The handoff for the new agent rides the first `acp_send` (`acp/lib/pending-handoff.ts`, derived from the path, no flag), or a prompt typed on the computer (the fork-hold answer's `pendingHandoff`; the post that starts that turn delivers it), never
  the saved message; a switch across the runner makes a new thread linked by a `continuation` relationship. A send to a fork whose start failed (an `ended` session still `awaitingForkResult`) opens a fresh session in the same chat (`acp/lib/fork-reopen.ts`, `webSessionId` kind `reopen`): it comes after the turn and rate-limit guards of `sendToHostFor` (a send answered `turn_running` or `rate_limited` opens and settles nothing), every start refusal is judged first with no writes, a refused `acp_start` takes the new row back, and only then is the old session settled (`settleForkFallback`: divider, handoff, taint copied onto the new row). Gap: a reopened session whose own start fails ends unmarked, so that chat stays ended. The web composer takes a message in an ended session only when `getHostSession` says `canResumeFork` (`lib/sessions.ts#canResumeFork`, the condition `sendToHostFor` reopens on, asked through `resumableFork`); it also needs the session's computer to still exist, belong to the owner, be paired and offer the pair (`forkDeviceUsable`, the first check `reopenFailedFork` makes), so a fork whose computer was removed keeps `awaitingForkResult` but is ended for good. Any other ended session keeps it disabled.
    - **Agent-reported state** (`session_state`, a turn-less post like `session_open`):
        - Usage (`usage_update`) is stored on `acpSessions.agentState` with `agentStateAt`; each field present replaces the stored one, and a usage report without a cost keeps the stored cost.
        - Order: a report with the desktop's `seq` (counted per session in observation order) is dropped when `seq` is not newer than `agentStateSeq`, so a desktop clock ahead cannot let an older report win. A report without `seq` (an older desktop) is dropped when its time is older than `agentStateAt`. The stored time is capped to the server clock. Every accepted report stores its sequence, so a delayed older report is dropped even when a newer one repeated the values; the desktop does not post a report whose values the backend already holds, so the row is written for each change. A refusal whose outcome is unknown (no answer, an expired window, a restart) is recorded as confirmed when a report shows the value it asked for.
        - The desktop coalesces it to one post per session every 2 s (`HostPoster.flushState`).
        - The advertised commands (`available_commands_update`) are stored as `agentState.availableCommands`, replaced whole when present, and compared field by field, in order, to skip an unchanged list. Their bounds are shared between `vAgentCommands` and the desktop's `agent-state.ts`. The GDPR export leaves the list out.
        - A failed post backs off 30 s, unless a fresh report is waiting; a report failed `MAX_STATE_ATTEMPTS` times with nothing newer is dropped.
- **Coding agents on a paired computer** (`backend/lunora/acp/`, `apps/desktop/src/acp/`, acp-agent-host.md) —
  the web and the phone reach them only through signed `acp_*` device calls (`devices/lib/acp-call.ts`), and the
  computer's Rust core refuses an `acp_start` for a pair the user did not approve in its local window, whatever the
  signature. These calls spend NO nonce: a claim is a 30 s lease (`acp/calls.ts` returns a lapsed one to `pending`),
  the same envelope comes back, and the main process's receipt log (`acp/commands.ts`, keyed by the signed call id,
  written BEFORE the command is acted on) makes the second delivery an acknowledgement. The page's relay retries a
  failed claim or completion until the call's deadline, whatever the error. A call's prompt is cleared from `input` and
  `envelope` on every terminal path (`ACP_CLEARED`). Any new way a call can end must go through `onAcpCallEnded`, or its
  turn stays "Sending". `acp_cancel`, `acp_set_config` and `acp_clone` each have their own open-call budget (`devices/lib/acp-call.ts`; a clone's is 1: git can hold a slot for minutes) and a turn's end withdraws its waiting answers (`acp/lib/withdraw.ts`); when the backend ends a turn the desktop did not, the poster stops the agent itself. A refused command keeps a tombstone in the receipt log, so the same envelope is refused again, never run later. A request whose command or target was cut is declined, never allowed, from the web (Rust refuses it too). The numbers they are tuned by were not measured (`acp-s4-throttling.md`).
  **Clone a repository** (`remote.ts#cloneRepository`, `getHostClone`): the web asks the computer a thread runs on to clone an https repository (a private one only if the computer's own git credentials reach it; the backend sends none) into a NEW folder inside the folder already shared with that agent; the share is the consent. The call carries the session's folder id and the parsed address only (`acp/lib/clone-repo.ts`, kept in step with `device-core/src/acp_clone.rs`: four hosts, no credential, port, query or fragment), never a path. A server over SSH is refused (`unpaired`). The status read shows only a phrase from the fixed list the computer signs, never git's output or the input. A clone starts no agent, so `organization-cap.ts` is not checked. Its answer comes when git ends, so a lapsed lease returns it to `pending` like any call, but the window that claimed it may still complete it until another window claims it (`completeDeviceCall`), and it keeps counting against the computer's one clone. **Cancel** (`cancelHostClone`): the stop command (`acp_cancel`) with the clone's call id where a turn's id goes, so no tool or protocol version was added; an app that does not know it finds no such turn, does nothing and the clone ends as it would have, so the web reads the outcome from `getHostClone`, never from the cancel. The computer signs the phrase "the clone was cancelled" (in `CLONE_REASONS`). **Commit and push a chat's files** (`acp/commit.ts`, `apps/desktop/src/acp/commit.ts`): its own signed `acp_commit`, protocol 5, behind the flag `direct-commit-pr`; the computer judges the repository, never the call. Detail: `docs/agents/backend-acp.md`. **A thread in its own worktree** (`acp/lib/worktree.ts`, `openHostSession`): a start asks for one when the project's option is on for the caller (`lib/worktree-option.ts`: the row for a personal project, the member's own `projectWorktrees` entry for an organization's, never the runner default), and every start goes through one function that signs the thread's `worktree` id, or refuses before writing anything for a computer below `MIN_WORKTREE_PROTOCOL`, a server or a machine paired by code; the key is never left out, and every later session of the thread asks again. A commit from such a thread names the worktree (`worktreeId` on `acp_commit`, whenever the session row holds one) and goes only to a computer at `MIN_WORKTREE_COMMIT_PROTOCOL` (7: an older build drops the key and would commit in the shared folder); the computer commits there or refuses, never in the shared folder. **Cleanup**: the computer asks `POST /hosts/worktree-state` (`acp/worktree-state.ts`, its own `worktree_state` signing domain) where a worktree's chat stands and removes it itself 7 days after an archive or delete, only when clean; ids resolve only through this device's own session rows, anything uncertain is `unknown` (never removed on), and a permanent delete leaves a `worktree-gone` claim (`acp/lib/worktree-gone.ts`) because it takes the session rows with it. **Files view ticket** (`acp/files.ts#issueTicket`): ids and times signed under the `files` domain, never a path, name or byte; the owner, lock, impersonation, session and manifest (`filesFolders`, protocol 8) checks are made in the SAME mutation as the signing. **File checkpoints** (`acp/checkpoints.ts`, `acp/lib/checkpoint-rows.ts`): the computer posts one `checkpoint` event per state of a turn (an id, a status, a fixed reason, a count; never a path or a tree id; `after` BEFORE `turn_end`; not agent output); `acp_restore` goes only to the desktop app itself at `MIN_CHECKPOINT_PROTOCOL` (the one switch; the backend reads no flag) and never while a turn, a commit or a restore is open. A dry run's list of paths sits only in its call's output: read by the query `getRestorePlan`, blanked by `acknowledgeRestorePlan` and ten minutes after the answer at the latest (`clearRestorePlan`), never kept when the call did not complete cleanly or its thread is gone (an apply keeps only its phrase and counts); never make it a mutation's result (the runtime keeps those for a day). Detail: `docs/agents/backend-acp.md`. **An agent signed out on the computer** (`acp/ingest.ts#applyStartFailure`, event `start_failed`, `acpSessions.startFailure`): the desktop posts the fixed code turn-less (never the agent's words) when a start fails on `AgentSignedOutError`, like `worktree_failed`; the session ends as a start that never opened. `getHostSession.signedOut` is `sign_in` for the owner, `locked` for a locked chat, and absent otherwise; a participant's read is `null`, which the composer words as "not available". No call kind, no flow, no protocol gate: an older desktop posts nothing and the session ends as before, a backend that does not know the event answers 400, which the desktop treats as a refusal and drops the report (deploy the backend first).
  **An organization's cap**: an agent on a computer approves its own tools, so it runs for an organization only at the `auto` cap and
  only while the owner is still a member. Every way one is started or sent a turn (a start, `/hosts/send`, a switch to a computer,
  `/clear`, the pull-request guide, a worker) checks `acp/lib/organization-cap.ts` with the thread's own organization first, then
  its `capOrganizationId` (a temporary chat, or a chat saved from one), which a switch carries on, else the caller's verified one. A start files the thread under its project's organization when the project has one, so a start from another space cannot lift that organization's cap; with no such project it files under the caller's organization.
  **Project runner default** (`acp/lib/project-runner.ts`): a start given a `projectId` files the thread under that project (only one the caller may write to)
  and records the computer, agent and folder id there: on the project row for a personal project, on the starter's own `userSettings.projectRunnerDefaults`
  for an organization project, so no member reads another's; a personal project's row only for its owner's sessions. It is recorded when the agent opens, in a mutation of its own the open schedules onto the device owner's shard (`ingest.ts#recordOpenedRunner`, so a failed record never rolls the open back; it carries the open's `lastEventAt`, so a session closed before it runs still records), for the project
  the thread is in then, stamped with the thread's start time and id: an older thread's session (a switch, `/clear`) never replaces a newer thread's runner, and of two started in one millisecond the greater id wins (`runnerReplaces`).
  A start and `getProjectRunnerDefault` read the project, the membership and the device from the primary, as they decide the cap, the start and who may read the default. `getProjectRunnerDefault` returns it only while the device still offers the pair and its project scope admits the project; a
  start refuses a computer kept out of the project (one with no project too, on a computer limited to some), marked `HOST_START_OUT_OF_SCOPE` (`isOutOfScopeStart`) so a caller never reports it as busy; a retry is judged by the project its claim recorded, read once, whichever computer it names. A project moved out of an organization keeps `organizationId: ""`: read it with `||`, never `??`.
  A move between spaces EMPTIES the runner ids (`""`, read as none) in a patch, never removes them (that replaces the row from a stale read); the runner write is a `patchIf` on the organization, move stamp, owner and runner stamp it read, retried from the row as it stands while the project is still personal, has not moved since the thread started (strictly after, as `entryApplies`) and nothing newer is recorded. A session open saves an organization default only for a current member (primary).
  At the cap of `projectRunnerDefaults`, entries are ordered by their thread's start (`threadAt`, none first), not by write; only the oldest `ENTRIES_CHECKED_AT_CAP` projects are read (each row is charged whole), and of those the entries that can never be returned again go before a live one; a moved project's
  settings entries are left on each person's shard, and `organizationChangedAt` retires those from threads started before the move or in its millisecond (strictly after, `entryApplies`); the project is read again just before the settings write, and a move in between saves nothing. The export carries a personal runner on its owned-project entry (`projects/gdpr.ts`).
- **Usage-limit stop** (`apps/desktop/src/acp/usage-limit.ts`, `lib/usage-limit.ts`, `usage-limit-offer.ts`): told by ACP's `-32003`, never by message text; the desktop keeps the session and posts `turn_end` `failed` plus `usageLimit { resetAt? }` (a field, so older backends drop it and older desktops send none). The reply keeps it in `providerMetadata.neore.usageLimit`; the switch and re-run offer is derived from saved rows, and nothing switches or sends by itself. A re-run sends that one prompt under the offer's id (never through the queue) and the desktop holds what is queued behind a limit stop.
- **Fork hold and reservation** (`acp/fork-hold.ts`, `acp/lib/fork-reservation.ts`): a prompt typed on the computer or fired by a hook asks the backend first and fails closed; a clear answer reserves the source chat until it is released. Detail: `docs/agents/backend-acp.md`.
- **Account guidance for the agent** (`acp/lib/host-context.ts`, sent by `/hosts/send` through `host-context-send.ts`): own skills and the project's rule files, composed in the backend; the session digest is set at the first agent event, never at `turn_start`. Rules: `docs/agents/acp-context.md`.
