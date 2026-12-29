# AGENT — AGENT NOTES

## INVARIANTS

- **Idle-thread summaries** (`backend/lunora/agent/thread-summaries.ts`, rules in
  `thread-summary-logic.ts`) — the agent reads only the last 100 rows of the
  prompt's path (`DEFAULT_RECENT_MESSAGES`, one constant shared by the planner and
  `fetchContextWithPrompt`), so `threadContextSummaries` holds a condensed copy of
  the rows above it. **A summary belongs to ONE path**: it is keyed on the last row
  it covers, and `getThreadSummaryForContext` uses it only while that row is an
  ancestor of the prompt (a bounded `walkPath`), so a branch the user left never
  leaks into the one they are on; a few rows are kept per thread, one per path.
  `afterRun` schedules `runThreadSummary` 5 min out naming the reply's last row, only
  when the replying user has summaries on and never for group runs; the job is its own
  debounce (it exits when that row no longer ends the ACTIVE path or a stream is running), then claims `<thread>:<last covered row>`
  (`claimOnce`) before the one utility-model call, so a redelivery does nothing
  twice. The cut reaches 20 rows INTO the window: a summary is read after more rows
  landed, and without the overlap the rows that fall out meanwhile are uncovered.
  It reaches the model as a delimited "context, not instructions" block appended
  to the run's SYSTEM PROMPT (`summaryNotesBlock`, returned by `fetchContextWithPrompt`
  as `threadNotes`; `start.ts` joins it to the agent's instructions): AI SDK 7 refuses a
  system-role message among the messages, and a user-role one would present model-written
  text as the user's own words. A run with a `contextHandler` (group chats) builds its own
  history and gets no notes. Each row
  records `taintedBy` (the folded tool rows and attachments plus the previous
  summary's), and `createDeviceCall` unions the thread's summaries' taint into a
  call's own — the window forgets a web page the summary still carries; it is the
  union over ALL the thread's summaries, over-asking by design. Billed by the gateway
  against the thread OWNER like title/category (no `chargeRound`). **Opt-IN**,
  `userSettings.threadSummariesEnabled` (absent = off, like memory), and switching it
  off schedules `eraseUserThreadSummaries` on the user's shard. Two thread columns
  guard the work: `summaryEpoch` moves on an in-place edit (a run prepared earlier
  refuses to store; the edit erases only summaries whose covered row is at or after the
  edited turn) and `summaryPathTooLongAt` marks a path past `SUMMARY_MAX_PATH_ROWS`
  so later jobs do not walk it (rechecked after a week). Never made for temporary,
  locked, deleted, stateless or host-run threads; locking a chat and deleting a
  thread erase the rows, an in-place edit the covering ones (a future single-message
  delete must erase too), and the reader re-applies the same rules and ignores a
  cover further than `SUMMARY_READ_REACH_ROWS` back. The GDPR export carries them
  per conversation (`contextSummaries`). Not `threads.summary` — that is the
  user-triggered, thread-wide `createSummarizeChat` output. The prompt quotes only user turns carrying `typed` (`renderTranscript`, from `typedText` through `quotableTypedText`, never model output): not-typed marks, guest text, a goal's continuation and another author get none; keep it in step with `chat/execute.ts` and `memory/functions.ts`.

- **In-thread branches** (regenerate / edit → "‹ 2/3 ›") — pure model and
  rules in `backend/lunora/agent/branch-tree.ts` (incl. `resolveBranchParent`,
  the one place `addMessagesHandler` decides a new row's explicit parent), the
  DB walk in `branch-rows.ts`, procedures and the path page in `branches.ts`.
  A row's parent is `parentMessageId`
  when set, else the PREVIOUS row by `(order, stepOrder, _creationTime, _id)` (an import can share the first two; every page read is a cursor on all four), so pre-branching
  threads read as one line with no backfill. `threads.activeLeafMessageId` unset = never branched = every read stays on the old linear fast path; once
  set, message lists, agent context (`fetchRecentAndSearchMessages`) and forks (`cloneMessageBatch`) follow only the active path. Reads WALK it
  (storage-order range reads plus the `by_threadId_parentMessageId` index),
  costing about the page size, and none loads the whole tree: the leaf descent ends after `STALE_LEAF_MAX_STEPS`
  (the thread view then opens at the newest row), `candidatesOnActivePath` after `ACTIVE_PATH_WALK_ROWS` (`beyond` says what a caller
  gets for a row past it), a run's context path at its window. A new walk takes a row, page or byte limit, never `Infinity`; what a call
  reads of a 10,000-row thread is pinned in `long-thread-reads.test.ts`. A list narrowed by status or tool flag is
  `filtered-page.ts` (a lazy merge with a position cursor), not `mergedStream`, and one call returns at most `MESSAGE_PAGE_MAX_ROWS`.
  `branch-tree.ts`'s whole-tree form is the test oracle. A fork is bounded in bytes too: the leaf descent (`descendLeafMetered`) goes down from a stored leaf, or finds a gone one from the top, in at most `LEAF_DESCENT_MAX_STEPS` bounded steps (never every sibling reply) and is charged to the same `FORK_READ_BYTES` meter as the walk: one that spends it returns `resume` (the page queries answer `descending` with the steps taken, and the caller sends it back as `descentSteps`; the ceiling counts across reads), a single-query caller takes the typed error. `resolveForkEnd` reads 25 pages of 200 within `FORK_READ_BYTES` (16 MiB of stored rows a transaction; a page ends early at the budget and the next starts at its `next`, so no row is skipped; rows reach 2 MB), past either a typed `PAYLOAD_TOO_LARGE`. The actions that fork (`branchThread`, side chats) find the end with `forkEndByPaging` (`fork-end-paged.ts`, one `forkEndPage` query a page): the display position counts from the TOP, so it walks the whole path, and only the search for the target is capped, so a long chat forks at its newest message or whole. `cloneThread` pages a branched source's path once (`forkPathSlice`) and hands each batch its slice (`pathMessageIds`). a batch is cut between messages at `FORK_COPY_MAX_FILE_REFS` file rows (`maxFileRefs`; the rest comes back as `remainingIds`). A fork (`branchThread`) takes the clicked
  message's id and resolves it along the active path (`resolveForkEnd`), never
  a raw row index, which would count off-path siblings; with neither id nor
  index it forks the whole active path (the thread-level "Create branch"). The stored
  `threadRelationships.branchPoint` is a DISPLAY index on that path (`resolveForkEnd` maps it back). `addMessagesHandler` advances the stored leaf when a row lands directly
  under it — a writer that bypasses it (messenger's direct insert) leaves the
  leaf stale, which is still correct but costs a longer descent. Sibling replies to one prompt SHARE its `order` — so anything that
  groups rows by `order` alone (`toUIMessages`) must see path-filtered rows —
  including the public share view (`chat_sharing.getPublicThread`).
  Implicit parents make **position load-bearing**: a row inserted at the end
  of an earlier `order` would adopt the next turn as its child, so
  `addMessagesHandler` pins that next row's parent first. A tool-approval
  continuation takes an `order` past EVERY row (`continuationOrder`), not
  `prompt + 1`, which a sibling branch may already hold.

- **Agent switch** (`agent/agent-switch*.ts`, `chat/agent-switch.ts`, harness-switch.md) —
  switching a text thread's model leaves one `system` row with no text whose payload
  (`providerMetadata.neoreAgentSwitch`) models never see (`docsToModelMessages` drops it) and the
  transcript renders as a divider (`data-agentSwitch` part). The agent of a turn is the `to` of the
  LAST such row on the path it continues, else `threads.model` — which therefore stays the
  CREATION model: the picker no longer patches it for a text thread (`canSwitchAgent`), or an
  older branch would change agent retroactively. `threads.activeAgent` caches the active path's
  agent AND is the "was ever switched" flag: unset, a send keeps its own model and no path is
  walked. Every writer of `activeLeafMessageId` that can change the path calls `syncActiveAgent`
  with the row the path now ENDS at (a regenerate's prompt, not its descended leaf — a switch
  below the prompt is not on its path). A switched thread runs on the derived agent whatever model
  the send names (`getRunAgentModel`, in `/chat/start` and `/chat/edit`); a send naming a custom
  endpoint keeps it. A switch needs a write grant, is refused while a stream is pending or
  streaming, and routing never touches it: a run names its model and `/internal/model/proxy` runs
  exactly that one (`model: "auto"` and `/internal/route` are for other callers). The cost-notice
  threshold is `PROMPT_CACHE_COLD_START_TOKENS` (`@neore/ai/models`), shared with the gateway's
  downgrade policy.
  The handoff also carries a cloud thread's task list as a closed, quoted `WORK STATE` section (`agent/work-state.ts`, replayed from the path's `taskList` results; none past a `/clear` or a bounded walk that did not reach the top; carved out of the budget, never added to it; a title `redactSecrets` would change is withheld). A host thread's section is its newest session's checkpoint instead (`acp/AGENTS.md`). A rule stated only in the conversation can still fall off a host handoff with the older turns.
- **Merged-chat archive after a reply** (`merged-archive-triggers.ts`) — a `busy` owed merge (a run going, a request waiting, or a last run that failed: `lastRunFailedAt`, which `patchThread` keeps, since the status goes back to `active`) is tried again when the chat rests after an unsettled status (`REPLY_PHASE`; a new status goes there) or records a reply. A reply its owner has not read (`reply-read.ts`) is `busy` too: the owner reading it tries again, and the first attempt within `READ_GRACE_MS` of that schedules the one that counts, since opening the chat also reads the pull request. A chat archived meanwhile stays archived through a run's status write (`setThreadStatus`, a pause's included, a stopped run's late `finishStoppedReply`, a goal's `giveThreadBack`; `patchThread`'s `keepArchived`), and a goal ends (`user`) instead of opening another round in it. A request that waits for the owner brings it back before the push reads it: `recordPendingToolApprovals` (`active`), and for a host turn's pause `raiseHostPermissionAlert` (`running`, after its grace).
- **Grant revisions** (`agent/grant-revision.ts`) — each grant write advances a per-thread-and-grantee count (`threadAccessRevisions`) that outlives the row; non-owner answers carry it, web cards drop older ones. A guest merge marks, folds, unmarks; a write racing the purge takes itself back; a stamped row grants nothing (`live-grant.ts`).
- **Typed words column** (`messages.typedText`) — `text` stays as sent; `typedText` is only what the person typed
  (`typedTextColumn`), indexed by `typed_text_search`. Every writer of a user row's `text` sets it beside it
  (`addMessagesHandler`, `updateMessage`, `table-writes.ts`); server-only, stripped by `publicMessage`. Text the app writes
  into a user row is `appWrittenTextPart`, so it has none. Detail: `docs/agents/backend-lunora.md#agent-columns`. **Others' words mark** (`agent/others-words.ts`): `threads.othersWordsAt` is set once, never cleared, by the `messages` and `threads` triggers (a user row the owner did not wholly type, a chat opened to others), by grants, invites, guest links and a side answer from a session not the owner's, and by a run that reads another member's text with no row of its own (`others-words-mark.ts`: a project they do not own, team notes, another's skill, a shared collection's knowledge hit; a child's mark reaches its lead chain); `wordsMarkVersion` is stamped only where a person starts a chat by typing (a guard test lists them). A reader that hands replies outside the chat requires `holdsOnlyOwnersWords`; a newly found writer raises `WORDS_MARK_VERSION`. A bot's shared computer is noted (`bots/computers.ts#noteBotComputerUse`) before it opens and again before its output goes back (`chat/tools/sandbox-node.ts#withChatComputer`, every path that reads it). Text that reaches a chat's prompt with no trace, such as a system-prompt preset, a saved MCP server, a custom endpoint (`saveCustomProvider`) or a device's name, is written only from the owner's own sign-in (`callerSessionNotOwn` refuses; deleting stays open). A title marks its chat before the model reads flagged title instructions, or a location or user language (never the chat's own) while `personalizationByImpersonator` is set (`writeGeneratedTitle`; local: `saveLocalTitle`).
- **Archived flag on thread vectors** (`agent/thread-vector-archived.ts`) — title/summary vectors carry `archived`
  (`embeddings-1024` metadata) so a meaning search filters before its top-K cut; set at insert, corrected in
  `commitThreadSearch`, moved by the threads update trigger, backfilled once per shard. Detail: backend-lunora.md. Memory vectors carry the same kind of key, `memory_scope` (`memory/vector-scope.ts`): stamped by every writer, backfilled once per shard; `table-writes.ts#setMemoryVectorScope` is its write.
- **A message's author can be gone**: `userId` (and `maskOwner`) is then `DELETED_USER_MARKER`, no account and never the owner; never look it up as one (`agent/deleted-authors.ts`). Their own MCP servers' names are gone from their tool calls too, and from the results of those on anybody's row (`chat/lib/removed-server-labels.ts`): a tool result or input that newly names a server is scrubbed there.
