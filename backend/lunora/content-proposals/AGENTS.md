# CONTENT PROPOSALS — AGENT NOTES

The rules for working in `backend/lunora/content-proposals/` (suggested changes to shared skills and rule files).

## INVARIANTS

- Two `.global()` tables: `contentProposals` (the header: ids, base revision, hash, status; no text) and
  `contentProposalBodies` (the suggested text, one per header, written once, never patched). Both are unpoliced: every access is a
  procedure that decides the viewer from the item's access, re-read on the primary. Return fields, never rows.
- Writes go through `rows.ts`. A header leaves `pending` once (`settleProposal`, a `patchIf` on the state and the claim read).
  An accept claims (`claimProposal`, `claimedAt`) BEFORE it writes the item, so a reject or withdraw meanwhile loses; the claim
  lapses after `CLAIM_TTL_MS`.
- The per-item and per-person caps are counted before the insert, so simultaneous suggestions can pass them by one each.
- A suggestion is bound to the revision it was written against. An item that moved makes it `stale`; nothing is merged.
- Accept order (`skills/proposals.ts`): read on the primary; a CLAIMED suggestion whose content the target already holds past the
  base is marked accepted, whatever is asked (a crash between the write and the mark heals); else claim, one guarded write on the
  target, never retried in a loop, the revision, the mark, the history row. Never the proposer's own decision.
- Caps and ages are in `limits.ts`. A text goes 30 days after the decision, at once on withdrawal, expiry and void; a header once
  it is as old as a sharing event may get. An item that stops taking suggestions, or starts again, queues
  `voidItemProposals`, which takes a claimed one again after its claim; the daily
  `voidUntakenProposals` settles what that missed (a failed queueing, one being applied then).
  A job may come late, so a decision checks for itself (`takesSuggestion`, `takesRuleFileSuggestion`): `suggestingSince` / `ruleFileSuggestingSince` void an earlier period's.
- Account erasure (`gdpr.ts`): suggestions against the account's items go, its pending ones go, its decided ones are
  pseudonymised. A deleted organization's go through its queued erase. A merge moves all user columns.
- One call of a job or an erase step is one page of one kind of work: keep it under 50 D1 statements.
