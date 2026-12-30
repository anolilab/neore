# USE OF THE CODING AGENTS, FROM THEIR OWN LOGS — REFERENCE

The rules are in `packages/device-core/src/token_usage/AGENTS.md`; this file holds the reasons. `token_usage::read` is the reader behind the
switch that shows the use of Claude Code, Codex, Pi and OpenCode on the usage page, also use outside Neore. Its one caller is `engine/agent_usage.rs`.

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

## Pi

Pi's entries have ids, and a fork keeps them with the time, the model and the counts, so equal entries are one wherever they are. That needs no search for the parent's log and no comparison from the start of the file, and it also counts two
forks of a deleted session once. An id is eight hex digits, which alone could meet by chance or be tried out, hence the time and counts in the key, and the session's id in what goes into the check code.

**Whose an entry is** cannot be read from a fork, except by time: an entry older than the session's header was copied. Its maker is the session made first among those that hold it. With that log gone it is the one the header names by its file,
`<time>_<id>.jsonl`; for a fork of a fork that can be the one in between, and then only the origin and the check code can differ from another computer's.

**A sub-agent is told of twice.** The extension most people use for them keeps a session for each, and also writes what it used into the parent's session, so that Pi's own total holds it. The child's session is the better one: it has each answer, its time and its
model. Two things show that a child's session is there: it lies in the folder named
after the parent's file, which is where the extension puts it, or, where the person set another folder for them, in one named after the run, whose id the parent's entry has in its `note`. Such a session is Neore's when its parent's entry is, at any depth. Only a file with a
session's header counts as one.

What stays open:

- In the parent's own folder one child's session is enough to leave out all the parent says of its sub-agents. Those that kept none are then missing: too low, and never counted twice.
- Use that the extension cannot put down to one model stands on the tool's result, without a note. With the sessions in another folder it is counted twice, and until the parent's entry is written (when the sub-agent ends) such a session counts as outside Neore.
- A sub-agent that ran another program (Claude Code) may be in that one's logs as well, and with no other sub-agent there it counts for both.

**What the log does not say**: the speed a request was asked for, so it has the standard price; and the requests of an extension that records none. Sessions from before January 2026 have entries without ids: those are told apart by time, model and counts alone.

**Where the sessions are**: `PI_CODING_AGENT_DIR` (its `sessions`) and `PI_CODING_AGENT_SESSION_DIR` (the folder itself, read beside the first, which keeps what is older). Pi's `sessionDir` setting and its command line can name others. They are not found, as the settings
file is not read: the person agreed to the sessions' folder. A `PI_CODING_AGENT_SESSION_DIR` that is the home folder or one around it is not read either.

## OpenCode: how its database is read

OpenCode keeps everything in SQLite (`opencode.db`, `opencode-<release>.db` for some builds), in WAL mode, open while it runs. A reading must write nothing beside it, take no lock, see what was just
written, and never give a half number.

**What is done.** SQLite is compiled into the addon and gets its pages from a file system of our own (a VFS, `opencode/vfs.rs`, over `opencode/snapshot.rs`) with one file in it, which cannot be written to. It opens `opencode.db` and `opencode.db-wal` for reading, follows
the log's frames by their checksums as SQLite does after a crash, and gives each page in its newest committed version. SQLite itself is told that the file never changes and has no log, so it asks for no lock and makes no file.

**Why that is safe without a lock.** Without one, OpenCode may write a checkpoint while we read. A checkpoint changes a page of the database only after its new version was committed to the log, and the log begins anew, with other random numbers in its header, only
after a checkpoint of all of it. So after the last read `is_whole` asks: was the database not written to (its size and times), or, if it was, is the log the same one, with no newer commit that holds a page that was read from the database? Newer means after the last commit that was seen, not after the last frame: a large transaction is written to the log
before it is committed, and may be committed, or taken back and written over, while we read. If not, everything is dropped and
read again, six times at most, and then the report says `busy` and is tried again later. The test has another process that writes two answers in each commit and empties the log every few commits: each count seen is odd, none is
lower than the one before, no write and no checkpoint is ever refused, and with the check taken out the test fails at once.

**What was ruled out:**

- SQLite's read-only mode (`mode=ro`): it makes `-shm` or writes its reading marks there, takes shared locks, and keeps a checkpoint from ending. With `readonly_shm` it writes nothing and still locks.
- `immutable=1`: no lock, but the log is not seen, and a checkpoint during the reading gives pages of two moments, which can be wrong numbers without an error.
- `unix-none` with an exclusive locking mode: no lock, but it makes a missing `-wal`, and closing the connection may write a checkpoint and delete OpenCode's log.
- A copy of the files: the person's chats would lie on the disk a second time, gigabytes of them, and the copy can be torn just as well.
- SQLite's backup or `VACUUM INTO`: both read under a lock, and write a copy.
- A reader of the file format of our own, without SQLite: no dependency, but the JSON columns, which hold the text too, would have to be taken apart here. With SQL the text stays in SQLite's page cache and only ids, times and counts come out.
- The system's SQLite: not on Windows, and of any age elsewhere.

**What it costs:** 1.9 MB in the addon for macOS (8.2 to 10.2 MB, 1.0 MB compressed). SQLite is in the public domain; the crates `rusqlite` and `libsqlite3-sys`, and what they bring, are MIT or Apache-2.0. `neore-host` as it ships does not have it (`apps/desktop/scripts/host-bundle.mjs` refuses it).

**What it does not read:** a database that is not in WAL mode (OpenCode sets it at every start; a network volume may refuse it), one over 64 GB, and one behind a link. In the database itself `time_created` picks the rows, by an index, so old chats are not read.

