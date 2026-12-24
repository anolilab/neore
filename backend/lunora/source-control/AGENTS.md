# SOURCE CONTROL — AGENT NOTES

## INVARIANTS

- **Hosts** (`open-host.ts`, `driver.ts`, `capabilities.ts`) — an action reaches a Git host through `await openHost(ctx, userId)`: it
  returns the `driver` and `readToken`, which reads the token only when called, so refuse on capabilities (`requireCapability(driver, …)`)
  and on input first. Take both from one call: a token must never go through another host's driver. What a host can do is a member of
  the capability report; a new kind of host call is a member of `HostDriver`, optional when some host lacks it. Do not add new uses of
  `DEVELOP_DRIVER`, `resolveGithubToken` or `drivers/*` outside it. Still tied to the one host: links and link search (`pr-threads.ts`,
  `pr-reference.ts`), row keys (`DEVELOP_DRIVER.webOrigin`), rule files, and opening a pull request from a commit or a coding-agent run.
- **Connected servers** (`host-connections.ts`, table `sourceControlConnections`) — an access token is bound to the `origin` and
  `basePath` it was saved for: no write changes the address of a stored row, and connecting the same server again needs a new token.
  `connectHost` parses the address (`host-address.ts`: https, no private address), then tries the token on the host (`drivers/<host>-token.ts`,
  answers in `token-check.ts`) and stores it only on `ok`. A new host adds its literal to `vConnectedHostKind` and its check to `TOKEN_CHECKS`.
