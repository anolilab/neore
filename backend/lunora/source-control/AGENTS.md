# SOURCE CONTROL — AGENT NOTES

## INVARIANTS

- **Hosts** (`open-host.ts`, `host-drivers.ts`, `driver.ts`, `capabilities.ts`) — an action reaches a Git host through
  `await openHost(ctx, userId, repository)`: it returns the `driver` for the host that address names and `readToken`, which reads the token only
  when called, so refuse on capabilities (`requireCapability(driver, …)`) and on input first. Take both from one call: a token must never go
  through another host's driver. A query or mutation that needs an address's shape or a page's link asks `driverForRepo` (no token). What
  a host can do is a member of the capability report; a new kind of host call is a member of `HostDriver`, optional when some host lacks it.
  Do not add new uses of `DEVELOP_DRIVER`, `resolveGithubToken` or `drivers/*` outside these files. A link becomes an address in
  `pull-request-url.ts` and `issue-reference.ts` only.
- **Connected servers** (`host-connections.ts`, table `sourceControlConnections`) — an access token is bound to the `origin` and
  `basePath` it was saved for: no write changes the address of a stored row, and connecting the same server again needs a new token.
  Removing one ends the account's Develop reads in every open tab: the web removes a server through `use-remove-host-connection.ts` only.
  `connectHost` parses the address (`host-address.ts`: https, no private address), then tries the token on the host (`drivers/<host>-token.ts`,
  answers in `token-check.ts`) and stores it only on `ok`. A new host adds its literal to `vConnectedHostKind` and its check to `TOKEN_CHECKS`.
- **Azure DevOps** (`drivers/azure*.ts`) — the organization is the server's `basePath`; its old `visualstudio.com` address is read as `dev.azure.com/<organization>`. A token the host does not take gets a sign-in page (302, 203 or 200), or data as "Anonymous" where a project is public: every request goes through `context.ask`, and `readMe` refuses that id. The head of an open pull request is the tip of its source branch (`readPullAtHead`): `lastMergeSourceCommit` trails a push, and until it has caught up nothing the host judged counts (`isSettled`). Files and commits are read by commit pair, patches are made here (`azure-diff.ts`), a review's comments are looked for on the host before they are posted (`azure-submit.ts`), a merge counts only once it has run, and every value in a WIQL query is `quoted`.
- **GitLab** (`drivers/gitlab*.ts`) — a review is staged as draft notes and published once: a failure while staging deletes what this call staged, and
  a server too old to be told WHICH notes to publish (before 19.7) refuses while the person has drafts of their own. The approval comes last, since
  it can let the merge request merge. GitLab runs a line such as `/merge` in a comment or a description (not in a title), so each goes
  out through `plainText`. A manual job is offered to be started only when GitLab says that it deploys to no environment.
- **A repository's name** (`repo-address.ts`) — `owner/name` on the connector's host, the server's own address and the project's path on any
  other (`gitlab.com/group/project`). Every `repository` argument, row and link holds that one string, and a driver takes and returns it whole:
  never cut the server off or add a second field for the host. A clone URL becomes that address in `repo-url.ts`, whatever a person names a
  repository by becomes the URLs a project may list it under in `repo-urls.ts`, and the URLs themselves come from the driver (`git.cloneUrl`,
  `remotesOf`), never from string work.
- **Conversation** (`conversation-functions.ts`) — comments on the pull request as a whole, changing one's OWN comment (the driver checks the
  author and that the text is still the one read: a maintainer's token could rewrite anyone's), and letting a held run start, which runs the
  change's code: only one the host still holds for the head the person saw.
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
  review call has no place for a reply). Viewed marks are the host's; for a driver without `listViewed`/`setViewed` Neore keeps them
  (`viewed-marks.ts`) by the content id `readFileVersions` names. A write is never redirected or replayed by the requester.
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
- **Develop freshness** (`backend/lunora/source-control/freshness*.ts`, `webhook.ts`) — the user CHOOSES the repositories (`watchedRepositories`, max
  20); only those are polled, through the shard tick (`dispatchDueRepoPolls` in `runShardTick`, plus `shardSweeps()` as backstop), never a global
  loop. A row is leased by moving `nextPollAt` out; `recordRepoPoll` applies the answer only while the poll's `leasedAt` still matches, so an unwatch
  (row deleted) or a redelivery records and notifies nothing. Polling reads `GET /repos/{o}/{r}/pulls` with `If-None-Match`
  (`HostRequestOptions.ifNoneMatch` is the one place a 304 resolves instead of throwing); the login is stored on the row so an unchanged poll is ONE
  request. The first poll is a silent baseline. The webhook route is `onRoutedShard(…, "watch", id)`; the handler never parses the body and
  `acceptWatchDelivery` only sets `dirtyAt` — keep it that way, what changed is read from the host with the user's token. `review_request`
  notifications dedupe on origin + repo + number + the pull request's `updated_at`.
