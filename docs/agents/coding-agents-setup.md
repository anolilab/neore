# Coding agents: repository setup, approval and the key hand-over

Reference for `backend/lunora/coding-agents/AGENTS.md`.

## Approval

- Setup (`.neore/setup`) runs only for a commit a person approved. `approveRepoSetup` stores the repository (clone form,
  GitHub names lower-cased, `approvalRepoKey`) and the commit id in `aiUserPreferences.codingAgentSetupApprovals`
  (capped at `MAX_SETUP_APPROVALS`, written only by the server; the field is named `setupSha`). The approval covers the
  whole checkout at that commit, not the script alone: the script calls the repository's build tooling. It does not
  cover what the build downloads. `listSetupApprovals` and `revokeRepoSetup` list and withdraw; a withdrawal affects
  runs that start afterwards.
- `startRun` writes the approved ids of the run's repository to `APPROVED_SETUP_PATH`. The script reads
  `git rev-parse HEAD` and skips setup when it is not listed (no file: none approved). A link that leads outside the clone
  also skips it. The run log names the reason; the agent still starts.

## The sandbox is not trusted after the agent starts

The agent runs as the runner's user, so every file in the run directory and every log line is writable by it once it runs.

- When the script skips setup for lack of approval it writes the verified commit to `SETUP_UNAPPROVED_PATH`. The poll prints
  it only beside the key request, and `pollRun` accepts it only as a commit id.
- The first poll about to send the key calls `claimKeyHandover`: it stores the approval request once (`setupApprovalSha`),
  closes approval intake for good (`setupApprovalClosed`), and grants the key only if no offer is open or delivered
  (`keyHandover`: `offering`, `sending`, `delivered`). Only a run the backend registered for the delayed hand-over
  (`keyProtocol`, set by `claimRun` before its script exists) takes part: a run of the earlier script already has its key and
  may be running its agent, so its sandbox's requests and records are ignored whatever its log shows.
- `markKeySending` is recorded just before the publish runs, and refuses it for a run that is no longer running (cancelling
  and releasing the key meet there): from then on the key may have been delivered, so the offer
  never lapses and is never made again. An offer that never reached it lapses after `KEY_OFFER_LEASE_MS`.
  `settleKeyHandover` records delivery, or an offer that did not deliver (a refusal, or a failure before anything was
  sent), which can be offered again while the script still asks. A publish that threw after sending is unconfirmed
  (`KeyHandoverUnconfirmed`): the run ends rather than wait, and no second key is offered.
- Approving or revoking needs the request's own live sign-in as the owner (`requireOwnSignIn`, from `callerSignInStanding`): an
  admin acting as them, a browser extension's grant, a token with no session and an ended session are refused.
- Never derive approval or key state from the display log or from a sandbox file after the first claim.
- The view carries `setupApprovalNeeded`; the web card (`setup-approval-button.tsx`, keyed by run) calls
  `approveRepoSetup` with the run, which clears it. The run it is shown on has already started without setup.

## Hand-back and output

- Setup runs as `neore-setup` with `.git` kept out of the hand-over and read-only; its output goes through a collector
  that keeps the last 1 MiB; disk space and directory entries are reserved and freed before the key is requested.
- The take-back only chowns what the setup user owns and stops the run on any other owner or a failed check; every
  command of the hand-back has a timeout and the sum is inside `SETUP_RESERVE_S` (`commands.test.ts` runs the section
  with stubs and checks the exact sequence).

## Audit and export

- A grant or withdrawal is written to `aiUserPreferences.codingAgentSetupApprovalAudit` in the same patch as the approvals
  themselves (a transactional outbox: no change, no entry). Both fields are left out of the generic preference snapshot,
  and a write that changes only them adds no generic history row. `publishSetupApprovalAudit` (scheduled by the mutation,
  idempotent per entry id) publishes each entry to `documentHistory` as table `codingAgentSetupApprovals`, then marks it.
- The data export walks the account's runs page by page (`collectCodingAgentRunsForExport`, `collectAllCodingAgentRuns`), one
  workflow step per page, so every run and every unanswered `setupApprovalSha` is included.
- Settings → Agent → "Approved repository setups" (`setup-approvals-settings.tsx`) lists and revokes approvals.
