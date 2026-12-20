# Neore's own agent on Windows (desktop side)

The rule is one function, `apps/desktop/src/acp/agent-platform.ts#agentSupported`: off Windows every agent starts, on
Windows only Neore's own (`neore-host agent`, a real executable that joins its own kill-on-close job; `.cmd` shims of
third-party agents need a shell and nothing holds their tree). `requireSupported` words the refusal in one place. The
manager asks twice: from the registered command and arguments before any plan is made or any session of the thread is
closed (`refuseUnsupported`), and from the plan the core makes (`requireSupported(plan)`), which names the command it
resolved. `acpSupported` is still the registry's gate for third-party installs.

## Process control (`acp/process.ts`, `TreeControl`)

`unixGroup` and `windowsTree` are the only code that differs by platform; `createSpawner(tree)` is the same spawn for both.

- Windows starts the agent without `detached` (no groups, and a detached start only gives it a console window).
- Stop: close its stdin (the agent ends its tools and exits; its job ends whatever is left), wait 2 s, then
  `taskkill /T /F /PID` by its System32 path, wait 3 s, then `child.kill()`, wait 3 s. An agent that survives all of it is
  reported with a warning and the stop resolves: it never waits for a process it cannot end. A failing `taskkill` is ignored.
- `killNow` (the app is quitting) is `child.kill()`: the job does the tree.
- A crashed desktop closes the agent's stdin and libuv's own job.

The descriptor the agent puts on itself lets a same-user process terminate it (the desktop's `taskkill` needs that), so any
process of the user can end the agent; what it cannot do is read or change it (`packages/device-core/AGENTS.md`).
