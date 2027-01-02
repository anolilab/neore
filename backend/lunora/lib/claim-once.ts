/**
 * Claim-once: the one primitive for "this event / delivery / job happens at
 * most once".
 *
 * A claim is a row in `idempotencyClaims` keyed by `(scope, key)`. The first
 * claim of a key wins; every later one, until the claim expires, is refused.
 * Check and insert share one mutation, so two concurrent deliveries of the same
 * key resolve to a single winner. Scopes in use:
 *
 * | scope              | key                      | ttl                           | who                          |
 * | ------------------ | ------------------------ | ----------------------------- | ---------------------------- |
 * | `messenger`        | `<connectionId>:<event>` | {@link MESSENGER_CLAIM_TTL_MS} | `messenger/webhooks.ts`      |
 * | `trigger-webhook`  | `<triggerId>:<sha256 of the signed bytes>` | {@link TRIGGER_CLAIM_TTL_MS}, {@link TRIGGER_RUN_CLAIM_TTL_MS} once its run is charged; its `result` is the execution that was charged or refused | `triggers/http.ts` |
 * | `trigger-delivery` | `<triggerId>:<event uuid>:<body sha256>` (`gitlab-token`), `<triggerId>:body:<body sha256>` (`native`) | {@link TRIGGER_DELIVERY_CLAIM_TTL_MS} | `triggers/http.ts` |
 * | `watch-webhook`    | `<watchId>:<sig hex>`    | {@link TRIGGER_CLAIM_TTL_MS}   | `source-control/freshness-internal.ts` (a repository webhook: marks it dirty, nothing more) |
 * | `knowledge-index-step` | `<knowledge file ref>:<jobId>:<slice>:<chunkInSlice>` | 10 min (`STEP_LEASE_MS`), released when the step throws | `knowledge/extraction-jobs.ts` (`claimKnowledgeStep`: one paid embedding batch, or one summary, per cursor, however often the step is delivered) |
 * | `knowledge-job-failed-purge` | `<knowledge file ref>:<jobId>` | 24 h | `knowledge/extraction-jobs.ts` (`purgeFailedOutput`: the output of a failed job file is deleted once, whether its failing write or its check asks) |
 * | `knowledge-job-orphan` | `<knowledge file ref>:<jobId>` | 10 min | `knowledge/extraction-jobs.ts` (`applyKnowledgeMessage`: the Worker is told to stop a job nobody waits for at most that often) |
 * | `trigger-limit-told` | `<triggerId>`          | until the daily limit is renewed; tagged with the user | `triggers/functions.ts` (`isLimitNews`: one notice however many deliveries the limit refuses) |
 * | `trigger-admission` | `<executionId>`         | {@link JOB_CLAIM_TTL_MS}       | `triggers/functions.ts` (`admitTriggerRun`: one charge per execution, however often admission is retried) |
 * | `job`              | `<jobId>`                | {@link JOB_CLAIM_TTL_MS}       | `lib/job-queue.ts` (`once`)  |
 * | `file-release`     | `<messageId>`, `edit:<id>` | 7 days (`FILE_RELEASE_CLAIM_TTL_MS`); no user tag | `agent/file-release.ts` (one release of a deleted or edited message's files, however often its job runs) |
 * | `media-stop`       | `<threadId>:<userId>`    | 1 hour (`MEDIA_STOP_TTL_MS`); replaced by each stop, so its `claimedAt` is the latest stop's time; tagged with the user | `chat/media-stop.ts` (`recordMediaStop`: the caller's Stop of their media runs in a chat; a media job reads it with the time its request was taken, `stoppedMediaSince`) |
 * | `messenger-reply`  | `<threadId>:<messageId>` | {@link MESSENGER_CLAIM_TTL_MS} | `messenger/functions.ts`     |
 * | `messenger-ai-disclosure` | `<threadId>`      | {@link AI_DISCLOSURE_CLAIM_TTL_MS} | `messenger/functions.ts` |
 * | `switch`           | `<userId>:<threadId>:<clientId>` | 10 min (`AGENT_SWITCH_CLAIM_TTL_MS`) | `chat/agent-switch.ts` |
 * | `worker-dispatch`  | `tool:<userId>:<toolCallId>` or `client:<threadId>:<clientId>` | {@link WORKER_DISPATCH_CLAIM_TTL_MS} | `sub-agents/functions.ts` |
 * | `sub-agent-wait`   | `user:<userId>` and `slot:<n>` (root shard) | the wait plus 30 s, released when it ends | `sub-agents/wait-slots.ts`: one waiting reply per user, a few across everyone |
 * | `worker-stop`      | `<threadId>:<clientId>`  | {@link WORKER_DISPATCH_CLAIM_TTL_MS} | `sub-agents/functions.ts` |
 * | `switch-summary`   | `<threadId>`             | 2 min (`SWITCH_SUMMARY_CLAIM_TTL_MS`), ended by the paths that close the chat | `chat/agent-switch.ts` (`beginSwitchSummaryHandler`: one summary call in flight per thread, taken only for a chat open to model requests) |
 * | `host-send`        | `<userId>:<requestId>`   | 24 h                          | `acp/send.ts` (`POST /hosts/send`) |
 * | `key-chat`         | `<apiKeyId>:<requestId>` | 24 h                          | `acp/key-chats.ts` (a chat an API key starts on a computer, or a message it sends there): its `result` is the request's fingerprint (another one under the id is refused) and the ids it made |
 * | `chat-start`       | `<userId>:<clientMessageId>` | 24 h (`CHAT_START_CLAIM_TTL_MS`), a year once the prompt is saved (`CHAT_START_SAVED_TTL_MS`, so a late resend is answered, not saved again); taken over when nothing was saved within `CHAT_START_LEASE_MS` | `chat/start-claim.ts` (`/chat/start` with `clientMessageId`): its `result` is the request's fingerprint from the claim on (another send under the id is refused), then the saved thread and message ids, recorded in the save's transaction |
 * | `thread-category`  | `<threadId>:<promptId>` (`<threadId>:thread` without one) | 24 h (`CATEGORY_CLAIM_TTL_MS`); an unanswered claim is taken over after `CATEGORY_LEASE_MS` and released when the call fails; its `result` keeps the answer, written by any later delivery without a call | `chat/functions.ts` (`createCategoryChat`: one paid category call per prompt, however often a resend schedules the job) |
 * | `followup-suggestions` | `<threadId>:<lastMessageId>` | 1 hour (released on refusal or failure; lapses so an interrupted run can be retried). A model call whose cache write fails keeps the claim: the scheduler retries the write with the suggestions in hand, with no second model call; the Text unit is keyed per reply for a day and taken only once the write lands; a refused unit clears the written suggestions | `agent/followup-suggestions.ts` (`admitFollowupSuggestions`: one paid suggestion call per reply within the hour; the claim lapses after it, so a later run can call the model again) |
 * | `followup-dispatch` | `<threadId>` | 2 min (`FOLLOWUP_DISPATCH_TTL_MS`), released once the request has settled; its `result` is the request id, which the release must name | `agent/followup-suggestions.ts` (`beginFollowupDispatch`: a suggestion's model request being sent, one per chat; the lock, the trash, the deletes, the retention sweep and a grant's removal refuse while one is held) |
 * | `fork-hold`        | `<threadId>:<reservationId>` | 30 s (`FORK_RESERVATION_TTL_MS`), extended by the computer (`renewForkHold`, a live one only) while its turn-start post retries, released once its prompt is in the agent; tagged with the user | `acp/lib/fork-reservation.ts` (`checkForkHold` takes one when it answers "no fork pending" to a prompt typed on the computer; `beginHostFork` and `openHostFork` refuse a fork of the chat while one is live) |
 * | `host-fork`        | `<userId>:<threadId>:<clientId>` (`threadId` is the chat forked) | 10 min (`FORK_CLAIM_TTL_MS`); released only by the attempt holding its `claimedAt` (`releaseHostForkClaim`), and kept while a cleanup of the half-made chat has failed | `acp/remote.ts` (`startHostSessionFor`, `beginHostFork`, `openHostFork`, `releaseHostForkClaim`) and `acp/lib/fork-claim.ts` (`isForkBeingCopied`, read by a branch switch of the chat); its `result` is the project the fork is for (`""` for none) |
 * | `host-fork-child`  | `<userId>:<threadId>:<clientId>:<claimedAt>` (the attempt's `host-fork` claim key and its `claimedAt`, so a retry never replaces an earlier attempt's record) | never lapses (`FORK_CHILD_RECORD_EXPIRES_AT`), so the purge never takes the only pointer to an unfinished fork's chat before the sweep has cleaned it up; tagged with the user; dropped when the fork opens (in `openHostFork`'s transaction), when its new chat is taken back, or when the cleanup finds the chat gone or finished | `acp/remote.ts` (`beginHostFork` records it; `forkHostThreadRun` and `sweepAbandonedHostForks` take back the chat of an attempt whose claim lapsed with no session); its `result` is the new chat's id |
 * | `host-move`        | `<userId>:<threadId>:<requestId>` | 24 h (`MOVE_CLAIM_TTL_MS`); never released: the same request id is the same move | `acp/move.ts` (`applyHostMove`: a request id replayed after a lost answer is answered `started` and queues nothing more) |
 * | `host-handoff`     | `<userId>:<threadId>:<requestId>` | 24 h (`HANDOFF_CLAIM_TTL_MS`); never released: the same request id is the same handoff | `acp/handoff.ts` (`applyHandoffWork`: a request id replayed after a lost answer is answered `started` and queues nothing more) |
 * | `host-start`       | `<userId>:<clientId>`    | 24 h                          | `acp/remote.ts` (`startHostSession`); its `result` is the project the start is for (`""` for none) |
 * | `project-notes-sweep` | `<userId>:<day>`      | 48 h                          | `project-notes/sweep.ts` (`sweepOwnProjectNotes`: one walk of an owner's team notes a day, however often housekeeping runs) |
 * | `host-session-gone` | `<deviceId>:<hostSessionId>` | 30 days; tagged with the user | `acp/lib/session-over.ts` (`recordSessionGone`, written with the first page of a coding-agent chat's permanent delete for every session of the chat while its rows still exist; its `result` is the chat's id; `isSessionOver` reads it when the computer asks whether an idle agent may end, so a deleted chat is told apart from a session never known here, and `session_open` reads it so an open sent again once the rows are gone is answered as ended and makes no new chat) |
 * | `worktree-gone`    | `<deviceId>:<worktreeId>` | 120 days (`WORKTREE_GONE_TTL_MS`); tagged with the user; dropped when the computer reports the worktree removed | `acp/lib/worktree-gone.ts` (`recordWorktreesGone`, written with the first page of a chat's permanent delete while its sessions still exist: its `result` names the chat and, when it was in the trash, that day, which is the time reported, else the claim's own `claimedAt`; a second chat that carried the same id marks it ambiguous and the answer is `unknown`; `worktreeGoneAt` reads it for the computer's cleanup question, which would otherwise find no session and answer "unknown") |
 * | `gateway-mint`     | `<userId>:<mintId>`      | past the signed request's freshness window either side (`2 * DEVICE_SIGNATURE_WINDOW_MS + 60 s`); tagged with the user | `acp/gateway-token.ts` (`recordHostGatewayMint`: a computer's signed request for a gateway token, claimed just before the ledger row is written, so a replay of the request gives nothing and a refused request does not spend its nonce) |
 * | `host-service`     | `<deviceId>:<nonce>`     | past the signed request's freshness window either side (`2 * DEVICE_SIGNATURE_WINDOW_MS + 60 s`); tagged with the user | `devices/service.ts` (`applyServiceRequest`: a signed request of a machine paired by code, claimed in the transaction that acts on it, so a replay takes no call and reports nothing) |
 * | `host-mcp-call`    | `<userId>:<nonce>`       | past the signed request's freshness window either side; tagged with the user | `acp/connected-servers.ts` (a coding agent's call to a person's MCP server: a request sent twice runs once) |
 * | `preview-share`    | `<userId>:<previewId>`   | past the signed request's freshness window either side (`2 * DEVICE_SIGNATURE_WINDOW_MS + 60 s`); tagged with the user | `acp/preview.ts` (`recordShare`: a computer's signed request to share a dev server begins one share, however often it is sent) |
 * | `device-removed`   | `<deviceId>`             | 365 days (`REMOVAL_NOTICE_TTL_MS`); tagged with the user | `devices/lib/removal-notice.ts` (`recordRemovalNotice`, written with a computer's removal: its `result` is the notice signed with the computer's own secret; `readRemovalNotice` gives it to the computer at its next post, which then stops its coding agents) |
 * | `bundle-import` | `<userId>:<importId>` | 24 h (released when the import fails) | `skills/bundle.ts` (`importBundle`) |
 * | `agent-follow-up` | `<userId>:<threadId>:<toolCallId>` | 24 h | `chat/follow-ups.ts` (`createFollowUp`: one automation per approved `scheduleFollowUp` call, taken in the transaction that inserts it, so a redelivered approval creates once; the created row's `sourceToolCallId` answers a retry after the 24 h claim has lapsed) |
 * | `public-api-idempotency` | `<sha256 of api key id + Idempotency-Key>` | 24 h        | `public-api/router.ts` (POSTs with an `Idempotency-Key`) |
 * | `aside-add`        | `<userId>:<threadId>:<entryId>` | {@link ASIDE_ADD_CLAIM_TTL_MS} | `chat/aside.ts` ("Add to thread", one click, retried or doubled) |
 * | `guest-post`       | `<linkId>:<hash of request id>` and `<linkId>:<hash of request id and text>` | {@link GUEST_POST_CLAIM_TTL_MS} | `chat/guest-links.ts` (`holdGuestMessage`: a guest's retry after a lost reply writes its note once) |
 * | `guest-send`       | `<threadGuestMessages id>` | {@link GUEST_SEND_CLAIM_TTL_MS} | `chat/http.ts` (`/chat/start` with `guestMessageId`): one send of a held guest note; its `result` is the saved message's id (or `past-scan`), recorded with the note's sent mark; one without a result, once its lease (`GUEST_SEND_LEASE_MS`) lapses or its own send failed, is settled from the thread's messages (`chat/guest-links.ts#settleSend`): marked sent when its tagged message is found or the 3-page walk runs out (`past-scan`), freed only when none is found |
 * | `thread-cut`        | `<threadId>:<covered row id>` | 30 min | `agent/thread-summaries.ts` (idle summary) and `agent/thread-compaction.ts` (compaction): one scope, so a cut is paid for once |
 * | `thread-fold`       | `<threadId>`             | 3 min, released when the call ends or ended by the paths that close the chat | `agent/thread-summaries.ts` (`claimCut`, for a chat open to model requests): one paid summarising call in flight per thread, so two runs planning different cuts of the same rows do not both pay |
 * | `gone-authors`     | `<userId>` (the shard's user) | 24 h (`DAY_MS`); tagged with the user | `agent/deleted-authors.ts` (`sweepGoneAuthors`: one pass a day per shard that pseudonymises the rows of authors whose account is gone, however often housekeeping runs) |
 * | `gone-authors-server-names` | `<userId>` (the shard's user) | 30 days; tagged with the user | `agent/deleted-authors.ts` (`pseudonymiseGoneAuthors`: one walk a month per shard over the rows that already name nobody, for tool calls that still name a deleted person's MCP servers) |
 * | `thread-vector-archived` | `<userId>` (the shard's user) | 10 years (`BACKFILL_CLAIM_TTL_MS`): the row holds the walk's place, so the claim purge must not take it; tagged with the user | `agent/thread-vector-archived.ts` (the per-shard backfill of the vectors' `archived` flag): its `result` is the backfill's place (kind, cursor) with the step chain's fence (`chain`) and lease (`leaseUntil`), or `done` |
 * | `memory-retired-vectors` | `<userId>` (the shard's user) | 10 years: the row holds the walk's place; tagged with the user | `memory/retired-vectors.ts` (the per-shard backfill of retired memory rows' vectors): its `result` is the place (`cursor`) with the step chain's lease (`leaseUntil`), or `done` |
 * | `regenerate-title`  | `<threadId>`             | 5 min until the job starts, then held for 15 min from its start (`REGENERATE_TITLE_RUN_TTL_MS`); released when the job ends, or by `retryTitleWrite` once a handed-off write settles | `chat/functions.ts` (`regenerateThreadTitle`: one regenerate in flight per thread) |
 * | `title-charge`      | `<threadId>:<claimedAt>` (a regenerate run); `<threadId>:auto-title:<jobId>` (an automatic title job, `autoTitleChargeKey`; `<threadId>:auto-title` for a job queued without an id) | 24 h; given back only when the model call threw | `agent/thread-title.ts` (`admitTitleRun`, `recordTitleAnswer`: one model call per title run) |
 * | `title-answer`      | the run's `title-charge` key | 24 h; deleted when the run's write settles, is refused, or the chat is locked | `agent/thread-title.ts` (`recordTitleAnswer`: the model's answer, in `result`, for a write that has not landed yet) |
 * | `title-dispatch`    | `<threadId>:<request id>` | 2 min, released once the request is answered | `agent/thread-title.ts` (`beginTitleDispatch`: a title model request being sent; the lock, the trash, the deletes, the retention sweep and an erasure's walk wait while one is held, `agent/model-requests.ts`) |
 * | `file-attach`       | `<userId>:<request id>` | 3 min (`FILE_ATTACH_TTL_MS`), released once the attach is saved; tagged with the user | `agent/files.ts` (`beginFileAttach` / `endFileAttach`: a send or edit that attaches files, held on the caller's shard; `enableThreadLock` refuses while one of the caller's is held) |
 * | `file-attach-thread` | `<threadId>:<request id>` | 3 min (`FILE_ATTACH_TTL_MS`), released once the attach is saved | `agent/file-attach-thread.ts` (`claimThreadAttach` / `endThreadAttach`: a send or edit that attaches files into a chat, held on the chat's owner shard in the same transaction as its access check; `enableThreadLock` refuses while one is held. A media job's reference hold on a chat takes 15 min (`REFERENCE_HOLD_TTL_MS`, `chat/reference-gate.ts`), released when the job ends) |
 * | `organization-policy-create` | `<organizationId>` | {@link ORGANIZATION_POLICY_CREATE_CLAIM_TTL_MS} | `auth/organization-policy.ts` (`setOrganizationPolicy`: one writer per shard creates an organization's first policy row; across shards the `organizationPolicyCreations` unique key admits one) |
 * | `organization-erase-row` | `<organizationId>` | 7 days; released when the second step ends | `gdpr/steps/organization-of-erased-member.ts` (the organization's row as it was, kept while it is deleted: its `result` is the row as JSON, which a retry of a run that stopped puts back when somebody has joined) |
 * | `orphan-backfill-state` | `count` or `delete` | 10 years: the round's place and totals in `result` (JSON), one row a stage | `lib/orphan-backfill.ts` (`dispatchOrphanBackfill`, `reportShardPass`, root shard) |
 * | `orphan-backfill-marker` | `count` or `delete` (on each user shard) | 10 years; written only by a pass that skipped nothing (and, deleting, found nothing) | `lib/orphan-backfill.ts` (`sweepOrphansOfShard`) |
 * | `orphan-backfill-report` | `<stage>:<round>:<census row id>` | 2 days | `lib/orphan-backfill.ts` (`reportShardPass`: one report counted once, however often it is delivered) |
 * | `media-run`        | `<jobId>:called`, `<jobId>:refund` (a media job's id from `runJobOnce`) | 24 h; tagged with the user; the refund claim's `result` is `done` once the units went back | `chat/media-refund.ts` (`markMediaProviderCalled`, `claimMediaRefund`: the job writes `called` before the provider call unless `refund` is there; a refund takes `refund` unless `called` is there; so a charge is spent or given back once, never both) |
 * | `daily-refund`     | `<refundKey>` (a media job's id) | 24 h; tagged with the user | `chat/daily-charge.ts` (`refundDailyCharge` with a `refundKey`: the units go back the first time the key is seen, in the same transaction as the claim) |
 * | `daily-charge`     | `<requestId>`; `chat-start:<userId>:<clientMessageId>:<fingerprint>` (`chat/start-claim.ts#startChargeKey`) | 24 h | `chat/daily-charge.ts` (`chargeDailyLimitOnce`: one charge per keyed `/chat/start` send, kept when its start claim is released after a failed save, so a retry is not charged again) |
 * | `video-charge`     | `<requestId>`            | 24 h                          | `workflow/video-billing.ts`  |
 * | `video-reservation` | `<requestId>`            | 24 h                          | `auth/billing.ts`            |
 * | `posthog-retry-scheduled` / `-started` / `-outcome` / `-erased` / `-deferred` | `<requestId>:<chain>:<attempt>` (`-erased`: `:<deleted\|no_profile>`, `-deferred`: `:<n>` appended; `posthog-retry-chain`: `<requestId>:<failureId>`) | 14 days (`-lease`: 10 min) | `gdpr/posthog-retry.ts` (not user-tagged: erasing the account must not reopen a finished attempt) |
 * | `guest-merge-row`  | `<guestId>:<table>:<rowId>` | never lapses (`IMPORT_MARKER_EXPIRES_AT`): dropped when the merge ends, or with the new account's erasure (tagged with it); a lapsed one still counts | `lib/account-merge.ts` (`importShardRows`: its `result` is the digest of the row the merge last wrote on the new shard, so a re-import replaces only a row the account has not changed since, and `dropRowsGoneFromGuest` removes only such a row the guest deleted during the clear) |
 * | `guest-merge-done` | `<guestId>`              | 365 days (`MERGE_FENCE_TTL_MS`); tagged with the new account; the one claim a finished merge leaves | `lib/account-merge.ts` (`dropImportMarkersPage` writes it with the first page of dropped markers; once it is there `importShardRows` writes and confirms nothing for that guest, so an older delivery cannot bring back a row the account deleted) |
 * | `guest-merge-lease` | `<guestId>`             | never lapses (`IMPORT_MARKER_EXPIRES_AT`) while the merge is unfinished, so no generation is handed out twice; the hold in its `result` lapses after `MERGE_LEASE_MS` unrenewed; deleted once the merge and its end are over (the fence then refuses every later delivery before it takes a lease; by `releaseMergeLease`, or by the sweep with the progress record once the hold has lapsed), or with the new account's erasure (tagged with it) | `lib/account-merge.ts` (`acquireMergeLease`, on the new account's shard: its `result` is `{"generation":n,"until":ms}`; one merge delivery at a time, and `importShardRows` / `dropImportMarkersPage` refuse an older generation) |
 * | `guest-merge-generation` | `<guestId>`        | never lapses (`IMPORT_MARKER_EXPIRES_AT`); dropped with the guest's deletion (`deleteMergedGuest`) or its erasure (tagged with it), and never written again once the guest is gone (`noteMergeGeneration` reads the guest's `user` row when none is here) | `lib/account-merge.ts` (`noteMergeGeneration`, on the guest's shard: the newest lease generation seen; `deleteShardRows` and `auth/hooks.ts#deleteMergedGuest` refuse an older one) |
 * | `guest-merge-pins-left` | `<guestId>`         | never lapses (`IMPORT_MARKER_EXPIRES_AT`): dropped by the merge's `global` step (`resolvePinsLeft`), with the guest's deletion, or with the guest's erasure (tagged with it); a lapsed one still counts | `lib/account-merge.ts` (`deleteShardRows` writes it on the guest's shard once the clear deletes pins there; `pinsLeftShard` tells another merge's `repins` step to wait until the pins' route names the shard they moved to) |
 * | `guest-merge-importing` | `<newAccountId>:<guestId>` | `MERGE_MARKER_MAX_AGE_MS` (1 h), renewed by each run; dropped when the merge ends or an erasure stops it; tagged with the new account | `lib/account-merge.ts` (`beginMergeRun` writes it with the new account's shared `importing` account-move marker; a merge's end drops its own row and the marker only once no other merge into the account holds a live one, so the account's erasure waits for every merge into it; a finished merge's pending cleanup is read from its own row, never from the shared marker) |
 * | `guest-merge-progress` | `<guestId>`          | never lapses (`IMPORT_MARKER_EXPIRES_AT`), saved by each run; dropped once the merge and its end are over, an erasure stops it or it reaches `MAX_MERGE_RUNS`, or with the new account's erasure (tagged with it); a lapsed one still counts | `lib/account-merge.ts` (`releaseMergeLease` saves where a run stopped, only from a later run than the record's; `acquireMergeLease` hands it to a delivery whose payload is behind it; `resumeStalledGuestMerges` restarts a merge from it; each save arms the shard's minute tick for its stall, so the tick (`resumeStalledGuestMergesOnTick`) reaches it however many shards are more active) |
 * | `host-fork-sweep` | `cursor`                | 7 days (`FORK_SWEEP_CURSOR_TTL_MS`), moved on each pass that leaves records behind; dropped when a pass reaches the last `host-fork-child` record; tagged with that record's user | `acp/remote.ts` (`sweepAbandonedHostForks`: its `result` is the key of the last record a pass looked at; the next pass reads on after it, so live attempts never hide a lapsed one behind them) |
 * | `guest-merge-sweep` | `cursor`                | 30 days (`IMPORT_MARKER_TTL_MS`); dropped when a pass reaches the last progress record; tagged with that record's new account | `lib/account-merge.ts` (`resumeStalledGuestMerges`: its `result` is the guest id of the last progress record a pass looked at; the next pass reads on after it) |
 * | `guest-merge-probe` | `<guestId>:<newUserId>:<uuid>` (a fresh UUID per attempt) | 1 h, released once read; tagged with the new account | `lib/account-merge.ts` (`probeSharedStore`: written on the new account's shard, looked for on the guest's, to tell whether both serve one store; a marker left by an earlier attempt is never read) |
 * | `email-canonical-check` | a server-made token | 6 h (`EMAIL_CANONICAL_CHECK_TTL_MS`); dropped when the check finds a shared address | `auth/email-canonical-backfill.ts`: its `result` is the check record (start, next cursor, done, the current digests' generation); a fill needs a completed one, at its start time. A continuation moves it on only by `swapClaimResult` from the record it read |
 * | `email-canonical-check-folds` | `<token>:<generation>` (`<token>` for a record without one) | as the record, taken under its `claimedAt`; the one the record names stays, the one it replaced is dropped; dropped with it on a shared address | `auth/email-canonical-backfill.ts`: its `result` is the digests of the folded addresses the check has read; only the check reads it |
 * | `email-canonical-check-id` | `<token>:<user id>` | as the record, taken under its `claimedAt` | `auth/email-canonical-backfill.ts`: an unfilled id the check read; a fill takes an id only when its claim matches the record's `claimedAt` |
 * | `schedule-ideas`   | `<userId>:<UTC day>`     | 2 days (`SCHEDULE_IDEAS_CLAIM_TTL_MS`); tagged with the user | `tasks/schedule-ideas.ts` (`prepareScheduleIdeas`: one idea-generating model call per user per day; the day stays taken when the call fails) |
 * | `schedule-ideas-queued` | `<userId>:<UTC day>` | 2 days (`SCHEDULE_IDEAS_CLAIM_TTL_MS`); tagged with the user; its `result` becomes `skipped` when the job is skipped (the sweep replaces it once the job claim is gone); given back when the send fails | `tasks/schedule-ideas.ts` (`dispatchScheduleIdeas`: the day's job is on the queue, so later sweep passes send no copy) |
 * | `gdpr-deletion-confirmed-email` | `<requestId>`  | 14 days; kept when the send throws | `gdpr/posthog-retry.ts`, `gdpr/workflows/deletion-workflow.ts` (one scope: whichever path sends first wins) |
 * | `context-clear` | `<userId>:<threadId>:<clientId>` | 10 min (`CLEAR_CLAIM_TTL_MS`); tagged with the user | `chat/lib/clear-context-row.ts` (one divider per clear, however often the request is sent) |
 * | `start-claim-routes-backfill` | the shard's id | 365 days (`BACKFILL_MARKER_TTL_MS`) | `chat/start-claim.ts` (`backfillStartClaimRoutesPage`: its `result` is the last claim key the walk read, or `done`) |
 * | `memory-forget` | `<promptMessageId>` | 24 h (`FORGET_MARK_TTL_MS`); tagged with the user | `memory/functions.ts` (`markForgetPrompt`: the reply's extraction learns nothing from a prompt that asked to forget) |
 * | `memory-remember-dispatch` | `<threadId>:<promptMessageId>:<request>` | 3 min (`REMEMBER_DISPATCH_TTL_MS`), released once the model has answered | `memory/remember-dispatch.ts` (`takeRememberDispatch`: a model call being sent; the lock, the trash, the deletes, the retention sweep and an erasure's walk wait while one is held, `agent/model-requests.ts`) |
 * | `memory-vector-scope` | `<userId>` (the shard's user) | 10 years (`SCOPE_CLAIM_TTL_MS`): the row holds the walk's place; tagged with the user | `memory/vector-scope.ts` (its `result` is the place with the step chain's lease, or `done:<ms>`) |
 * | `memory-vector-bucket-ready` | `<userId>` (the shard's user) | 10 years (`SCOPE_CLAIM_TTL_MS`); tagged with the user | `memory/vector-scope.ts` (`markBucketIndexReady`: its `result` is `ready:<ms>` once the index served a filter on the probe bucket) |
 * | `document-extraction-done` | `<fileId>:<jobId>` | 10 min (`DONE_LEASE_MS`), given back if the assembly throws | `agent/extraction-jobs.ts` (`applyExtractionMessage`: the lease on assembling one document job's text from R2; a crashed one lapses by itself and the next check takes it) |
 * | `document-job-orphan` | `<fileId>:<jobId>` | 10 min (`ORPHAN_CANCEL_TTL_MS`) | `agent/extraction-jobs.ts` (`applyExtractionMessage`: a job nobody waits for is told to stop at most once per window) |
 * | `messenger-clearing-job` | `<connectionId>` | 1 hour (`CLEARING_JOB_LIVE_MS`), released with the last batch; tagged with the user | `messenger/delivery-clearing.ts` (one chain of clearing jobs per connection) |
 * | `messenger-stop` | `<threadId>:<run claimedAt>` or `<threadId>:before:<messageId>` | {@link MESSENGER_RUN_TTL_MS}; tagged with the user | `messenger/functions.ts` (`/stop`: names the one reply it stops, so it never reaches a later one) |
 * | `messenger-paused` | `<threadId>:<pause start>` | {@link AI_DISCLOSURE_CLAIM_TTL_MS}; tagged with the user | `messenger/functions.ts` (`claimPausedNotice`: a chat is told once per pause) |
 * | `messenger-delivery` | `<run kind>:<run key>` | 7 days (`DELIVERY_CLAIM_TTL_MS`), given back when scheduling the send fails; tagged with the user | `notifications/messenger-delivery.ts` (`queueMessengerDelivery`: one delivery per run) |
 * | `agent-create-skill` | `<userId>:<threadId>:<toolCallId>` | 24 h (`CLAIM_TTL_MS`); tagged with the user | `skills/agent-creation.ts` (taken in the transaction that inserts the skill, so a redelivered approval creates one) |
 * | `learned-capture` | `<threadId>:<promptMessageId>` | 7 days (`CAPTURE_CLAIM_TTL_MS`); tagged with the user | `skills/learned-capture.ts` (`claimLearnedCapture`: one draft per prompt) |
 * | `event-fire` | `<triggerId>:<event key>` | 4 min (`EVENT_FIRE_CLAIM_TTL_MS`); tagged with the user | `triggers/events.ts` (one run per event, however often a check sees it) |
 * | `archived-retention-delete` | `<userId>` | 1 hour | `chat/archive-retention-sweep.ts` (`scheduleDeletes`: one batch of deletes an hour) |
 * | `archived-retention-scan` | `<userId>` | 23 h (`SCAN_INTERVAL_MS`) | `chat/archive-retention-sweep.ts` (one scan of the archive, and so one notice at most, in that time) |
 * | `agent-update-project` | `<userId>:<threadId>:<toolCallId>` | 24 h (`CLAIM_TTL_MS`); tagged with the user | `projects/agent-update.ts` (one change per approved call: instructions are written with the claim; a new name or description is written in its own transaction before it, so a redelivery after a failure in between sets the same values again) |
 *
 * A key must be remembered at least as long as a replay of it could still pass
 * the caller's own freshness check, or a replay could arrive after its claim
 * was purged yet still look fresh — hence each TTL is pinned to the window it
 * guards.
 *
 * ## Leases: a deadline, not a second chance
 *
 * Every claim holds until it expires; a later claim of the key is refused
 * either way. {@link claimLease} additionally sets a DEADLINE for the work:
 * {@link completeClaim} clears it when the work ends. A lease that lapses
 * uncompleted means the holder died mid-run (isolate eviction), and
 * {@link reapLapsedClaims} — every cron tick — runs the claim's `onLapse`
 * compensation (e.g. mark a pending media message failed, so the UI stops
 * spinning and the user can retry) and then clears the lease. The work itself
 * is NEVER re-run: for a paid provider call, "maybe charged twice" is worse
 * than "failed, retry by hand". See `lib/job-once.ts`.
 *
 * Expired rows are ignored by every read (so the purge may lag) and removed by
 * {@link purgeExpiredClaims} from the cron tick. A claim tagged with a `userId`
 * is erased with that user's account (`gdpr/steps/residual-deletion-steps.ts`).
 *
 * Deliberately NOT built on this: `cronRuns` (a per-job slot, not a key seen
 * once) and `persistentStreams.runClaimedAt` / `pollSeq` (compare-and-set on
 * the row the work is about, which needs no second table).
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { CLEANUP_RETRY } from "../agent/thread-search-triggers";
import { patchRow } from "./patch";
import { runAfterWithRetry } from "./shard-scheduler";

/**
 * Messenger events: must outlast the longest freshness window any adapter
 * accepts (WhatsApp's 24h service window, Telegram's 24h retention).
 */
