# What the coding agents use, measured

The reasoning behind the rule in `apps/desktop/AGENTS.md` ("What the agents use", `apps/desktop/src/device/usage/`). How one sample is read
from the system: `docs/agents/device-core.md`, "What the agents use".

## Why it is measured while nobody looks

"Why was my computer slow at three?" can only be answered if somebody looked at three. Measuring for that must not cost what it is meant to
find, so while no page shows the figures there is no timer. A measurement rides on the heartbeat the site sends every 30 seconds.

| State | Measured | Timer |
| --- | --- | --- |
| No agent runs | never | no |
| An agent runs | every second heartbeat, 60 seconds | no |
| A memory or processor warning is raised | every 10 seconds, for at most 10 minutes | yes |
| A page that shows it can be seen | every 2 seconds, 5 on battery | yes |
| That page is hidden, or the screen is locked | as without it | as without it |
| Low power mode | every 5 minutes, 10 seconds for a page | only for a page |

`pace.ts` is that table as one function. The load warnings (`load.ts`) keep their own sample at each heartbeat in every state: it costs a
thousandth of a millisecond, and stretched to a minute a raised warning would go stale between two of them.

The whole watcher took 2.2 ms of processor time a sample on a Mac with 69 programs of agents (2026-12-30), so about 0.13 seconds an hour with
an agent running: 0.004 % of one core, against a limit of 0.05 %.

**A minute apart misses nothing**: processor time is a counter that only grows, and what ended is in its parent's counters or its scope's. A
span is the difference of two readings, so it is the true average of the time between.

**A gap is a gap.** After a sleep, a longer time than twice the pace, or a clock set back, the next reading only begins a new span. Time that
was not measured is never a zero, and never an average over a night.

## What the page is told

The Diagnostics tab of the settings (`apps/web/src/features/diagnostics/`) asks over its own channel (`DEVICE_CHANNEL.usage`, `hostLocal.usage`, capability
`usage`, main window only): `now`, or a period of the past (`view.ts`). It asks every 2 seconds while it can be seen, and the computer
measures fast until 15 seconds after the last ask, also with the week switched off: then nothing is kept. The answer has session ids and names of programs, no title: the page
asks the backend whose chat a session is (`devices/usage-chats.ts`), which keeps a locked chat's title to itself.

- The first answer needs two readings, a second apart, unless there was one within twice the pace.
- What each program read from and wrote to disks is asked for while a page looks only: on Linux it costs one more file for each. Windows counts files, pipes and
  the network as one, so there it is left out.
- "Copy report" (`lib/report.ts`) is built from a fixed list of figures and names; the name of a program is cut to plain characters, so it cannot add a line.
- The tab is there where the desktop app has the capability `usage`, and anywhere else once the person has a computer with the desktop app.

## The page on another device

A browser, the phone and the desktop app of another computer show the same two views, with a menu of the person's computers. A server over SSH is not measured.

**The way of a question**: the page calls `devices/usage.ts#askUsage`, which signs an `acp_usage_read` for the owner's own desktop (protocol 21; an older app is told to
update). The relay in that computer's window hands it to the main process, the core checks it (`acp_usage.rs`), `remote.ts` writes the answer and the core signs it. The page asks
every 5 seconds (the phone 4 seconds after each answer) while it can be seen. That alone keeps the computer at its fast pace: 15 seconds after the last question it is back at
the slow one.

**Nothing stays on the way.**

- The answer is never the call's `output`. It waits in `deviceUsageAnswers` (`lib/usage-end.ts`) for the one page that asked. A query reads it, a mutation of its own drops it, and a
  job deletes what nobody took after 60 seconds. It must not be a mutation's result: the runtime keeps those for a day.
- Lunora's change log would hold a deleted row, but it is opt-in (`.cdc()` in `backend/src/server.ts`) and this app does not turn it on. The storage's own backup, which
  the provider keeps to restore a database to an earlier time, is below all this and holds what every table held.
- A read leaves no row in the list of device calls, no receipt (it changes nothing, so a redelivery may run it again) and no line in the core's audit log. A Stop leaves all three.
- An answer that cannot be parsed is an error without its text. No log line on any side holds a name or a figure.

**What fits**: the backend takes 64 KiB. Figures are rounded; when all programs are too many only the heaviest of each session are named, whose sums stay whole, and of a week with
too many slow times the latest are kept (`remote.ts`).

A Stop from another device is the same one, asked and answered the same way. It names a session, so a page that was open for an hour cannot hit a process that took over an old pid.

## What a Stop does

The page names a session, never a process (`DEVICE_CHANNEL.usageStop`), or nothing for all leftovers. It always asks first.

- **A live session**: its reply is stopped as by any Stop and its agent is ended (`AgentSession.rest`). The chat goes on: the close says `app_stopped`, never
  `closed` (`docs/agents/desktop-owed-closes.md`), so the next message starts the agent again. What the agent started ends with it (`agent_run.rs`).
- **A leftover** (`stop.ts`): which programs that is comes from a reading made then, of ended sessions only, so nothing a live session, the app or another
  program runs can be meant. The core judges each by its pid and its start again right before it signals it (`usage.rs#stop`), on Linux and Windows through a
  handle that no other process can take over.
- It asks a program to end and looks for 5 seconds. What still runs is forced only after another question. Windows cannot ask, so there it is ended at once.
- A program that has ended but whose parent has not asked how is no longer shown and no longer waited for (`hasEnded`); its processor time still counts.

## Whose program it is

`owners.ts` ties a process to a session in this order: it stands below one of the session's roots; it runs in the scope of one; it was once
tied to the session (pid and start); it is in a process group that one of the session's led (macOS). What fits none of these is the app's own if it
stands below the app, and nobody's otherwise.

A **leftover** is one whose session is over. The list of what was seen is in the file, so a restart of the app finds what an earlier run left. On
Linux the start of a process counts from the boot, so after another boot the list is dropped. What there is one of per person (`gpg-agent`,
`ssh`, which may hold a shared connection) is nobody's leftover. Most of what an agent leaves behind ends with it (`agent_run.rs`): what is found
here is what that missed, mostly after a crash of the app.

**Commands the app runs for an agent** (ACP terminals) are children of the app, so once they end the app's process holds the time they used, also of
those that began and ended between two readings. It is given to the chat whose commands ended. When those of two chats did, nobody knows whose it was: it is left
out, so it counts among the other apps, and never as the app's own.

A crash of the app loses what was seen since the last write, at most 10 minutes.

## What is kept

One file, `usage-history.json`: time spans with the processor share and memory of the computer, of the app and of each session id; the slow times;
the pids and starts of the sessions' programs. No path, argument, title or text. **Names of programs** stand only beside a slow time, of its three
heaviest. Steps of a minute for 24 hours, then of five minutes up to 7 days; a step has the average of the processor and the most memory. At most
2 MB: beyond that the oldest go. A full week with ten chats all the time is below it.

It is written every 10 minutes, when a slow time begins or ends, and at quit. It is only figures: a file that is damaged or not
ours begins a new week, and a failed write is one line in the log. One that is there and cannot be read is left alone: until the app starts again nothing
is written.

**A slow time** begins when the memory or processor warning is raised while an agent runs and ends when it is cleared, or when nothing is measured
any more. Two of a kind less than 2 minutes apart are one. The low disk warning makes none: a full disk stays full for days and slows nothing down
by itself. Its cause (`causeOf`) is the session with the most of what ran short, nobody below 10 %, and it says when other apps used more.
