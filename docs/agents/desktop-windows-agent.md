# Neore's own agent on Windows (desktop side)

The rule is one function, `apps/desktop/src/acp/agent-platform.ts#agentSupported`: off Windows every agent starts, on
Windows only Neore's own (`neore-host agent`, a real executable that joins its own kill-on-close job; `.cmd` shims of
third-party agents need a shell and nothing holds their tree). "Neore's own" is the core's flag `firstParty` (the core's
`first_party` on the SAVED command and arguments, before `--policy` is appended), read from an agent of the core's view or
from a plan: the desktop compares no command or argument, so the sentinel `@neore-host`, the binary the core resolves it to and
the arguments it appends can change without a second copy of the rule. `requireSupported` words the refusal in one place. The
manager asks twice: from the registered agent's flag before any plan is made or any session of the thread is
closed (`refuseUnsupported`), and from the plan the core makes (`requireSupported(plan)`). `acpSupported` is still the
registry's gate for third-party installs.

## Whether the agent's tools are confined (S1w-b)

On Windows the agent's commands run inside a confinement chosen when the agent starts (`packages/device-core/src/winconfine/`: the
operating system's process container where the machine has it, else an AppContainer, else the tools refuse). The agent says
which in its stderr start line and in its `initialize` answer (`_meta["neore/confinement"]`); `protocol.ts#confinementOf` reads it
into the handshake, `ProbeResult.confinement` carries it, and **"Check version" prints it** after the version, so a person can see
whether Windows confinement is on without starting a session. Nothing else on the desktop changes: the plan, the stop path
below and the settings are as before, and a person who turned "Require sandbox" off still gets unconfined commands, which the
window says where that setting is turned off.

## Process control (`acp/process.ts`, `TreeControl`)

`unixGroup` and `windowsTree` are the only code that differs by platform; `createSpawner(tree)` is the same spawn for both.

- Windows starts the agent without `detached` (no groups, and a detached start only gives it a console window).
- Stop: close its stdin (the agent ends its tools and exits; its job ends whatever is left), wait 2 s, then
  `taskkill /T /F /PID` by its System32 path, wait 3 s, then `child.kill()`, wait 3 s. An agent that survives all of it is
  reported with a warning and the stop resolves: it never waits for a process it cannot end. A failing `taskkill` is ignored.
- `killNow` (the app is quitting) is `child.kill()`: the job does the tree.
- A crashed desktop closes the agent's stdin and libuv's own job.

The descriptor the agent puts on itself lets a same-user process terminate it (the desktop's `taskkill` needs that), so any
process of the user can end the agent; what it cannot do is read or change it (`packages/device-core/src/agent/AGENTS.md`).

## Ending the first-party agent's sessions on a settings change (`manager.ts#closeFirstParty`)

The agent's launch policy (folders, "Require sandbox", the network tier) is built when it starts and cannot be changed in a
running agent, so a session that outlives a change keeps the old one. `device/index.ts` reads the settings before and after each
`settingsUpdate` (`acp/shell-policy.ts#shellPolicyChange`) and, when this computer's sandbox switch or network tier, or a
server's, moved, calls `closeFirstParty` for those agents. It is each session's own `close`, so it is the stop above (SIGTERM to
the agent's group, a wait, SIGKILL; on Windows the stdin close, `taskkill`, `child.kill`), nothing new. A revoked folder or a
removed agent already ended its sessions (`closeUnapproved`).

## The agent's keys (`process.ts#createSpawner`)

The core takes the person's key variables out of the agent's environment and hands the plan `secrets` (names to values, for
masking) and `secretsLine` (the finished first line of its standard input, an empty object too). The spawner writes `secretsLine`
as it is on the child's own pipe before the session writes anything, and never through the session, so no recording or log holds
it. `scrub` and `secretLength` read `env` plus `secrets`, so a key the agent echoes on stderr, in a permission title or in its
reply is masked in the stderr tail, the permission text and the transcript, including a key split across two chunks.