export const MESSENGER_CLAIM_TTL_MS = 25 * 60 * 60 * 1000;

/**
 * A chat's AI disclosure, sent once with its first reply. Effectively forever:
 * a re-disclosure is harmless but noisy, and the row is tagged with the owner,
 * so account deletion clears it.
 */
export const AI_DISCLOSURE_CLAIM_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** Trigger webhooks: must outlast the signed-timestamp window on either side (`lib/crypto.ts`). */
export const TRIGGER_CLAIM_TTL_MS = 15 * 60 * 1000;

/**
 * The same claim once its run is admitted. A delivery that failed before its run gives its claim back and is tried again by the scheduler, and that try
 * can be held through a pause for the 28 days a held run is kept (`triggers/held-runs.ts`): by then the redelivery that took the key and ran must still hold it.
 */
export const TRIGGER_RUN_CLAIM_TTL_MS = 60 * 24 * 60 * 60 * 1000;

/**
 * A `gitlab-token` or `native` trigger's deliveries (`triggers/http.ts`): neither sender gives a timestamp, so no window ends
 * the replay risk, and the claim must outlast any trigger. The claim is TAKEN for {@link TRIGGER_CLAIM_TTL_MS} and stretched to this
 * once the run is admitted (`holdClaim`, in the admission transaction), so a delivery that never ran frees itself even when its release is lost. Ten years, like {@link AI_DISCLOSURE_CLAIM_TTL_MS},
 * is effectively forever while staying a finite `expiresAt`, so {@link purgeExpiredClaims} still reaps it.
 * It is cleared sooner by {@link releaseClaimsWithPrefix} when the trigger is deleted, and with the account
 * (the claim is tagged with the owner).
 */
