# USE OF THE CODING AGENTS, FROM THEIR OWN LOGS — REFERENCE

The rules are in `packages/device-core/src/token_usage/AGENTS.md`; this file holds the reasons. `token_usage::read` is the reader behind the
switch that shows Claude Code and Codex use on the usage page, also use outside Neore. Its one caller is `engine/agent_usage.rs`.

## Why a sum of the lines is wrong

Claude Code writes a line for every content block of an answer, and each has the usage of the answer so far. On one computer with
11 GB of logs a plain sum of all lines was 2.6 times what was used. Further copies come from resumed and forked sessions, which
begin with the lines of the session they were made from, and from sub-agents that repeat their parent's lines.

So a line is not counted; an answer is. Its key is `message.id` + `requestId`, and the lines of one key are joined in a way that gives the
same result in any order (`Entry::absorb`), because two threads read the files. What the key cannot join is joined at the end
(`without_copies`): a line without a `requestId`, and a sub-agent's copy, which has the `requestId` of another request.

**The day** is that of the answer's first line. The most complete line is often written after midnight, and an answer that moved to
the next day between two readings would be counted on neither or on both, since rows are replaced per day.

**A copy whose original is gone counts.** Claude Code deletes old sessions, and a fork of one lives on. The answer was used, and the
row of that day must not shrink because a file went. The copy names the session it was made in, so its origin is still right.

**A gateway that repeats one id.** Some give every answer the same `message.id` and no `requestId`. Only time and usage tell those apart,
so the blocks of one such answer written at different times count each. No log says more.

**Compaction.** After an automatic compaction the last answer is written again with counts of zero, but with its old
`cache_creation` split and its old `iterations`. The counts are what matters: a line with none at the top level is no answer.

**The split of cache writes.** With an advisor the top-level split is that of the first `message` iteration only. When the iterations' splits
add up to the count they are used; otherwise the top-level one is, and what it does not cover is taken as five minutes, the cheaper kind.

## Codex

A session's file has a running total, so a repeated event is easy to see. The hard part is a session made from another one: it
begins with the parent's events, with the time of the copy. Two things tell them apart, and time is not one of them:

- **The parent's log.** The longest run of the child's first events that is also in the parent, with the same usage *and* the same running total. It
  may start in the middle, since a session can be made from the middle of another, and after a compaction only the later part is copied.
- **Lines that name a session.** `thread_settings_applied` and `token_usage_record` carry `thread_id`, and copied ones keep the
  parent's. What lies between the first line that names another session and the first that names this one is copied.

With the parent's log gone and no such line, the repeated events look like the child's own. They are counted and
`forks_without_parent` says how many sessions that concerns: the caller can say that the number may be too high.

An automatic compaction is recorded by the id of its response only. The records are kept in the same list as the events, so the same test
says whose they are, and a compaction right after the last copied event is known by its response, which the parent has too.

The parent may be older than the days asked for, so its file is read after all, found by the session id Codex puts in the file's name, and so
on up the line: whose a sub-agent is may be decided several sessions up. A fork is reported only when a request that may be a copy lies on a
day asked for, since the rest is in no row.

`~/.codex/config.toml` can name a speed too. It is not read: it says what is set now, not what it was when the request was made.

A sub-agent of a Codex session has a session id of its own, which the caller does not know. Its first line names the session that started it, so
it is Neore's when that one is, at any depth. A person who forks a Neore session goes on outside Neore, so a fork is not. Claude Code's
sub-agents carry the id of their conversation and follow it.

## Which files can be skipped

A line is written after the time it names, so a file that last changed before the first day holds nothing for it. The modified date does not
say that: a restored or copied file keeps the old one. The system's own time of the last change (`ctime`, on Windows
`ChangeTime`) is set at every write, copy, restore and change of date, and no program can set it back. It can only be too new, and then a
file is read for nothing. A day is left for a clock that was set back. A volume that keeps no such time (FAT) has all its files read.

## Days

The tree has no library that knows time zones, and the backend already cuts a person's days
(`backend/lunora/saas/usage-ranges.ts`). The caller passes them as instants with a name, so a day of 23 or 25 hours is right without a copy
of the time zone rules here.

## Which model a row names

What a log calls a model is free text. `10.0.0.5:8080`, `build-box.corp.example.com:4000`, `ft:<model>:<customer>:<project>` and
`payroll-draft.gguf` all look like ids, so no pattern keeps them apart. A name leaves the computer only when the public price list has it, and then as
the list writes it. The price of this is that a new model is `other` until the list knows it, which has no cost then anyway.

## The check code

Rows are kept per computer. Two computers with the same logs (a new one set up from the old one, a synced folder) would count twice. The code
is a SHA-256 over the sorted ids of a row's answers, so equal rows can be found without an id leaving the computer. An answer's id is a hash of
`message.id` and `requestId`, or of `message.id` and the session's id where the log has no request. Codex' events have no id: theirs is a hash of the
session's id, the usage with the running total, and which event of that size it is. A time is in none of them. The rest of a one-answer row is
known to whoever has the row, so a hash with the time in it could be tried out second by second; the session's id is random and cannot. Rows that overlap only in part
have different codes and are added up.

## What it costs to run

