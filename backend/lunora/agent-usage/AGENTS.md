# AGENT USAGE — AGENT NOTES

What Claude Code and Codex used on a person's own computers, also outside Neore: numbers per day, counted on each computer from the agents' own
logs (`packages/device-core/src/usage/`) and posted to `POST /hosts/agent-usage` (`http.ts`).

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
  itself may post (`isDesktopApp`), and nothing is written once the account's deletion has begun.
- **Posts are ordered by their signed time** (`devices.agentUsage.issuedAt`). An older one is answered 409 `stale`: a delayed report must never bring rows
  back after a switch-off. `clearedUpTo` is the time of the last switch-off; a reader must leave out rows signed up to it (they may wait for a job, `erase.ts`).

## DAYS

- A post replaces whole days of that computer, so a repeat never adds; an empty day is cleared.
- Days are cut in the account's time zone (`readPersonTimeZone`, else UTC), as the rest of the usage page. A post cut in another zone is answered 409 with the right
  one. The sender then counts again and sends every day of its range, the empty ones too, as the old rows were cut elsewhere.
- Rows of one day, agent, model and origin with the same check code on two computers are the same answers and count once, on read (`merge.ts`). Rows that share only
  a part of their answers add up, and so do equal answers whose origin differs (a session of Neore whose logs were copied to a computer that does not know it). An equal code with other counts keeps the higher row and logs how many.

## WHAT THE SENDER SAYS, AND WHAT THE READER CALLS IT

| Post                                                           | `usage::Row`                                          |
| -------------------------------------------------------------- | ----------------------------------------------------- |
| a day's `date`                                                 | `day`                                                 |
| `agent`: `claude`, `codex`                                     | `Agent::ClaudeCode`, `Agent::Codex`                   |
| `origin`: `neore`, `outside`                                   | `Origin`                                              |
| `model`, `answers`                                             | the same                                              |
| `input`, `cacheRead`, `cacheWrite5m`, `cacheWrite1h`, `output` | `tokens`, the same names                              |
| `reasoning` (a part of `output`)                               | `tokens.thinking`                                     |
| `costMicrodollars`, left out when there is none                | `cost`, in picodollars: divide by 1,000,000 and round |
| `checkCode`                                                    | `check`                                               |

- Names are kept in lower case, so two names of a day that differ only in case must be added up before they are sent (a day with one agent, model and origin twice is refused).
- Limits: `post.ts` (31 days, 200 rows a day, 500 rows, 320 KiB) and 60 posts an hour. Sign each post later than the one before it and wait for its answer before the next.
- A switch-off is repeated, signed anew, until it is answered `{ cleared: true }` or 403 `refused` (the computer or the account is going, and its rows with it). A 403
  `access_refused` can be over in a minute: the computer still owes the switch-off.

## WHERE THE ROWS END

- A switch-off and the computer's removal (`erase.ts`), the account's deletion and export (`gdpr.ts`, `gdpr/records-section.ts`), and the retention of `usageDaily`
  (400 days, `gdpr/retention.ts`). A guest's rows move with the guest's shard (`lib/account-merge.ts`).