export const TRIGGER_DELIVERY_CLAIM_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** The scope of those claims; their keys start with the trigger id, which is how a deleted trigger's are found. */
export const TRIGGER_DELIVERY_SCOPE = "trigger-delivery";

/** Queue jobs: well past the queue's retry window (seconds to minutes); a day is plenty. */
export const JOB_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** A side question's "Add to thread" (`chat/aside.ts`): a double click or a retry within a day writes the row once. */
export const ASIDE_ADD_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** The scope of those claims. */
export const ASIDE_ADD_SCOPE = "aside-add";

/** A guest post the owner's shard already wrote: a retry of the same request (a lost reply) within a day writes nothing. */
export const GUEST_POST_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** The scope of those claims. */
export const GUEST_POST_SCOPE = "guest-post";

/** A held guest note's send: outlives the note's link (24 h), so a stored send is never repeated while the note exists. */
export const GUEST_SEND_CLAIM_TTL_MS = 2 * 24 * 60 * 60 * 1000;

/** The scope of those claims. */
export const GUEST_SEND_SCOPE = "guest-send";

/** How long a guest send may take before a send with no stored message counts as dead and the note can be acted on again. */
export const GUEST_SEND_LEASE_MS = 5 * 60 * 1000;

/** A follow-up suggestion's model request in flight on a chat (`agent/followup-suggestions.ts`): one claim per chat, keyed by the thread id. */
export const FOLLOWUP_DISPATCH_SCOPE = "followup-dispatch";

