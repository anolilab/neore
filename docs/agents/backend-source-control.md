# Source control: the long rules

The reasoning behind `backend/lunora/source-control/AGENTS.md`, where the short rules are.

## Stack merge

**Stack merge** (`stack-merge*.ts`, `drivers/github-stack.ts`) — merging a pull request of a stack lands every open one below it,
so the person confirms that list (each with its head) and the base branch and commit; the host's call (`merge-async`) pins only the
top head, so `stackChange` (pure, shared by web and the agent) re-reads the stack in `beforeWrite`, immediately before the PUT, and
refuses (`stack_changed`, nothing sent) on any difference in members, order, heads or base. The driver trusts no order: members must
form the chain of branches and match the host's `size`, else the read throws. `bypass_rules` is the literal `false` in the driver
and is no argument anywhere; `merge_action` is left to the host. A push below the top, or to the base, after the PUT and before
the host runs the merge is not caught. A 409 is followed only when the waiting merge has our head, method and no bypass. The answer is where the background merge stands (`pending` with
the host's id, `enqueued` is final and not a merge, `failed` with untrusted reason); `merged` only when the host says so, then each
confirmed pull request shown merged at its head is recorded (`recordOwnMergedPullRequest`). Status reads are person-driven, bounded
(`getStackMergeResult`). Auto-merge is refused for a stacked pull request. The agent merges a stack only with `stack` naming the
exact list readPullRequest's `stack.merge` gave; the card shows it, once only.

## PR watch wake

**PR watch wake** (`pr-watch-poll.ts` records, `pr-watch-wake.ts` delivers) — the poller only records owed reasons in
`watchPending`. A new trigger needs its key in the `watch` object (schema, `gdpr.ts`), its reason in `watchPending`, a marker in `markersOf`, and a silent baseline for watches already running (`extended`; `noteAt` and `rebaseHeadSha` are their own: absent means no baseline yet). The base tip is one extra request per poll (`pull.base.sha` does not follow the branch); a merge keeps the watch until its wake is delivered. Comments are asked for only since `noteAt` (`HostDriver.newestNoteAt`, one page, by the time of the last edit; never a bot's, the watcher's or the host's own), so a refused read is caught up by the next. A pass does not wait for a check nobody waits for (`checksOf`): a GitLab pipeline has passed while a child it does not depend on still runs. The baseline is silent but for a conflict, which is owed at the first read: GitHub starts no pull request checks while it stands. The same head is reported failing again only once a re-run is over and a check failed that is not in `failedChecks` (by the host's check id, which a re-run changes; by name where it has none, so such a re-run counts only when a read saw it running), at most `PR_WATCH_MAX_REPEATED_FAILURES` times; `checksRepeats` is part of the `checks` marker. No host says whether a repository has checks at all, so time decides: a head without one for `PR_WATCH_NO_CHECKS_MS` (`noChecksSince`, not counted while it conflicts) is told as `unchecked`, and later heads are not until one has a check. `startWatchWake` is an ACTION: it calls `claimWatchWake` (the lease `watchWakeLeaseUntil`, longer than a queue job
may run), and only after that commits enqueues `runWatchWake` on the jobs queue under a claim-once id; a failed enqueue releases the
lease. In the job, `beginWatchWake` re-checks the lease (its own, still in the future), the watch, the thread (owner, lock, deletion,
no reply streaming, still the owner's alone, not paused since the claim) and charges the round to the daily limits in the same transaction that records the
occurrence (`watchWakeCompleted`, state `running`) and the charged limits (`watchWakeRefund`); a spent limit makes the job wait. A turn
that fails before the model is refunded once (`watchWakeRefund`, only while the charged window is current). A delivered turn is
recorded in `watchWakeCompleted` before settlement; `finishWatchWake` then counts the wake once (against the run it started under)
and clears only the reasons whose occurrence marker is unchanged. A claim that finds an unsettled occurrence never generates again
for it. A failed turn is recorded in `watchWakeFailure` with the cooldown as retry spacing; the watch stops at the third failure in
a row or at once on a terminal error. The claim refuses a chat model that is no longer available (noted once on `watchWakeFailure`, no job). The turn is fenced to its lease: before every tool call and after every step `wakeFenceHolds` must still say the lease is its own, in the future, the watch running and the chat takable, else the turn stops (`fencedWatchWake`: nothing counted, lease released, reasons pending, occurrence kept model-reached). Locking, deleting or REPLYING in the chat waits while a lease is held (`agent/wake-lease.ts`, `chat/http.ts`). The agent
tools `watchPullRequest` and `unwatchPullRequest` (both ask by default, never always-allow) use the same linked-pull-request gate. **A chat on a computer** (`threads.runner = "host"`, watched through Neore's own tool `watch_pull_request`, `acp/own-tools.ts`) has no cloud model to wake: `claimWatchWake`, after the same checks (lease, pause, cap, cooldown, retry time, `wakeableThread`, sharing, another watch's lease) and before the model and account checks, writes ONE `pull_request_watch` inbox notice (title `repository#number`, body the reason KEYS, comma-separated, never prose: the web words them in each language, `useNotificationBody`, and push words them in English from `REASON_TEXT` through `watchReasonsOf`, both in `pr-watch-logic.ts`; an account that is closed or gone gets no notice and no wake counted, a guest does; `notify`, so a failed write rolls the claim back and the reasons stay pending) and settles the wake in that transaction with `settledPatch` (`wakes + 1`, `lastWakeAt`, reasons cleared). It takes no lease, enqueues no job, charges no round, calls no model and writes nothing into the chat, and answers null.

## Snoozed until its pull request changes

**Snoozed until its pull request changes** (`pr-snooze.ts`, `pr-snooze-logic.ts`, `pr-snooze-poll.ts`) — the owner's choice
`until: "pullRequestChange"` on a chat with an open linked pull request. Stored as `threads.snoozePullRequestSince` (when it was chosen, so an
offline choice counts from then) beside a `snoozedUntil` a year ahead. That time is real: an older client hides the chat with it, and the chat
comes back by it if every read were lost. No client prints it (`snoozeEndOf`, `snoozeLineOf`).

- **One column decides.** `snoozePullRequestSince` is cleared by every wake (`wokenThreadFields`), by any other snooze and by "Unsnooze". A link
  still carrying `snooze` for it is released by `followersOf` before the host is asked, so no wake path needs to know the links. A chat found
  archived or in the trash ends its snooze there, without a mark, or it would come back from there hidden.
- **Reads.** `pollSnoozedPullRequest` leases ONE read for all of the person's links on the pull request; the answer is judged per link, against
  that chat's own `since`. The interval is the watch's (3 minutes) per ten pull requests waited on, a failed read waits the lease (10 minutes),
  and five failures in a row that retrying cannot cure wake the chat as `unreadable`. `dispatchDueSnoozes` in the housekeeping sweep restarts a
  lost chain. A signed webhook of a watched repository moves the next read forward (`hurrySnoozedReads`), within the same rate.
- **First look.** It records silently, and reports what the host's times put after the snooze: a review, a comment, finished checks
  (`CheckSummary.finishedAt`, GitHub and GitLab), a merge. No host gives the time of a push, so "last changed" more than 5 seconds after the
  snooze is reported as `updated`. Azure DevOps gives no finish time for checks: ones that finish before the first look there are its baseline.
- **The end of the pull request** recorded by anything else (the state sweep, a status read) wakes the chat through the `pullRequestThreads`
  trigger. The owner's own merge goes through `recordOwnMergedPullRequest`, which first lets the chats go: only one with nothing else to wait on
  comes back.
- **The mark** (`threads.snoozeWake`) is fixed words, the number and the repository; `markThreadViewed` removes it. A locked chat's stub keeps
  only the reason. A time snooze ends without a notification, and so does this one.
- A pull request linked while the chat is snoozed is waited on too (`waitOnNewLink`), and only what happens after the link counts (`countsFrom`).

## Findings and the review queue

Tables `pullRequestFindings` (one row per person and pull request, the repository lower-cased) and `reviewQueueSkips`. Both are shard-local, exported, erased with the account, and swept by the hourly housekeeping (`sweepFindings`, `sweepQueueSkips`).

- **Who writes.** The guide's save is the only writer of findings and of the reading (`foldIntoStore`, inside `saveGuide`, after `isRunning`), so a redelivered job folds nothing and a dismissal made during a run stays. A person's own call changes a finding's standing (`dismissFinding`, `reopenFinding`, `addFindingToReview`), and so does the host's confirmation of a review (below). The model's answer is input: `assembleGuide` keeps a comment only on a line the diff shows, maps `earlier` ids back through the short ids that were sent (an id that was not sent is gone), and reads an unknown severity as none. It returns label proposals only; a comment is a finding.
- **Short ids.** The prompt shows open findings as `f1`, `f2`, inside the evidence block. A cloud job keeps the map in memory; a computer's guide stores it on the guide row (`earlierSent`), since its answer is read long after the prompt was built. The host prompt adds findings only after its files fit, so a finding never costs a file.
- **What was read** is counted from what was sent: `read` (driver patch whole and sent whole, an empty patch too), `cut`, `not_sent`, `mechanical`, `no_diff`. `fixed` needs the answer and a `read` file. A line the diff does not show is not "did not move": `earlierOf` keeps "no line given" (the stored line, sent with the short id, is judged) apart from "a line the diff does not show" (`shown: false`), and `lastReadSha` moves only when the judged line is shown on that side by this patch. Otherwise the finding stays open and unmoved, "not read again". A computer's reading has `readCount: null` and no unread list, and its agent's "fixed" settles nothing: which files it read is not known. It may move an open finding to a line the diff shows.
- **Folding.** A proposal matches only findings stored before this answer (same path, side, normalised title), each at most once, the nearest line first; the same words at the same line twice in one answer are one finding, at two lines two. A renamed file (`previousPath` on the sent files) takes its open findings to the new path. A dismissed or posted finding stays as it is when proposed again.
- **In the review, posted.** A finding stores `draftCommentId`, never a flag: `getFindings` answers `inReview` from the live draft (same transaction, same person), so a deleted comment or a discarded review makes it false and `addFindingToReview` works again. When the host confirmed a review (`finishDraftSubmit`, and the comments a stopped review did post in `releaseDraftSubmit`) the open findings whose comment went out become `posted` with `settledSha`: not open, never sent to the model as an earlier finding, counted with the settled ones when room is made, and still `posted` when proposed again.
- **Dismissing.** A finding that sits in the review draft is taken out of it (`deleteDraftCommentFor`, same transaction), and is not dismissed while that review is being submitted. A thread's dismissal posts one reply: `claimThreadReply` writes the claim into the row before anything goes out, so a second request or tab is answered `busy`. `settleThreadReply` ends the claim: `posted`, `refused` (nothing went out; only a write that left counts as sent, `watchedRequest`) or `unsure`. A claim that is unsure, or older than `REPLY_LEASE_MS`, is never taken for a posted one nor posted over: the next try reads the thread (`readReply`), resolves it when the reply is there, posts it when it is not, and answers `unclear` when the thread was not found or not read whole, or the person wrote something else in it since. The page and the export see only `isReplyUnsure`, and such a thread stays open.
- **Arrival.** `first` without an earlier reading; `late` for an equal patch hash, `new` for a different one. "Not in the earlier reading" is known only when that reading kept its hashes, did not cut its unread list, left no file out, and came from the cloud.
- **Row bound.** 1,000,000 bytes: the hashes go first (absent, not empty), then the unread list is cut with `unreadCount` kept, and last the oldest settled findings. 100 findings (oldest fixed, left or posted, then oldest dismissed; only when nothing else is left do the oldest open ones go), 200 thread dismissals.
- **Export.** Findings, thread dismissals and the last reading (which files were read, the unread list, the fingerprints) are exported, five rows a step; a row is bound to the row bound above.
- **Expiry.** 90 days after the last write, 14 days once the pull request was seen merged or closed (`getPullRequest`, for every driver).
- **Queue facts.** `getQueueFacts` is one GraphQL search (capability `inbox.reasons`, driver member `listQueueFacts`, GitHub only); the search text and login are variables, an entry the account cannot see is left out, and anything not told is `unknown` or `null`. A skip is clamped to now..48 hours, 200 a person.