- **Agent pull request tools** (`pr-agent*.ts`, `check-log.ts`, `chat/tools/pull-request.ts`) — an agent acts only on a
  pull request LINKED to its thread (`linkedPullRequestsOfThread`); anything else is refused before any host call, and
  the run offers the tools only to a thread that has a link (`buildAgentTools`). Calls use the person's own connector
  token. A job log is a redirect to a signed storage address: the requester answers it (`redirect: "return"`), and
  the driver fetches it WITHOUT the token, only on `isLogAddress` origins, tail only, excerpt capped
  (`LOG_EXCERPT_MAX_CHARS`). Reads are Auto; reply, resolve (the thread is first found ON that pull request, since a host may take its id alone), re-run and edit (title/description, through the driver's `editPullRequest`; a description is never rewritten from a read cut short, nor when it changed since the agent's read (`descriptionRevision`, returned by the read and required with `body`) or between the edit's own check and the write) are Ask by default; merge is in
  `BUILTIN_TOOLS_NEEDING_A_PERSON` with `needsApproval: true` hard-coded, so no override, grant or headless run skips
  the person, and it merges only the head the approved call names.
- **Texts and uploads** (`HostDriver.textRules`, `media*.ts`) — links in a text come from rules the driver gives as DATA; the page builds Markdown links, never HTML. An upload is read by the
  HTTP route under a signed ticket: the token goes to `apiOrigin` only, a storage address without it, and the kind is told by the first bytes (`media-kinds.ts`; no SVG).
- **Labels, reviewers, branches** (`labels-reviewers.ts`) — one save is one call of the driver, which reads again: the host's state is the answer, never what was asked. A label
  is looked up first where the host would make it up. `deleteSourceBranch` is checked by the DRIVER right before the merge (`branchDeletion`), whatever the page offered.
- **Stack merge** (`stack-merge*.ts`, `drivers/github-stack.ts`) — merging a pull request of a stack lands every open one below it: the person
  confirms the exact list, `stackChange` re-reads it in `beforeWrite` and refuses any difference, and `bypass_rules` is the literal `false`, no
  argument anywhere. Read [the whole rule](../../../docs/agents/backend-source-control.md#stack-merge) before changing it.
- **PR watch wake** (`pr-watch-poll.ts` records, `pr-watch-wake.ts` delivers) — the poller only records owed reasons in `watchPending`; a wake
  is leased (`watchWakeLeaseUntil`), charged and recorded in ONE transaction, and fenced to its lease before every tool call and after every step. A chat on a computer (`threads.runner = "host"`) has no turn: its claim writes one `pull_request_watch` inbox notice (body: reason keys, worded by each client) and settles the wake itself (counted, reasons cleared, no lease, job or round; nothing for a closed account).
  A new trigger needs its key in the `watch` object (schema, `gdpr.ts`), its reason in `watchPending`, a marker in `markersOf`, and a silent
  baseline for watches already running (`extended`; the comment and rebase keys are their own). Read [the whole rule](../../../docs/agents/backend-source-control.md#pr-watch-wake) before changing it.
- **Snoozed until its pull request changes** (`pr-snooze*.ts`) — no run and no message: only the snooze ends. `threads.snoozePullRequestSince` alone decides (every wake
  clears it); `pullRequestThreads.snooze` holds what was seen, one lease for all of a person's chats on that pull request, and is let go before the next read when the
  thread no longer waits. It uses the watch's reader and give-up rule, never its columns. A new trigger is a reason in `chat/snooze-validators.ts`, a rule in
  `pr-snooze-logic.ts` (what came between the snooze and the first look must count), and words on web and phone. [Whole rule](../../../docs/agents/backend-source-control.md#snoozed-until-its-pull-request-changes).
- **Issue links** (`threadIssueLinks`, `issue-links.ts`, `issue-reference.ts`) — `addMessagesHandler` links the issues in a user row's `typedText` when
  a person sent it (`linkIssues`, default `fromUser`): the owner's, in their own lasting thread, never a row `promptCannotBeQuoted` refuses, nor an address in a fenced code block. It reads
  nothing without a link and never fails the message. `url` is BUILT from the parsed parts and is the identity; 5 a message, 20 a thread. An edit links
  only what the message did not hold before, so a removed issue stays removed. A comparison links its parent, a copy or fork carries none. No copy of
  the thread's state: search asks the thread. The export stores the links as one object. An agent links through `linkIssue` (`issue-agent.ts`): the
  pull request tools' thread rule, asked again in the write, minus temporary and sub-agent chats; hosted trackers only (`readAgentIssueLink`), since it reads strangers' text and a link is clicked; never in a run nobody is at (`BUILTIN_TOOLS_NOT_HEADLESS`), nor for an admin acting as the owner.
- **Kept open after a merge** (`merge-keep.ts`, `threads.keepAfterMerge`) — read by the merge archive alone (`auto-archive.ts#attemptMergedArchive`), at the attempt, and as final as a pin: clearing it later archives nothing for that merge. The agent's tool `keepChatAfterMerge` has `linkIssue`'s gates (`agentLastingThread`, `isOwnersOwnTurn`, not headless) and is offered only while `autoArchiveMergedChats` is on; a choice the OWNER made (`by: "owner"`) is never changed by it. A comparison column's agent marks the chat that holds it too, as a merge archives the chat the link is on.
- **Findings and the queue** (`findings-*.ts`, `queue-*.ts`, tables `pullRequestFindings`, `reviewQueueSkips`) — the guide's comment proposals are findings, folded in `saveGuide`'s own transaction by `foldFindings` (pure; only when that call takes the row); a model sets no id or state beyond fixed-on-a-file-read-whole, and a dismissal is never undone by it, and a finding in a confirmed review is `posted`, never open again (`inReview` is read from the live draft, not stored). What was read is counted from what was SENT (`SentFile`), a computer's reading has no count. A thread dismissal claims its reply in the row BEFORE posting it, then resolves; a claim without an answer is settled by reading the thread, never by posting again. Reading, limits, expiry: [the whole rule](../../../docs/agents/backend-source-control.md#findings-and-the-review-queue).
- **Issues** (`issue-functions.ts`, `issue-reader.ts`, `drivers/github-issues.ts`) — reads only, stored nowhere. A driver offers them whole or not at all
  (`HostDriver.issues`, capability `issues.read`). The filters become the host's search text, so nothing a person or an address can set enters it raw:
  people must pass `isIssuePerson`, labels and any word that is not plain are quoted (`issueSearch`), and the host's own syntax (`is:pr`, `OR`) is a word
  to look for. A search over a repository the account cannot see answers "no matches": the repository is read in the same request, and that field says
  not found. `rate_limited` carries `retryAt` when the host named it, and the web client sends nothing for that account until then (`use-issues.ts`).
- **The text of a changed file** (`file-at-head.ts`, `getPullRequestFileText`) — for the lines around a change, never a general file reader: the path is looked up in the host's list of what the pull request changes, the head is compared before and after, and the content is read by the id the host names (`HostDriver.changedFiles`), at most 600 KB. A client's path is never part of an address, and the text is neither stored nor logged.
- **Work on an issue** (`issue-work.ts`, `issue-prompt.ts`, `develop-chat.ts`) — the issue is read from the host when the chat is made, and its text goes into the first turn as an attached page (`formatPageContextPart`), never as plain or app-written text: that part is quoted, shown as a chip, and counted by every check for text strangers wrote (`computeTaint` included; when that learns a source, raise `TAINT_VERSION`, since stored taints cannot name it). The chat never starts in `full`. Nothing runs until the person sends the request the page puts into the message box. With an agent on a paired computer (`host-turn.ts`, shared with the guide) the whole request is one signed, tainted turn and starts at once, after a dialog that says so; it works in a git worktree of its own unless the person chose the folder itself; check, session, prompt and link are one transaction.