/** A worker dispatch (`sub-agents/functions.ts`): the lead's tool call or the user's `clientId`, redelivered or retried within a day. */
export const WORKER_DISPATCH_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** The scope of those claims. */
export const WORKER_DISPATCH_SCOPE = "worker-dispatch";

/**
 * A messenger reply that is being written, one claim a thread (`messenger/respond.ts`): `/stop` finds the run by it. It is released
 * when the run ends and lapses by itself after {@link MESSENGER_RUN_TTL_MS} if the action died, so a dead run never blocks the chat.
 */
export const MESSENGER_RUN_SCOPE = "messenger-run";

/** The scope of a `/stop` in a messenger chat: the key names the run (or the unanswered message) it applies to, so it never reaches a later one. */
export const MESSENGER_STOP_SCOPE = "messenger-stop";

/** How long a run marker and a stop on it live: longer than a messenger reply takes, short enough that a dead run's marker is not read as live for long. */
export const MESSENGER_RUN_TTL_MS = 10 * 60 * 1000;

/** The scope of a Stop on a worker (`sub-agents/functions.ts:stopWorker`): one click, retried or redelivered. */
export const WORKER_STOP_SCOPE = "worker-stop";

/** An organization's first policy write (`auth/organization-policy.ts`): the creator inserts within the same mutation; a second creator inside this window is refused. */
export const ORGANIZATION_POLICY_CREATE_CLAIM_TTL_MS = 60 * 1000;