**How long it takes:** on an 18-core Mac, 90 of 180 days in a made-up database of 1.6 GB with 400,000 answers (all tables of version 2.7.0) took 0.6 seconds, 1.1 with all of it still in the log, and two days 13 milliseconds.
A cancel ends it within a millisecond or so.

## OpenCode: what counts

**The same answer in three forms.** Before 1.2 each message was a JSON file; 1.2 took them into the table `message`, and 2.0 into `session_message`, each under the same id, and each left the old form where it was. The oldest is taken where there are several: 1.2 and 1.3 counted the
reasoning in the output and beside it, and the row's total, which shows that, was not carried over to 2.0.

**Forks.** Version 2 notes `fork_session_id` and copies the messages with new ids, the same `seq`, times and data. OpenCode's own statistics leave out what is older than the fork. That would lose the answers when the first session is deleted, so equal ones are looked for instead: the time in milliseconds, provider, model and five counts. The
boundary is not needed for it. Version 1 notes nothing, so there the end has to be the same millisecond as well. After a carry-over to version 2 whose old tables are gone the ends differ, and such a copy counts twice.

**One id for an answer.** Its check code is made from the id of the session it was first said in and its counts, not from its own id, which is another in each fork: so a computer that has only a fork gives the same code as one that has the first session. Two things stay
different. In a fork of a fork whose middle session is deleted, with the first one gone too, nobody can go further up than the middle, so that one's id is taken. And version 1 names no fork, so a copy whose first session is gone counts as the fork's own.

**Claude Code inside OpenCode** (`claude-agent`). Claude Code writes its own log of these turns, and OpenCode's row is not enough to count them by: it adds up the output of all requests of a turn, and has the prompt of the last one only (`claude-agent/language-model/usage.ts`), under a name such as
`opus` that is no model of the list. So the answers are left out here, ticked or not, and count as Claude Code's, outside Neore, when that is ticked. Counting them here while it is not would give numbers that are too low, and both numbers for the 90 days that are told anew once it is ticked. With several accounts
of Claude Code set in OpenCode, those in another folder than Claude Code's own are in neither. The question says that these answers need Claude Code's tick.
A compaction, a title and a tool's own question it asks Claude Code without keeping a session (`persistSession: false`), so no log has them and they count here; the model of a compaction is mostly `other`.

**What is not in the database:** the model of a title and of a tool's own question (`unknown`, no cost), an interrupted compaction, what an answer used that was stopped or failed (`finish: "error"`, without counts), the messages a person took back (`revert`) or deleted with their session, and how long a cache write is kept (counted as five minutes).

**A new form.** OpenCode has changed its tables by adding new ones and leaving the old, so an old table that is still there proves nothing. `session_v3`, `message_v2` and the like make the whole database unread, and so does a missing column. The card then says that
the database could not be read and that nothing new was sent, and no day is told: a day without rows would delete what was told of it. One database that cannot be read holds back the others' numbers too, until it has not changed for longer than the days that are asked for.

**Where it is:** `XDG_DATA_HOME`, else `.local/share` in the home folder, on every system; and `OPENCODE_DB`, a file in that folder or anywhere. OpenCode knows no other variable for it. Beside the databases only `storage/message` and `storage/session` are looked into.

## Which files can be skipped

A line is written after the time it names, so a file that last changed before the first day holds nothing for it. The modified date does not
say that: a restored or copied file keeps the old one. The system's own time of the last change (`ctime`, on Windows
`ChangeTime`) is set at every write, copy, restore and change of date, and no program can set it back. It can only be too new, and then a
file is read for nothing. A day is left for a clock that was set back. Windows may note the change of an open file
only when it is closed, and Codex keeps its log open for as long as it runs, so a week is left there; a session that is open for longer without a close is missed. OpenCode is open for longer still, so there its database is
skipped only without a `-wal`, which the last program to close it takes away. A volume that keeps no such time (FAT) has all its files read.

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

## A tick for each agent

Consent is to a folder, so a further agent cannot come with a switch that was turned on before it. Each `Source` has a tick with the time it was set; the switch sets that of Claude Code and Codex, as it always asked for these two, and a settings file from before the
ticks counts as that. The reading and the signature ask for the tick of the source, and a post about one source with a row of another is not signed.

- **A post names its agents** (`agents`), and replaces the days of those alone. So each source has its own posts, days and waits: a new tick sends its 90 days and no old day of the others, whose logs may be gone. Posts about Claude Code and Codex go without the
  key, as before: a backend that knows no other agent takes them, and refuses only Pi's, which are tried again.
- **Taking a tick off is a deletion that names the agents**, not days sent anew without them: that would need the others' old days, which nobody can count again. It is owed, signed, repeated and given up as the switch-off's is, beside it: rows of that source are not
  signed meanwhile, those of the others are. The switch-off's deletion takes the place of those of single sources.
- **OpenCode's tick** asks for a database that holds the chats, so its question says so, and that only times, providers, models, counts, the kind of an entry, how it ended and ids are taken out of it, and that of these the provider, the kind, the end and the ids are not sent.
- **The last tick that goes off owes the deletion of everything**, as the switch does, so the backend no longer takes the computer for one that reports. The switch stays on, with nothing ticked, and nothing is read.
- **Deletions do not wait for readings.** The first reading of an agent's logs can take 20 minutes, so deletions have a lane of their own (`lane.ts`) with their own retries. Only the posts go one after the other, each signed after the answer to the last: the
  backend refuses one signed before another it took.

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

`agent-usage/progress.ts` keeps it, in a file for each source. The agents delete their logs, so a day read again later has lower numbers, never better ones.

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
