# ACP — AGENT NOTES

## INVARIANTS

- **Host-run threads** (`backend/lunora/acp/`, `apps/desktop/src/acp/`,
  acp-agent-host.md) — a coding agent runs on a paired computer and the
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
  device, Stop), which sets the status and `hostState: ended` in one write.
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
  The handoff for the new agent rides the first `acp_send` (`acp/lib/pending-handoff.ts`, derived from the path, no flag), never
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
  turn stays "Sending". `acp_cancel` and `acp_set_config` each have their own open-call budget (`devices/lib/acp-call.ts`) and a turn's end withdraws its waiting answers (`acp/lib/withdraw.ts`); when the backend ends a turn the desktop did not, the poster stops the agent itself. A refused command keeps a tombstone in the receipt log, so the same envelope is refused again, never run later. A request whose command or target was cut is declined, never allowed, from the web (Rust refuses it too). The numbers they are tuned by were not measured (`acp-s4-throttling.md`).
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
- **Fork hold on a prompt typed on the computer** (`acp/fork-hold.ts`, `POST /hosts/fork-hold`; desktop `HostPoster.forkHold`, `AcpManager.sendLocal`): a turn sent from the app waits on `hasUndecidedFork` (`sendToHostFor`, answered `fork_pending`), and so does one typed in the computer's window or fired by a hook: the desktop asks first, signed like a turn post, and refuses on `pending: true` or on any answer that is not a 200 saying `pending: false` (fail closed). A prompt the backend already accepted (`acp_send`, `EarlySends`) is never asked about, or its turn would stay "Sending". The question is answered from the session THIS device reported (never a thread id the device names) with the owner comparisons in `checkForkHold`; a session with no backend chat yet answers clear. A turn the local agent took before the fork's `acp_start` arrives (the backend had not heard of it when it checked the source) is caught on the desktop: a fork whose source session is `busy` here asks the agent for no `session/fork` and opens fresh as `fork_failed` (`AcpManager.sourceTakingTurn`), so the usual fallback hands it the copied history. A file-event hook's trigger that the hold refuses (`ForkHeldError`, never read off the message) is kept and asked again every 5 s by `HookRunner`, as the hook the approved file has then; it is dropped when a turn starts, the session ends, the agent is not idle, the file changes or its approval is revoked, and after 2 minutes. `hasUndecidedFork` reads at most `PENDING_FORKS_MAX_PAGES` pages and clears the stale marks in them; when marks are still left past that bound it answers pending (fail closed), so every prompt drains another batch and a live fork behind many stale ones is never passed over. A fork trashed after the computer claimed its `acp_start` keeps its source mark (`endSessionRow`, `forkStartStillLive`) until that start lapses, so neither the trash nor an undo releases the source while the agent may still fork it. A clear answer is a snapshot, so it also RESERVES the source chat (`acp/lib/fork-reservation.ts`: an `idempotencyClaims` row, scope `fork-hold`, 30 s lease `FORK_RESERVATION_TTL_MS`, the bound on a computer that died before releasing): the answer carries a `reservationId`, `beginHostFork` and, in the transaction that queues the fork's session, `openHostFork` refuse a fork of that chat while one is live ("A prompt is being sent…", a retryable `CONFLICT`), and the desktop gives it back with a signed `check: "fork_release"` to the same route once the prompt is handed to the agent or refused (`sendLocal`'s `finally`; a lost release only costs the lease). While the turn's start post is still retrying, the desktop extends it with `check: "fork_renew"` (answered `{ renewed }`; `renewForkHold` extends only a reservation that is still live, never one released or lapsed, so `renewed: false` ends the renewals) about every 20 s, for at most 2 minutes from the turn (the desktop's bound, none on the backend). A reply edited in place keeps its id and `messages` has no edit marker, so `openHostFork` refuses when `threads.summaryEpoch` (moved by `editAssistantReply`, whichever reply) differs from the count taken in `beginHostFork`, or when `threads.messageContentRevision` (moved by `updateMessage` in its own transaction whenever a message's content, status, error or files change, so an edit of an EARLIER copied message between two copy batches is seen) differs from the one taken in `beginHostFork`, or when a digest of the last settled message (`forkReplyStamp`, taken before the copy) differs. A fork's new chat is named on a `host-fork-child` record by `beginHostFork` (dropped in `openHostFork`'s transaction); when the attempt's claim lapsed and the chat has no session, the next fork of that chat (`forkHostThreadRun`) or `sweepAbandonedHostForks` takes the chat back with its link (`reapAbandonedHostFork`; the record is forgotten only once `isForkChildGone` sees no thread row and no link, since `discardNewThread` can return after only scheduling further pages, so a session-less chat marked `deletingAt` is judged for taking back again, a trashed one is not), and one with a session is kept. The sweep reads `FORK_CHILD_BATCH` records a pass, on from a cursor (`host-fork-sweep` claim, the last key looked at, dropped at the end so the walk wraps), and passes over a record whose attempt still holds its claim without ending the walk. Not closed: a turn that already finished here whose posts have not landed.