/** The scope of those claims. */
export const ORGANIZATION_POLICY_CREATE_SCOPE = "organization-policy-create";

/** Rows deleted per purge call; a full batch reschedules the purge at once. */
export const CLAIM_PURGE_BATCH = 500;

type ClaimCtx = Pick<MutationCtx, "db">;

/** What {@link reapLapsedClaims} schedules when a lease lapses uncompleted: `target(args + { claimKey })`. */
export interface LapseHandler {
    /** JSON of the argument record. */
    args?: string;
    /** `<module>:<export>` of an internal mutation or action. */
    target: string;
}

interface ClaimOptions {
    /** Deadline for the work, after which `onLapse` runs unless the claim was completed. */
    leaseMs?: number;
    onLapse?: LapseHandler;
    ttlMs: number;
    userId?: string;
}

const findClaim = async (ctx: Pick<QueryCtx, "db">, scope: string, key: string) =>
    await ctx.db
        .query("idempotencyClaims")
        .withIndex("by_scope_key", (q) => q.eq("scope", scope).eq("key", key))
        .first();

/**
 * Takes the claim and returns its `claimedAt`, the fence {@link releaseClaim}
 * checks, or `null` when the key is held. A claim can only be taken again after
 * the previous one expired, so each acquisition has a `claimedAt` of its own.
 */
