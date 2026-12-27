# A memory scope per coding agent (desktop, Linux)

`apps/desktop/src/acp/agent-scope.ts` starts each agent in a transient systemd scope of its own, so that running out of memory ends that
agent alone.

## Why

`systemd-oomd` kills whole cgroups under `user@1000.service/app.slice` when memory pressure stays high (`ManagedOOMMemoryPressure=kill`).
An app started from a launcher lives in an `app-….scope` there, and an agent the app spawns shares that cgroup. The raised out-of-memory
score (`process.ts`) steers the kernel's killer only, never `systemd-oomd`.

Measured on 2026-12-27 (Linux 7.2, systemd 262), in a test slice of limited size:

- App, two idle agents and one memory hog in **one** scope: `systemd-oomd` killed all 4 processes. The app and every agent ended.
- **Each agent in its own** scope: it killed only the hog's scope (1 process).
- The kernel's killer in one shared scope picked the hog alone (the raised score), but a `systemd-run` scope's default `OOMPolicy=stop`
  then stopped the whole scope.

## How a start is made

`systemd-run --user --scope` registers the scope and execs the command in its own place, so the pid, the process group, the pipes and the
lifeline on descriptor 3 are what they were. `process.scope.test.ts` checks this against the real program.

- `--expand-environment=no`: without it `systemd-run` rewrites `$NAME` and `$$` in the arguments.
- `--description=`: without it the journal keeps the agent's whole command line as the unit's name.
- `OOMPolicy=continue`: a compiler the kernel kills must not stop the agent that started it.
- No `ManagedOOMPreference`: its values (`avoid`, `omit`) spare a unit from `systemd-oomd`, and the agents are what it should take first.
- `MemoryHigh=50%`, `MemoryMax=75%` of physical memory, per agent. **Provisional, not measured with real agents.** With swap, memory past
  them is swapped out first, and several agents together can still fill the machine.
- The wrapper needs the app's `XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`; a `sh` behind it removes them again (or puts the plan's own
  values back) and drops the `INVOCATION_ID` `systemd-run` adds, so the agent's environment is the plan's.
- The unit is `neore-agent-<hex>.scope`, never `app-…`: the core leaves processes in an `app-….scope` running when an agent ends
  (`device-core/src/agent_run/linux.rs`).

## When there is no scope

One probe per run of the app makes a throwaway scope with the same options. If it fails (no systemd user manager, systemd older than 254,
a sandbox that bars it), on any other system, and for a start that comes before the probe has answered, the agent starts as before, with one
line in the log. A `systemd-run` that fails after a good probe is a failed start.

## "Ran out of memory"

With `OOMPolicy=continue` the unit's `Result` stays `success` after a kernel kill, so systemd is not asked. The scope's `memory.events`
(`oom_kill`) is read as the agent exits, while the lifeline still holds the scope open. An agent ended by `SIGKILL` (or exit 137) with a
kill counted, and not by the app, ends its session and running turn with a fixed sentence (`session.ts#OUT_OF_MEMORY`).

Not told as such: a kill by `systemd-oomd` (it takes the whole scope and counts nothing there), and an agent whose launcher turns its
child's death into another exit code. Told wrongly: an agent killed by something else after the kernel had already killed another process
of its scope. With no turn running, the chat learns only that the agent ended; the sentence shows in the device window.

## Which starts get a scope

The device module passes the scopes to its spawner: coding agents, and a new worktree's setup script, whose build is as able to fill the
machine. `agentSpawner` gives none by itself, so the eval, the checkpoint collector and tests start plain unless they ask.

## The end of a scope

A scope goes when its last process does. One case does not: a stop that arrives while `systemd-run` is still registering (the first few
milliseconds) leaves a unit that systemd never sees become empty. `sweepScope` stops it a moment after the agent is gone, only while it
says `populated 0`: a scope with anything in it (a shared daemon the agent started) is left alone. A sweep that the app's quit cuts off
leaves an empty unit until the person logs out.

## Limits

- Commands a coding agent asks the **app** to run (ACP `terminal/*`, `terminals.ts`) are the app's children and stay in its cgroup.
