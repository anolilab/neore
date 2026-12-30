# Runs nobody is there for

A schedule, a webhook, an event or a pull request watch of the person's can start a coding agent on their paired computer while they are away. It is a second kind of
"nobody typed it", beside an API key's, and all of [acp-key-chats.md](acp-key-chats.md) holds for it: the mark on the session, the mode in which the agent asks, the names of
commands, the project's files, a chat without the project's settings. Here is what differs. Nothing sends such a run yet: the computer takes one, and the backend knows
from which protocol on (`MIN_UNATTENDED_PROTOCOL`, 23).

## What is signed

`origin: { kind: "unattended", name, startsChat, switchId, source, leaveBy }`, in an envelope of version 2. Both of the last two are required of this kind and refused of a key's.

- `source`: `schedule`, `webhook`, `event` or `pull_request`. It is shown, noted, and decides nothing.
- `leaveBy`: the prompt leaves before it or not at all. The envelope's own expiry says how long the call may be taken; an agent that starts, a setup script or a full queue can
  hold the prompt long after. A run that is late is left out and not made up for. At most a day after `issuedAt`: a later one is refused with the whole call.
  The computer's own clock can be wrong or set back, so the time that is left as the call comes is kept as well by the clock that runs from the start of the computer
  (`unattended/clock.rs`, sleep included). Whichever is over first ends it.

## The switch

"May be started without me", for one approved agent in one folder, in the computer's own window and nowhere else (`settings_update`, `unattended`). Off by default. Turning it
on names the pairing it was confirmed under.

- It is a field of the approval (`AcpConsent::starts_unattended`), not a setting beside it. So a revoked approval, another program or another `PATH` ends it with no code of
  its own, and the same pair approved again begins with it off. A pairing and an unpair clear it too. A server's approvals never have it.
- Its value is the id of the switch-on. The manifest lists the pairs that are on (`unattended: [{ agentKey, folderId, switchId }]`), beside the offers and not in them.
- **Hidden for now** (`OFFERS_UNATTENDED` in `unattended-switch.ts`): the window shows neither the switch nor its help until something can start a run. The change that
  brings the first sender turns it on.
- Off stops what comes next. For what is at work for that pair the window asks (`unattended-switch.ts`), as it does for keys.

## When it is judged

| When | What is known of the place | Judged |
| --- | --- | --- |
| The call arrives (`judge_origin`) | A start names the pair. A send names its session alone | The switch-on is one that is on, of that pair for a start; the time; the day |
| Before the agent's process starts, and once more before the prompt (`originRefusal`) | The agent and the folder of the session | The same, for that very pair |
| The prompt leaves (`origin_prompt_leaves`), under the save lock | The same | The same; then the session and the run are noted, or the prompt stays |

A folder becomes an approval through `consent_for`, so a worktree of the folder counts as the folder while its switch is on. The folder is resolved before the lock is taken.
It is the desktop that says where a session works. The core's own list of open sessions (`acp_sessions`) cannot say it for all: a session started in the device window is not in it
(`manager.ts` reports only one the backend asked for), and its chat takes messages from the backend too.

A start that may not run any more ends with its reason, which a message of the same kind of origin gets (`StartCalledOff.because`); others hear that it was stopped. A person's Stop has none. A start that a
message of the person's or of another kind waits for goes on.

The core's words: `unattended_off`, `unattended_not_here`, `unattended_late`, `unattended_day_full`, and, as for a key, `not_recorded` and `already_sent`. The desktop adds
`unattended_turns_full`: at most three at once on one computer, counted apart from the turns of keys. The backend knows them all (`ORIGIN_REFUSALS`).

## The computer's own record

`acp-unattended-runs.json` (`unattended/runs.rs`) has one entry for each prompt that left: when, which agent and folder, what started it, the id of its call, and the agent's id of the session.
It is written after the session's own record, so what is counted did leave. An app that stopped between the two noted a call whose prompt stayed: for a run,
`already_sent` needs both. Nothing the backend says changes the record. It keeps 30 days and at most 500 runs, and is emptied by a pairing and an unpair.
What could not be erased then goes as the app starts again: the record names the pairing it belongs to.

- **The day's limit** is counted from it: 24 runs in the last 24 hours, of all agents and folders together. Switching off and on again is no way around it.
- A damaged record counts as a full day, once, and its damaged file is deleted. One that cannot be read lets no run leave (`not_recorded`), which is found before anything is
  noted of the session. Nor does one that cannot be written.
- **A clock that is wrong** frees no day. An entry counts for 24 hours by either clock, the one on the wall or the one from the start of the computer, so a jump in any
  direction changes nothing while the app runs. No look writes to the record. An entry dated later than now counts for 24 hours from when this run of the app first saw it, and is dated anew when a
  run is written after that. **Not covered:** an app that starts while the clock is a day or more ahead takes the day for over, as nothing on the computer tells it otherwise.
- **What a run changed** goes here once a rule can allow a change in advance: each with its path, whether git shows the file or not, found by the id of the call. The chat and
  the notice at the end are then made from it and never from `git status`, which hides ignored files. Nothing of it is there yet.

## What a run may rely on

A chat such a run begins goes without the project's own settings. So it has its instruction, the files of the folder, and what the person has in their home folder. It
does not have the project's skills, commands, sub-agents, servers or hooks, and its `CLAUDE.md` or `AGENTS.md` is not loaded: the agent is told to read it. `deny` and `ask` of
Claude Code's project settings still hold. A form that sets up such a run has to say so.

The comparison of the project's files is left for a run that writes into a chat of the person's own, which is the pull request watch, and for an agent that is not known to
start without the project's settings.