export const claimFence = async (ctx: ClaimCtx, scope: string, key: string, { leaseMs, onLapse, ttlMs, userId }: ClaimOptions): Promise<number | null> => {
    const now = Date.now();
    const existing = await findClaim(ctx, scope, key);

    if (existing) {
        if (existing.expiresAt > now) {
            return null;
        }

        await ctx.db.delete("idempotencyClaims", existing._id);
    }

    await ctx.db.insert("idempotencyClaims", {
        claimedAt: now,
        expiresAt: now + ttlMs,
        key,
        scope,
        ...(leaseMs !== undefined && { leaseExpiresAt: now + leaseMs }),
        ...(leaseMs !== undefined && onLapse !== undefined && { onLapse }),
        ...(userId !== undefined && { userId }),
    });

    return now;
};

const claim = async (ctx: ClaimCtx, scope: string, key: string, options: ClaimOptions): Promise<boolean> =>
    (await claimFence(ctx, scope, key, options)) !== null;

/**
 * Keeps a claim for work that turned out to need a longer life: the claim was taken short so that a delivery that never
 * ran frees itself, and is stretched once the work is admitted. `claimedAt` names the claim the caller took. It is
 * stretched while it is still the one on the key; if it lapsed and nobody took the key meanwhile it is taken again under
 * the same `claimedAt` (the caller's fenced release still finds it). Answers `false` only when ANOTHER claim holds the key.
 */
export const holdClaim = async (ctx: ClaimCtx, scope: string, key: string, claimedAt: number, ttlMs: number, userId?: string): Promise<boolean> => {
    const existing = await findClaim(ctx, scope, key);
    const expiresAt = claimedAt + ttlMs;

    if (existing && existing.claimedAt === claimedAt) {
        await patchRow(ctx.db, "idempotencyClaims", existing, { expiresAt: Math.max(existing.expiresAt, expiresAt) });

        return true;
    }

    if (existing) {
        if (existing.expiresAt > Date.now()) {
            return false;
        }

        await ctx.db.delete("idempotencyClaims", existing._id);
    }

    await ctx.db.insert("idempotencyClaims", { claimedAt, expiresAt, key, scope, ...(userId !== undefined && { userId }) });

    return true;
};

/** `true` while an unexpired claim for `(scope, key)` exists. Reads only, so a caller can decide before it acts. */
export const hasClaim = async (ctx: Pick<QueryCtx, "db">, scope: string, key: string): Promise<boolean> => {
    const existing = await findClaim(ctx, scope, key);

    return existing !== null && existing.expiresAt > Date.now();
};

/** When the unexpired claim for `(scope, key)` was taken, or `null` when there is none: lets a retry find what the first try made. */
export const claimedAtOf = async (ctx: Pick<QueryCtx, "db">, scope: string, key: string): Promise<number | null> => {
    const existing = await findClaim(ctx, scope, key);

    return existing !== null && existing.expiresAt > Date.now() ? existing.claimedAt : null;
};

/** The unexpired claim for `(scope, key)`, or `null`: for a caller that reads what the claim's holder recorded on it (`result`). */
export const claimRow = async (ctx: Pick<QueryCtx, "db">, scope: string, key: string) => {
    const existing = await findClaim(ctx, scope, key);

    return existing !== null && existing.expiresAt > Date.now() ? existing : null;
};

/**
 * Records what the work a claim guards produced (`result`), on the claim `claimedAt` only, so a retry of that work can pick it up instead
 * of doing it again. `false` when that claim no longer holds the key.
 */
export const recordClaimResult = async (ctx: ClaimCtx, scope: string, key: string, claimedAt: number, result: string): Promise<boolean> => {
    const existing = await claimRow(ctx, scope, key);

    if (existing?.claimedAt !== claimedAt) {
        return false;
    }

    await patchRow(ctx.db, "idempotencyClaims", existing, { result });

    return true;
};

/**
 * Records `result` on the claim `claimedAt` and holds it `ttlMs` from `claimedAt`, lapsed or not: for work that finished and
 * must be marked so even when its own claim ran out meanwhile. Compare and set: when another claim holds the key (it was
 * taken again after this one lapsed), nothing is written and the answer is `false`, so a stale call never marks a newer
 * one's work. With no row left (purged), the claim is written again under `claimedAt`.
 */
export const putClaimResult = async (
    ctx: ClaimCtx,
    scope: string,
    key: string,
    { claimedAt, result, ttlMs, userId }: { claimedAt: number; result: string; ttlMs: number; userId?: string },
): Promise<boolean> => {
    const existing = await findClaim(ctx, scope, key);

    if (existing && existing.claimedAt !== claimedAt) {
        return false;
    }

    const expiresAt = claimedAt + ttlMs;

    await (existing
        ? patchRow(ctx.db, "idempotencyClaims", existing, { expiresAt: Math.max(existing.expiresAt, expiresAt), result })
        : ctx.db.insert("idempotencyClaims", { claimedAt, expiresAt, key, result, scope, ...(userId !== undefined && { userId }) }));

    return true;
};

