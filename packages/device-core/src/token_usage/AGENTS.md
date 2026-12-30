# USE OF THE CODING AGENTS, FROM THEIR OWN LOGS — RULES

`token_usage::read` counts what Claude Code and Codex used on this computer, also outside Neore. Reasons and measurements:
[docs/agents/agent-usage.md](../../../../docs/agents/agent-usage.md). Each counting rule has a test of the same number in `tests/`.

## PRIVACY

- **Only numbers, days, agents, model ids and check codes leave the module.** No text, path, file name, folder, session id or message id, also not in an error or a log line: say how many files or lines could not be read, never which.
- **A model is named only by the price list** (`Prices::name`): a row carries the list's own id, never the log's text. Everything else is `other` (an address, a file and a customer's own model look like ids, so no pattern is tried), no name is `unknown`. A caller without a price list gets nothing but these two.
- An id is hashed as its line is read (`merge::id`) and dropped. The one exception is the id of a Codex session's parent, kept to find that file.
- **The check code never covers a time.** It leaves the computer, and a code over one answer could be tried out for the time. `Answer::id` holds the log's random ids only; the time may be in the key that counts an answer once, which stays inside.
- Fixtures are written by hand with invented ids. Never put a line, a name or a total of a real log into a test, a commit or a pull request.
- Consent is the caller's, and `engine/agent_usage.rs` is the only one: it reads and signs nothing while the switch is off. `wire.rs` turns rows into the backend's words and is the last look at a post before it is signed: a new field goes into its closed types, never past them.

## READING (`walk.rs`)

- Read-only, below the agents' known folders. The known folder itself may be a link; below it none is followed. Open through `fs::open_shared`, then check the handle: a pipe cannot block it, and on Windows the agent can still rename or delete the file.
- No lock. The cancel flag and the time limit are looked at for every line; a reading that is stopped gives **no** rows, since a part would replace right numbers with lower ones.
- What is over a limit (files, file size, line length), a name that cannot be looked at, and a link to a folder or by a log's name are counted as unread, never dropped in silence; a link into the same known folder is not, as its files are read anyway. A file that grows past the size limit while it is read is unread from there. A broken last line without a line break is still being written and is not counted.
- **An old file is skipped only by the time of its last change by the system's record** (`ctime`, `ChangeTime`), never by its modified date. One exception: an old Codex session is read when a newer one was made from it, and so on up the line.
- `.jsonl.zst` is unread (`compressed_files`): there is no zstd decoder in the tree.

## COUNTING

Claude Code (`claude.rs`):

1. One line per content block: `message.id` + `requestId` is one answer; the line with the most tokens wins, the earliest time gives the day.
2. Without `requestId`: a provider's id (`msg_`, `resp_`) is enough within a session; any other id, or none, counts per time and usage.
3. A copy in a resumed or forked session is the same answer and belongs to the session it was made in (`requestSessionId`, `forkedFrom`), also when the original is gone. A sub-agent's copy of its parent's line has another `requestId`: it is joined by id and prompt.
4. `<synthetic>`, API errors and lines with no tokens at the top level (what a compaction leaves) are no answers, whatever their split or iterations say.
5. `iterations` of type `advisor_message` are answers of their own model. The other iterations are in the top level already.
6. The one-hour part of a cache write is the split's, or the sum over the `message` iterations when only that covers the count. The rest is five minutes.

Codex (`codex.rs`):

7. The same running total again adds nothing. `last_token_usage` is the request; without it the difference of the totals; a lower total starts anew.
8. Input holds cached and written tokens, output holds thinking. A row's kinds do not overlap, except thinking.
9. The model is the latest `turn_context`'s, else `unknown`.
10. A fork's or sub-agent's first events are the parent's as far as usage and running total both match a run of the parent's, or where a line that names another session comes before and one that names this one after. Records (rule 11) are in the same list and judged the same way; one that names another session, or that the parent has too, is always a copy. With the parent's log gone the rest is counted, and `forks_without_parent` counts the session if that touches a day asked for.
11. A `token_usage_record` counts only with a `compacted` item of its response id, and only when no `token_count` told of it.
12. The latest `service_tier` picks the price; a speed or model without one pays the standard price. A settings line without the key changes nothing.

Whose a session is: Neore's when the caller names its id, or when an agent started it (`source.subagent.thread_spawn`) from a session that is Neore's, at any depth, also when that one's log is gone or older than the days (old logs are read up the line). A session a person forked (`forked_from_id` without a spawn) is outside, with its sub-agents.

Both:

13. A line that cannot be right (a count over a billion, a time before 2023 or more than a day after both now and the last day) is unread and makes no row.
14. The caller cuts the days (`Day`), so the time zone and its clock changes are the caller's.
15. The five hours that go on (`window.rs`) are the agent's to name: by the plan's answer, else by Codex' own `rate_limits`. For Claude Code they begin with the first answer after the last ones ended, and only a gap
    of five hours settles that; without one in two days, or with anything unread, there is no window. Never a guess (`tests/window.rs`). It is counted from the full hour before: seen, not documented.

## MONEY (`prices.rs`)

- The list is the body of `GET /v1/agent-prices`. Sum in whole picodollars, never in floats. No price is `None`, never 0.
- A missing cache price is the input's. A prompt over a tier's limit pays the tier for the whole request, also at another speed (the list has no price for both).
- A model is looked up as it is, then without `[1m]`, a cloud's wrapping (`us.anthropic.`, `-v1:0`) and its date. Never by likeness.
