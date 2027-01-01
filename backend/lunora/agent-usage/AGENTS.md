# AGENT USAGE — AGENT NOTES

What Claude Code, Codex, Pi and OpenCode used on a person's own computers, also outside Neore: numbers per day, counted on each computer from the agents' own
logs (`packages/device-core/src/token_usage/`) and posted to `POST /hosts/agent-usage` (`http.ts`).

## CONSENT AND PRIVACY

- **Off by default, and only the app's own window on that computer turns it on.** The backend cannot check that a person did so. It therefore has no
  procedure, setting, flag or signed call that turns it on or asks a computer to report, and must never get one.
- **Numbers and names of a closed form only.** `post.ts` refuses a whole post for one key or value it does not know; it never strips one. Never add a free
  text, a path, a folder, a project, a session id or a message id.
- A model's name in a log is free text. The computer's reader names only models of the public price list (`GET /v1/agent-prices`), else `other` or `unknown`. The
  backend holds a post to the form of such an id (`modelIdOf`: no `/`, `@` or long number, at most 64 characters), not to the list: a model can leave the list while
  its days are still sent. So a plain word would pass here, and keeping it on the computer is the reader's rule.
- `checkCode` is a hash over the agents' own random ids. It never leaves the backend: not to a page and not into the export.
- No log line, error or answer repeats anything of a post.

## NEVER CHARGED

- The costs are estimates of what a person pays somebody else. No credit, limit, quota or organization report reads `agentUsageDaily`, and none may.

## WHOSE ROWS A POST TOUCHES

- Signed under its own domain, `agent_usage`. The sender needs a core function that signs nothing else (`DeviceCore.signAgentUsage`, with
  `Domain::AgentUsage`, prefix `neore-device:agent_usage:v1\n`): only a payload that names this computer and has the keys listed in `http.ts`.
- `ingest.ts` reads the device again from the primary in the writing mutation. Rows are written and deleted by the owner's id AND the device's id. Only the desktop app
  itself may post (`isDesktopApp`). A report writes nothing once the account's deletion has begun, or after one that failed.
- **A switch-off is always taken from a live, paired computer**, also while the account's deletion is open or has failed: ask no such question in `clearAgentUsage`. Only
  the access check that every signed post of a computer passes (`acp/http.ts#deviceAccessRefusal`) can hold it up.
- **A post is about the agents it names** (`agents`): it replaces, or takes back, their rows alone, and one with a row of another agent is refused. Without the key a report is about Claude Code and Codex, which is what the desktop app sent before there were others and
  still sends for these two; a deletion without it is of everything. Never read a missing key as "all" in a report: it would delete the days of agents it does not speak of.
- **Posts are ordered by their signed time** (`devices.agentUsage.issuedAt`). An older one is answered 409 `stale`: a delayed report must never bring rows
  back after a switch-off. `clearedUpTo` is the time of the last switch-off, `agentsClearedUpTo` the same for one agent; those rows may wait for a
  job (`erase.ts`), and so may a removed computer's. Every reader, the export too, takes only what `current-rows.ts` lets through.

## DAYS

- A post replaces whole days of that computer and its agents, so a repeat never adds; an empty day is cleared.
- **The agents delete their old logs** (Claude Code after 30 days unless told otherwise), so "nothing found" of an old day does not mean that nothing was used. A computer sends a
  day it has no rows for only when it is today, yesterday or, after `time_zone`, one of the last 14 days. An empty day further back is refused (`out_of_range`, the whole post).
- Days are cut in the account's time zone (`readPersonTimeZone`, else UTC), as the rest of the usage page. A post cut in another zone is answered 409 with the right
  one. The sender then counts again and sends only the last 14 days, the empty ones among them too. Older days stay as they were cut.
- Rows of one day, agent and model with the same check code on two computers are the same answers and count once, on read (`merge.ts`), whatever their origin: the row is
  `neore` if any computer says so, as one that only got the logs does not know the session. Rows that share only a part of their answers add up, per origin. An equal code with
  other counts keeps the higher row and logs how many.

## WHAT THE SENDER SAYS, AND WHAT THE READER CALLS IT

| Post                                                           | `usage::Row`                                          |
| -------------------------------------------------------------- | ----------------------------------------------------- |
| a day's `date`                                                 | `day`                                                 |
| `agent`: `claude`, `codex`, `pi`, `opencode`                   | `Agent::{ClaudeCode, Codex, Pi, OpenCode}`            |
| `origin`: `neore`, `outside`                                   | `Origin`                                              |
| `model`, `answers`                                             | the same                                              |
| `input`, `cacheRead`, `cacheWrite5m`, `cacheWrite1h`, `output` | `tokens`, the same names                              |
| `reasoning` (a part of `output`)                               | `tokens.thinking`                                     |
| `costMicrodollars`, left out when there is none                | `cost`, in picodollars: divide by 1,000,000 and round |
| `checkCode`                                                    | `check`                                               |

- Names are kept in lower case, so two names of a day that differ only in case must be added up before they are sent (a day with one agent, model and origin twice is refused).
- Limits: `post.ts` (31 days, 200 rows a day, 500 rows, 320 KiB) and 60 posts an hour. Sign each post later than the one before it and wait for its answer before the next.
- A switch-off is repeated, signed anew, until it is answered `{ cleared: true }`, or until the computer knows that it was removed (the signed notice, `devices/AGENTS.md`): its
  rows went with it. No other answer ends it, 403 `access_refused`, 409 `stale`, 429 and a bare 401 included.

## WHERE THE ROWS END

- A switch-off and the computer's removal (`erase.ts`), the account's deletion and export (`gdpr.ts`, `gdpr/records-section.ts`), and the retention of `usageDaily`
  (400 days, `gdpr/retention.ts`).
- A guest cannot pair a computer (`devices/lib/register.ts#assertMayPair`), so a guest has no rows to move into an account. If that changes, the merge copies them by itself, but
  `usageWritten` in `lib/account-merge.ts` must name `agentUsageDaily` too: without it the new shard is not told when the moved rows end.