/**
 * Replaces the `result` of the claim `claimedAt` with `next` only while it still reads `expected`, in one conditional write,
 * so of two callers that read the same `result` exactly one moves it on. `next: null` lapses the claim instead: every read
 * ignores it from then on, and a fenced {@link releaseClaim} removes it. `false` when the claim is gone, lapsed, or its
 * `result` has moved on.
 */
export const swapClaimResult = async (
    ctx: ClaimCtx,
    scope: string,
    key: string,
    claimedAt: number,
    expected: string,
    next: string | null,
): Promise<boolean> => {
    const existing = await claimRow(ctx, scope, key);

    if (existing?.claimedAt !== claimedAt || existing.result !== expected) {
        return false;
    }

    const { applied } = await ctx.db.patchIf("idempotencyClaims", existing._id, {
        patch: next === null ? { expiresAt: 0 } : { result: next },
        // The expiry it read too: a lapse (`expiresAt: 0`) by another caller makes this write miss, so nothing moves a lapsed claim on.
        where: { claimedAt, expiresAt: existing.expiresAt, result: expected },
    });

    return applied;
};

/** `true` for the first claim of `(scope, key)` within `ttlMs`, `false` for every later one. */
export const claimOnce = async (ctx: ClaimCtx, scope: string, key: string, ttlMs: number, userId?: string): Promise<boolean> =>
    await claim(ctx, scope, key, { ttlMs, userId });

/** A claim with a deadline for the work; see "Leases" above. */
export const claimLease = async (ctx: ClaimCtx, scope: string, key: string, options: ClaimOptions & { leaseMs: number }): Promise<boolean> =>
    await claim(ctx, scope, key, options);

/** The work ended (returned or threw): clear the deadline, so no lapse handler runs. */
export const completeClaim = async (ctx: ClaimCtx, scope: string, key: string): Promise<void> => {
    const existing = await findClaim(ctx, scope, key);

    if (existing?.leaseExpiresAt === undefined) {
        return;
    }

    await patchRow(ctx.db, "idempotencyClaims", existing, { leaseExpiresAt: undefined, onLapse: undefined });
};

/**
 * Give a claim back: the work it guarded did not start (e.g. scheduling it
 * failed), so a sender's retry of the same key must not read as a replay.
 *
 * With a `claimedAt` (the one {@link claimFence} returned), only that claim is
 * deleted. Work that outlives its claim's TTL releases late, and by then a
 * redelivery may hold the key; that claim is not ours to clear.
 *
 * With `runOf` (a trigger's execution, or `""` for none), a claim that names the run it was used for (`result`) is
 * deleted for that run alone: every try of one job has the same `claimedAt`, and an earlier one may have run.
 */
export const releaseClaim = async (ctx: ClaimCtx, scope: string, key: string, claimedAt?: number, runOf?: string): Promise<void> => {
    const existing = await findClaim(ctx, scope, key);
    const isAnothers = runOf !== undefined && existing?.result !== undefined && existing.result !== runOf;

    if (existing && !isAnothers && (claimedAt === undefined || existing.claimedAt === claimedAt)) {
        await ctx.db.delete("idempotencyClaims", existing._id);
    }
};

/**
 * The first string past every key that starts with `prefix`: the prefix with its last character advanced by one.
 * Correct under both byte-wise (SQLite) and code-unit ordering, which a sentinel suffix such as U+FFFF is not
 * for a key continuing with an astral character.
 */
export const prefixEnd = (prefix: string): string => {
    const last = prefix.length - 1;

    return `${prefix.slice(0, last)}${String.fromCodePoint(prefix.codePointAt(last)! + 1)}`;
};

/** Claims read per page by {@link hasClaimWithPrefix} and {@link dropExpiredClaimsWithPrefix}. */
const PREFIX_PROBE_BATCH = 50;

/**
 * `true` while an unexpired claim of `scope` whose key starts with `prefix` exists. Reads the range page by page until it finds one, so
 * expired rows the purge has not reached yet cannot hide an unexpired claim behind them.
 */
export const hasClaimWithPrefix = async (ctx: Pick<QueryCtx, "db">, scope: string, prefix: string): Promise<boolean> => {
    const now = Date.now();
    const end = prefixEnd(prefix);
    let after: string | undefined;

    for (;;) {
        const from = after;
        const rows = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_scope_key", (q) =>
                (from === undefined ? q.eq("scope", scope).gte("key", prefix) : q.eq("scope", scope).gt("key", from)).lt("key", end),
            )
            .take(PREFIX_PROBE_BATCH);

        if (rows.some((row) => row.expiresAt > now)) {
            return true;
        }

        if (rows.length < PREFIX_PROBE_BATCH) {
            return false;
        }

        after = rows.at(-1)!.key;
    }
};

/** Deletes up to one page of EXPIRED claims of `scope` whose key starts with `prefix`, so the range a {@link hasClaimWithPrefix} reads stays short. */
export const dropExpiredClaimsWithPrefix = async (ctx: ClaimCtx, scope: string, prefix: string): Promise<void> => {
    const now = Date.now();
    const rows = await ctx.db
        .query("idempotencyClaims")
        .withIndex("by_scope_key", (q) => q.eq("scope", scope).gte("key", prefix).lt("key", prefixEnd(prefix)))
        .take(PREFIX_PROBE_BATCH);

    for (const row of rows) {
        if (row.expiresAt <= now) {
            await ctx.db.delete("idempotencyClaims", row._id);
        }
    }
};

/** Rows deleted per {@link releaseClaimsWithPrefix} call. */
export const CLAIM_PREFIX_BATCH = 500;

/**
 * Deletes up to `limit` claims of `scope` whose key starts with `prefix` and says whether more may remain.
 * For a caller that scopes its keys by an owner (`<triggerId>:…`) and must clear them when the owner goes.
 */
export const releaseClaimsWithPrefix = async (ctx: ClaimCtx, scope: string, prefix: string, limit: number = CLAIM_PREFIX_BATCH): Promise<boolean> => {
    const rows = await ctx.db
        .query("idempotencyClaims")
        .withIndex("by_scope_key", (q) => q.eq("scope", scope).gte("key", prefix).lt("key", prefixEnd(prefix)))
        .take(limit);

    await Promise.all(rows.map(async (row) => await ctx.db.delete("idempotencyClaims", row._id)));

    return rows.length >= limit;
};

/** {@link releaseClaimsWithPrefix} for what a deletion left past its first batch: one batch per call, rescheduling itself while batches come back full. */
export const purgeClaimsWithPrefix = internalMutation
    .input({ prefix: v.string().max(200), scope: v.string().max(200) })
    .output(v.null())
    .mutation(async ({ args: { prefix, scope }, ctx }) => {
        if (await releaseClaimsWithPrefix(ctx, scope, prefix)) {
            // Retried with no cap: once the owner of these claims is gone, nothing else would find them again.
            await runAfterWithRetry(ctx.scheduler, 0, internal.lib.claim_once.purgeClaimsWithPrefix, { prefix, scope }, CLEANUP_RETRY);
        }

        return null;
    });

// ─── Mutations, for callers outside a transaction (HTTP actions, actions) ─────