- **Azure DevOps** (`drivers/azure*.ts`) — the organization is the server's `basePath`; its old `visualstudio.com` address is read as `dev.azure.com/<organization>`. A token the host does not take gets a sign-in page (302, 203 or 200), or data as "Anonymous" where a project is public: every request goes through `context.ask`, and `readMe` refuses that id. Files and commits are read by commit pair, patches are made here (`azure-diff.ts`), a merge counts only once it has run, and every value in a WIQL query is `quoted`.
- **Develop review** (`backend/lunora/source-control/`, develop-mode.md) — the draft is the
  `reviewDrafts` row, server-side so a reload or second device sees it. `submitReview` claims it
  first (`submittingAt`, a 60 s lease; edits are refused meanwhile), posts ONE host call, and
  clears the draft only on a confirmed review (`submit-review.ts` fixes the order). A host without a batched review takes it in parts, none started after `startBy`: a driver that stops with some comments posted answers `stopped` instead of throwing, so no 401 retry posts them again, and `releaseDraftSubmit` takes exactly those off the draft. The claim
  returns its `submittingAt` as a lease token: finish and release act only while the row still
  holds it, and a finish that fails after the host accepted is still `ok`. A 401 on a write gets
  one token renewal and one retry (the host did nothing); no other write is repeated. A refusal
  keeps it (`rejected`, the host's reason is untrusted text); an answer that never came is
  `unconfirmed` — the host may hold the review, so the UI says to look there before resubmitting.
  Comment lines mean something only on the commit the reviewer saw, so a draft with comments
  refuses edits on a newer head (`head_moved`). A reply and a resolve are written at once (the
  review call has no place for a reply). Viewed marks are the host's, read and written through
  GraphQL; a write is never redirected or replayed by the requester.
  **Guides** (`guide-*.ts`, table `pullRequestGuides`): a model's or an agent's answer is INPUT, never
  structure. `assembleGuide` (pure) decides the order (core, dependents, mechanical, not covered), which files are
  mechanical (by name, not the model's say-so), that every changed file lands somewhere, which line ranges exist in
  the diff, and which proposals survive (a comment on a diff line, a label). Applying a comment only writes the
  review DRAFT (`saveDraftCommentFor`); a label has no write. Prompts quote host text with the optimizer's `toJson`
  inside one JSON evidence block. The cloud job runs on the jobs queue under `runJobOnce` (charged to the daily text
  quota); a host guide is a coding-agent turn in the user's checkout, started by ONE transaction (`beginHostGuide`:
  guide row, session, prompt; a refusal throws so none of it stays) and finished by `endHostTurn` →
  `settleHostGuide` → `finalizeHostGuide`, which re-reads the diff and refuses an answer for another head
  (`head_moved`). On a computer limited to some projects the guide is filed under the caller's own project that
  lists the repository and is in its scope (`guideProjectOf`), else it is `out_of_scope`, never "busy". The host prompt is capped in BYTES of the signed call's JSON (`hostPromptBytes`), not characters.

- **Develop freshness** (`backend/lunora/source-control/freshness*.ts`, `webhook.ts`) — the user
  CHOOSES the repositories (`watchedRepositories`, max 20); only those are polled, through the shard tick
  (`dispatchDueRepoPolls` in `runShardTick`, plus `shardSweeps()` as backstop), never a global loop.
  A row is leased by moving `nextPollAt` out; `recordRepoPoll` applies the answer only while the poll's
  `leasedAt` still matches, so an unwatch (row deleted) or a redelivery records and notifies nothing.
  Polling reads `GET /repos/{o}/{r}/pulls` with `If-None-Match` (`HostRequestOptions.ifNoneMatch` is the
  one place a 304 resolves instead of throwing); the login is stored on the row so an unchanged poll is
  ONE request. The first poll is a silent baseline. The webhook route is `onRoutedShard(…, "watch", id)`;
  the handler never parses the body and `acceptWatchDelivery` only sets `dirtyAt` — keep it that way, what
  changed is read from the host with the user's token. `review_request` notifications dedupe on
  origin + repo + number + the pull request's `updated_at`.

- **Agent pull request tools** (`pr-agent*.ts`, `check-log.ts`, `chat/tools/pull-request.ts`) — an agent acts only on a
  pull request LINKED to its thread (`linkedPullRequestsOfThread`); anything else is refused before any host call, and
  the run offers the tools only to a thread that has a link (`buildAgentTools`). Calls use the person's own connector
  token. A job log is a redirect to a signed storage address: the requester answers it (`redirect: "return"`), and
  the driver fetches it WITHOUT the token, only on `isLogAddress` origins, tail only, excerpt capped
  (`LOG_EXCERPT_MAX_CHARS`). Reads are Auto; reply, re-run and edit (title/description, through the driver's `editPullRequest`; a description is never rewritten from a read cut short, nor when it changed since the agent's read (`descriptionRevision`, returned by the read and required with `body`) or between the edit's own check and the write) are Ask by default; merge is in
  `BUILTIN_TOOLS_NEEDING_A_PERSON` with `needsApproval: true` hard-coded, so no override, grant or headless run skips
  the person, and it merges only the head the approved call names.

- **Stack merge** (`stack-merge*.ts`, `drivers/github-stack.ts`) — merging a pull request of a stack lands every open one below it,
  so the person confirms that list (each with its head) and the base branch and commit; the host's call (`merge-async`) pins only the
  top head, so `stackChange` (pure, shared by web and the agent) re-reads the stack in `beforeWrite`, immediately before the PUT, and
  refuses (`stack_changed`, nothing sent) on any difference in members, order, heads or base. The driver trusts no order: members must
  form the chain of branches and match the host's `size`, else the read throws. `bypass_rules` is the literal `false` in the driver
  and is no argument anywhere; `merge_action` is left to the host. A push below the top, or to the base, after the PUT and before
  the host runs the merge is not caught. A 409 is followed only when the waiting merge has our head, method and no bypass. The answer is where the background merge stands (`pending` with
  the host's id, `enqueued` is final and not a merge, `failed` with untrusted reason); `merged` only when the host says so, then each
  confirmed pull request shown merged at its head is recorded (`recordMergedPullRequest`). Status reads are person-driven, bounded
  (`getStackMergeResult`). Auto-merge is refused for a stacked pull request. The agent merges a stack only with `stack` naming the
  exact list readPullRequest's `stack.merge` gave; the card shows it, once only.

- **PR watch wake** (`pr-watch-poll.ts` records, `pr-watch-wake.ts` delivers) — the poller only records owed reasons in
  `watchPending`. A new trigger needs its key in the `watch` object (schema, `gdpr.ts`), its reason in `watchPending`, a marker in `markersOf`, and a silent baseline for watches already running (`extended`). The base tip is one extra request per poll (`pull.base.sha` does not follow the branch); a merge keeps the watch until its wake is delivered. `startWatchWake` is an ACTION: it calls `claimWatchWake` (the lease `watchWakeLeaseUntil`, longer than a queue job
  may run), and only after that commits enqueues `runWatchWake` on the jobs queue under a claim-once id; a failed enqueue releases the
  lease. In the job, `beginWatchWake` re-checks the lease (its own, still in the future), the watch, the thread (owner, lock, deletion,
  no reply streaming, still the owner's alone) and charges the round to the daily limits in the same transaction that records the
  occurrence (`watchWakeCompleted`, state `running`) and the charged limits (`watchWakeRefund`); a spent limit makes the job wait. A turn
  that fails before the model is refunded once (`watchWakeRefund`, only while the charged window is current). A delivered turn is
  recorded in `watchWakeCompleted` before settlement; `finishWatchWake` then counts the wake once (against the run it started under)
  and clears only the reasons whose occurrence marker is unchanged. A claim that finds an unsettled occurrence never generates again
  for it. A failed turn is recorded in `watchWakeFailure` with the cooldown as retry spacing; the watch stops at the third failure in
  a row or at once on a terminal error. The claim refuses a chat model that is no longer available (noted once on `watchWakeFailure`, no job). The turn is fenced to its lease: before every tool call and after every step `wakeFenceHolds` must still say the lease is its own, in the future, the watch running and the chat takable, else the turn stops (`fencedWatchWake`: nothing counted, lease released, reasons pending, occurrence kept model-reached). Locking, deleting or REPLYING in the chat waits while a lease is held (`pr-watch-wake-lease.ts`, `chat/http.ts`). The agent
  tools `watchPullRequest` and `unwatchPullRequest` (both ask by default, never always-allow) use the same linked-pull-request gate.

- **Issue links** (`threadIssueLinks`, `issue-links.ts`, `issue-reference.ts`) — `addMessagesHandler` links the issue links in a
  user row's `typedText` when the row is a person's send (`linkIssues`, default `fromUser`): the owner's, in their own lasting
  thread, never a row `promptCannotBeQuoted` refuses. It reads nothing without a link and never fails the message. `url` is
  BUILT from the parsed parts and is the identity; 5 a message, 20 a thread. An edit links only what the message did not hold
  before, whoever wrote it, so a removed issue stays removed; earlier links stay. A comparison links its parent, a copy or fork
  carries none. The row has no copy of the thread's state: search asks the thread. The export stores them as one object.

- **Issues** (`issue-functions.ts`, `issue-reader.ts`, `drivers/github-issues.ts`) — reads only, stored nowhere. A driver offers them whole or not at all
  (`HostDriver.issues`, capability `issues.read`). The filters become the host's search text, so nothing a person or an address can set enters it raw:
  people must pass `isIssuePerson`, labels and any word that is not plain are quoted (`issueSearch`), and the host's own syntax (`is:pr`, `OR`) is a word
  to look for. A search over a repository the account cannot see answers "no matches": the repository is read in the same request, and that field says
  not found. `rate_limited` carries `retryAt` when the host named it, and the web client sends nothing for that account until then (`use-issues.ts`).