Two threads. A line is searched for `"usage"` and parsed only when it has it. On an 18-core Mac
with 11 GB of Claude Code logs in 2,900 files, all of them took 2 to 4 seconds from the system's file cache and 13 seconds on a busy
computer, about 4 seconds of processor time, and about 110 MiB of memory. The sum was equal to that of a separate count written for
the check. Memory is what the answers of the files read take and the longest line, never a file.

## Consent, in the core

The switch (`Settings::agent_usage_since`) lives with the pairing in the core's settings, not in a file of the desktop. So the two calls that matter, the reading and the
signature of a row, ask the saved settings themselves, and a mistake in the desktop's timing can neither read a log nor send a row. It holds the time it was
switched on, which tells one switching on from another: what the desktop noted of the days it told belongs to that one.

**The signature is the last guard** (`token_usage/wire.rs#judge`). The post is parsed into types that know every key, so a text under an unknown key, a key that is there twice
(a plain JSON value would keep the last one and sign both) and any value that is not of its form refuse it. A model's name and the time zone are the only texts with room
in them, and both have a narrow form.

## A switch-off that always arrives

- **Switching off and owing the deletion are one save** (`agent_usage::end`), so no crash leaves rows on the backend that nobody will ask to delete.
- **An unpair in the window tells the backend nothing**: the device's row stays there until it is removed on the web, and with it what the computer sent. So an unpair and a pairing
  to another account owe a deletion too. Only the pairing's secret can sign it, so it is kept, for this alone, in the keychain, until the backend confirms.
- **What confirms it**: `cleared: true`, or the backend's signed notice that the computer was removed. That notice is given by `/hosts/ingest` alone, so a 401 is asked
  about there with the same post; that route looks the computer up before it judges the signature.
- **Order.** While a deletion is owed for a computer, no row of it is signed: a deletion that arrives later would take new rows with it. Posts of one computer are signed later than
  the one before, and the backend refuses an older one.
- **Two limits**, kept beside the owed deletion so that they hold over restarts (`agent_usage_unsettled`). An account that was erased leaves no notice, so a deletion is given up after 30 days
  in which every answer was a bare 401 (`UNKNOWN_FOR`): the first is noted, any other answer starts the 30 days anew, and no answer does neither. And at the latest 400 days after the
  switch-off (`ROWS_LAST`), when the backend's retention has deleted the rows by itself. The key goes with it, and the app logs `the deletion was given up`.

## Which days are told

`agent-usage/progress.ts` keeps it. The agents delete their logs, so a day read again later has lower numbers, never better ones.

- The first report asks for the time zone with one day, today, since months of logs would otherwise be read twice. It asks in `UTC`: this computer's own zone is nothing the person was told of.
- After that: today and yesterday, the days the app was closed on, and what the last run could not send. The last day told of was not over, so it is told of once more, unless it is
  14 days old or more.
- A day without use is told of only if it is today, yesterday, or one of the last 14 after the account's time zone changed.
- With the file damaged, nobody knows which days were told of, so only the last 14 are.

## The five hours of a plan

`agent-usage/window.ts` in the desktop and `token_usage/window.rs` in the core answer one question of the Limits tab: what was used here in the window that goes on now.

- **Which window.** The agent's own word (`acp/quota.ts`) goes first. Else Codex' logs, which carry the plan's limits in every `token_count`
  (`rate_limits`: `window_minutes` 300 and `resets_at`, of the plan itself and not of a single model); logs without that have no such limit or no plan, so nothing is derived for them. Claude Code writes no limit, so its
  window is worked out: it begins with the first answer after the last one ended. That is certain only after five hours without an answer, whatever window there was
  before. Without such a gap in the last two days, or with a log that could not be read, nobody can say, and nothing is said.
- **From the full hour.** A window that is worked out is counted from the full hour (UTC) before its first answer. That is what the provider's windows were seen to do; it is
  not documented, and may change. Each then ends on a full hour too, so none begins before the end of the last.
- **It is an estimate.** An answer given on another computer of the same plan may have begun the window earlier. That is why the page says "about" and names the times.
- **Which limit.** Only the plan's own pool of the agent's answer counts (`plan`, `codex`): a limit of a single model has five hours of its own.
- **Several registrations of one agent.** Their logs lie in the same folders and name no account, so they are read together only as one account's. With other ends, of the five
  hours or of the week, they are two; one that names no end while another does may be of any. Nothing is said for such an agent. One registration alone is never held to this.
- **One reading at a time.** A window is short (30 seconds at most for each agent) and the report can take minutes. The report waits for a window to end; a window waits five
  seconds and then says `busy`, and the page asks again a minute later. The desktop keeps the last answer for 50 seconds, so more pages do not mean more
  readings and a page's minute always brings a new one. It keeps no failure.
- **It stays here.** The site's page gets it through the bridge, as it gets the plans' limits. It is in no post, file or log line, and has no origin and no check code.

## Whose session it is

The desktop lists the agents' own id of every session it opens (`agent-usage/session-ids.ts`), whether or not the switch is on. Nothing else on the computer is complete:
`saved-session-ids.json` has only those of Neore's own agent, the running-turns file drops a session with its end, and the cost estimates know Codex alone. A session the list lost, or from
before it, counts as outside. One that began in a terminal and went on in Neore counts as Neore's as a whole, since the logs name sessions and not who asked.