const vClaimArgs = {
    key: v.string(),
    leaseMs: v.optional(v.number()),
    onLapse: v.optional(v.object({ args: v.optional(v.string()), target: v.string() })),
    scope: v.string(),
    ttlMs: v.number(),
    userId: v.optional(v.string()),
};

/** {@link claimOnce}, or {@link claimLease} when `leaseMs` is given. */
export const claimKey = internalMutation
    .input(vClaimArgs)
    .output(v.boolean())
    .mutation(async ({ args: { key, leaseMs, onLapse, scope, ttlMs, userId }, ctx }) => await claim(ctx, scope, key, { leaseMs, onLapse, ttlMs, userId }));

/** {@link claimKey} that answers with the claim's `claimedAt` (for {@link releaseKey}'s `claimedAt`), or `null` when the key is held. */
export const claimKeyFenced = internalMutation
    .input({
        key: v.string(),
        leaseMs: v.optional(v.number()),
        onLapse: v.optional(v.object({ args: v.optional(v.string()), target: v.string() })),
        scope: v.string(),
        ttlMs: v.number(),
        // Another claim that already stands for the same work (a key scheme this one replaced): while it is held the key is refused.
        // Checked in the same transaction as the claim, so the two cannot disagree.
        unlessHeld: v.optional(v.object({ key: v.string(), scope: v.string() })),
        userId: v.optional(v.string()),
    })
    .output(v.union(v.null(), v.number()))
    .mutation(async ({ args: { key, leaseMs, onLapse, scope, ttlMs, unlessHeld, userId }, ctx }) => {
        if (unlessHeld && (await hasClaim(ctx, unlessHeld.scope, unlessHeld.key))) {
            return null;
        }

        return await claimFence(ctx, scope, key, { leaseMs, onLapse, ttlMs, userId });
    });

export const completeKey = internalMutation
    .input({ key: v.string(), scope: v.string() })
    .output(v.null())
    .mutation(async ({ args: { key, scope }, ctx }) => {
        await completeClaim(ctx, scope, key);

        return null;
    });

/** Attempts of {@link retryReleaseKey} before it gives up loudly. */
export const RELEASE_RETRY_MAX_ATTEMPTS = 6;

/** Delay before retry `attempt` (1-based) of a failed release: 5 s, then tripling. */
export const releaseRetryDelayMs = (attempt: number): number => 5000 * 3 ** (attempt - 1);

/**
 * A release that failed, tried again later. For a claim that outlasts any retry window
 * ({@link TRIGGER_DELIVERY_CLAIM_TTL_MS}) a lost release means the sender can never redeliver the work, so
 * the failure is rescheduled with backoff instead of logged. Idempotent: releasing a gone claim, or one
 * a newer holder replaced (`claimedAt`), deletes nothing. After {@link RELEASE_RETRY_MAX_ATTEMPTS} it throws,
 * so the job fails visibly.
 */
export const retryReleaseKey = internalMutation
    .input({ attempt: v.number(), claimedAt: v.optional(v.number()), key: v.string().max(1024), scope: v.string().max(200) })
    .output(v.null())
    .mutation(async ({ args: { attempt, claimedAt, key, scope }, ctx }) => {
        try {
            await releaseClaim(ctx, scope, key, claimedAt);
        } catch (error) {
            console.error(`[claim-once] Release of ${scope} claim failed (attempt ${String(attempt)} of ${String(RELEASE_RETRY_MAX_ATTEMPTS)}):`, error);

            if (attempt >= RELEASE_RETRY_MAX_ATTEMPTS) {
                throw error;
            }

            await ctx.scheduler.runAfter(releaseRetryDelayMs(attempt + 1), internal.lib.claim_once.retryReleaseKey, {
                attempt: attempt + 1,
                claimedAt,
                key,
                scope,
            });
        }

        return null;
    });

/**
 * {@link hasClaim} as a read, for a caller that wants to refuse before it does any work. Taking the claim is still the atomic step.
 * With `claimedAt`, only the claim taken at that time counts: a holder asks whether its own claim still stands.
 */
export const claimHeld = internalQuery
    .input({ claimedAt: v.optional(v.number()), key: v.string(), scope: v.string() })
    .output(v.boolean())
    .query(async ({ args: { claimedAt, key, scope }, ctx }) => {
        const heldAt = await claimedAtOf(ctx, scope, key);

        return heldAt !== null && (claimedAt === undefined || heldAt === claimedAt);
    });

export const releaseKey = internalMutation
    .input({ claimedAt: v.optional(v.number()), key: v.string(), runOf: v.optional(v.string()), scope: v.string() })
    .output(v.null())
    .mutation(async ({ args: { claimedAt, key, runOf, scope }, ctx }) => {
        await releaseClaim(ctx, scope, key, claimedAt, runOf);

        return null;
    });

/**
 * The `ttlMs` that makes {@link holdClaim} keep a claim for `runMs` counted from `now`. `holdClaim` counts from the claim's `claimedAt`,
 * which is earlier for a job that started late, so the time since the claim is added: the hold then runs from the start of the job.
 */
export const holdTtlFrom = (claimedAt: number, runMs: number, now: number = Date.now()): number => runMs + Math.max(0, now - claimedAt);

/**
 * {@link holdClaim} for a caller outside a transaction. `true` while the claim `claimedAt` still holds the key (it was stretched
 * to `ttlMs`); `false` when another claim has taken the key, which the caller must then leave alone.
 */
export const holdKey = internalMutation
    .input({ claimedAt: v.number(), key: v.string(), scope: v.string(), ttlMs: v.number(), userId: v.optional(v.string()) })
    .output(v.boolean())
    .mutation(async ({ args: { claimedAt, key, scope, ttlMs, userId }, ctx }) => await holdClaim(ctx, scope, key, claimedAt, ttlMs, userId));

/** Lapsed leases handled per tick; the rest wait a minute. */
export const LAPSE_REAP_BATCH = 50;

/**
 * Leases past their deadline and never completed: schedule each `onLapse`
 * compensation with the claim's key added, then clear the lease so it runs once.
 * The claim itself stays, so the work is still refused. Every cron tick.
 */
export const reapLapsedClaims = internalMutation
    .input({})
    .output(v.number())
    .mutation(async ({ ctx }) => {
        // `gt(0)`: rows without a lease must not match the range.
        const lapsed = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_leaseExpiresAt", (q) => q.gt("leaseExpiresAt", 0).lte("leaseExpiresAt", ctx.now))
            .take(LAPSE_REAP_BATCH);

        for (const row of lapsed) {
            if (row.onLapse) {
                const args = row.onLapse.args ? (JSON.parse(row.onLapse.args) as Record<string, unknown>) : {};

                await ctx.scheduler.runAfter(0, row.onLapse.target, { ...args, claimKey: row.key });
            }

            await patchRow(ctx.db, "idempotencyClaims", row, { leaseExpiresAt: undefined, onLapse: undefined });
        }

        return lapsed.length;
    });

/** Drop expired claims — one bounded batch, rescheduling itself while batches come back full (from the cron tick). */
export const purgeExpiredClaims = internalMutation
    .input({})
    .output(v.number())
    .mutation(async ({ ctx }) => {
        const expired = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_expiresAt", (q) => q.lt("expiresAt", ctx.now))
            .take(CLAIM_PURGE_BATCH);

        await Promise.all(expired.map(async (row) => await ctx.db.delete("idempotencyClaims", row._id)));

        if (expired.length === CLAIM_PURGE_BATCH) {
            await ctx.scheduler.runAfter(0, internal.lib.claim_once.purgeExpiredClaims, {});
        }

        return expired.length;
    });
