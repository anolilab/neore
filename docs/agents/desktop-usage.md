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

It is written every 10 minutes, when a slow time begins or ends, and at quit. It is only figures: a file that cannot be read or is not ours begins a
new week, and a failed write is one line in the log.

**A slow time** begins when the memory or processor warning is raised while an agent runs and ends when it is cleared, or when nothing is measured
any more. Two of a kind less than 2 minutes apart are one. The low disk warning makes none: a full disk stays full for days and slows nothing down
by itself. Its cause (`causeOf`) is the session with the most of what ran short, nobody below 10 %, and it says when other apps used more.
