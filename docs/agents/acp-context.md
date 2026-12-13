# ACP — ACCOUNT GUIDANCE FOR A HOST AGENT — REFERENCE

The rules are summarized in `backend/lunora/acp/AGENTS.md`; this file holds the reasoning and detail. Paths are repo-relative.

A coding agent on a paired computer is told the person's own enabled skills and the thread's project rule files, in one block composed by the backend (`backend/lunora/acp/lib/host-context.ts`). The composer is a pure function: callers pass rows, it reads nothing, logs nothing but counts and sizes, and sends nothing. Wiring it into `/hosts/send` is a later change.

## What goes in

- **Rule files first**, in the project's order within each mode: `always` whole; `glob` whole, headed by its patterns as a condition the agent applies to the files it works on (a glob file with no pattern is skipped; one whose pattern holds secret-shaped text is left out whole and counted in the closing line, since a rewritten pattern would name other files); `auto` as a list of name and one-line description only (`- title — description`: a colon would read as an assignment to the secret scan), because a host agent has no tool to read the text. A blank file is skipped. A legacy `context` arrives as the first `always` file (`projectRuleFiles`).
- **Then skills**, by slug: `/slug`, name, description, instruction text. `{{NAME}}` placeholders stay as written; nothing is filled in.
- **Never**: `config`, `variables` and their defaults, `source` beyond its type, tags, bundled files, anything from `userSettings`. The composer's skill type has no field for them, so a row full of them cannot leak.

## Whose

- Skills: rows whose `userId` is the caller, which the caller has switched on and which are not shared with an organization (`visibility` `organization`: its admins can edit the text), whatever their `source.type`. Never a marketplace install or an organization-shared skill, since both are someone else's text and a host agent approves its own tools.
- A thread under an organization gets no personal skills. Its project's rule files go only to the project's owner (`callerOwnsProject`); a plain member's agent gets none.
- `hostContextAllowed(ctx, organizationId)` is the single plug point for a future managed policy. It returns `true` today. A policy changes that function and nothing else, and never writes into the user's own rows.

## Taint

A sent skill whose `source.type` is not `editor` (a repository import, an upload, or an `official` row, which is a copy of a marketplace skill) sets `tainted`. This is a flag on the composed result only: the composer is not wired into the send path yet, so nothing signs it. Slice 5 will sign it as `taintedBy` on the `acp_send`; that is pending work. What the computer does with a taint that is already signed (host switches, takeovers and the pull-request guide's send carry one today) is: on `acp_send` and `acp_start` it marks the session for as long as the process runs, never answers its permission requests in a batch, and lets no other device allow one (a decline still works), while "Always allow" stays refused for every coding agent. It marks a start that restores or forks a saved session the same way, whatever it signs, since it cannot know what that context holds. The backend keeps the taint on `acpSessions.taintedBy` (`queueHostTurn` merges each send's taint into it) and the restore on `acpSessions.restored`, and offers the web and phone a decline alone for such a session. Detail: `packages/device-core/AGENTS.md`. Skills left out for size do not count. Rule files carry no provenance (the project's owner wrote or imported them), so they never set it.

## Size

`HOST_CONTEXT_MAX_BYTES` (64 KiB, `acp/lib/constants.ts`) counts UTF-8 bytes of the final text. Entries go whole or not at all: one over the remaining budget is left out, counted in a closing line ("N more are in the app, not sent: size."), and a later, smaller one may still fit. The budget reserves room for the replacement line and the closing line, so the set chosen never depends on what was sent before and the text always fits.

## Text hygiene

- Control characters other than tab, line feed and carriage return are removed (the computer refuses a context holding them).
- Every entry goes through `lib/secret-redaction.ts`; a match is replaced, and the closing line counts the entries it happened in.

## Digest, replacement, withdrawal

- `digest` is the SHA-256 of the guidance itself, without the replacement line, so the same set always has the same digest.
- With `previousDigest`: an equal digest gives `text: ""`; a different one is led by the replacement line; an empty set (no eligible entry at all) gives the withdrawal ("no guidance is configured now; earlier guidance no longer applies") once, then `""`. A set whose every entry is over the budget is not empty: it gives the closing line alone ("N more are in the app, not sent: size.") through the same digest and replacement handling.
- Without `previousDigest`, an empty set gives `""`: nothing was sent, so nothing is withdrawn.
- `sent` and `tainted` describe the current guidance, also when `text` is `""` because the digest is unchanged: the session already holds that guidance, and a tainted session stays tainted.
- A withdrawal is a request to the agent, not a revocation: its earlier context still holds the old text for the life of the session. Documentation and the UI say so.
