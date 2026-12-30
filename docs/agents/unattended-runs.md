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
- **What a rule allowed** is in the entry of its run (`changes`): the file by its place in the worktree, and whether something runs it later. It is written before the agent
  hears the yes, so it can name a file the agent then did not write, and never leaves one out. What cannot be written waits. At most 200 files in one run; of all runs
  5,000, for which whole runs of earlier days go, never one of today.

## What a run may do without asking

Three boxes under the switch, for each approved agent and folder (`AcpConsent::unattended_rules`), all off. They go with the switch and with the approval, and only the
device window ticks one. Which requests a rule may answer is `request_rules.rs` ([device-core.md](device-core.md), "Fixed rules for permission requests").

| Rule | Who can have it today |
| --- | --- |
| Change files | Claude Code and Neore's own agent, in a worktree of the chat's own. Codex does not say what becomes of a file |
| Run commands | Nobody: Claude Code and Codex run theirs outside our sandbox, and no start of Neore's agent keeps a command in the worktree tightly enough |
| Read the pull request | Nobody yet: the app's own server hears a call and not which turn it belongs to |

The window greys out the last two for each agent with the reason (`Unavailable`), and the core refuses to store them.

**The grant** (`unattended/grants.rs`) is the one place that says yes without a person.

- **One turn.** It is opened in the step in which the prompt leaves, under the id of its call, and a call leaves once. The end of the turn, a Stop and the end of the session
  all have the waiting requests cancelled in the core, and that ends it too. So does a word of the person's put into the running turn. A turn the person typed, a key's, and one
  the agent goes on with by itself never have one.
- **A request has to be tied to the turn.** The desktop knows a call by what the agent said of it before it asked, and in which turn that was (`session.ts#beganIn`). A sub-agent's request
  names the call that started it: that one has to have begun in this turn. A call nobody was told of, one of an earlier turn, a sub-agent of a sub-agent, and a call to one of
  the person's servers wait.
- **The worktree** is the one the core has for the session from its signed start, never a folder somebody names. A session without one gets no rule.
- **At each request** the switch-on, the rule and the session are looked up again. A rule ticked during a run is for the next one; one that was cleared counts at once.

**What git says** is fetched by the desktop (`worktree-git.ts`) and judged by the core (`request_rules/git.rs`). The core runs no git, and the desktop's main process is trusted as the core is: it
starts the agent and carries the answer to it. So it hands over what git printed, whole, and decides nothing. It is read twice: before the agent's process starts, which the core holds
it to (a session that is open gets no first reading), and again before the prompt. Either finding counts. Where git fails, says less than was asked, or a word nobody here knows,
there is no grant. A setting of the repository's own that is not known to be harmless makes every change wait, and so does a program of the person's that the worktree could hold. An
environment with `GIT_CONFIG*` in it gets none: git would not say here what the person's own reads.

**Who hears of it.** The decision log says "allowed by your rule" with the file, and so does the window under the turn. The backend gets the event that ends a request, with `byRule`
and nothing of what it was about.

### Between the yes and the write

The agent writes the file itself, a moment after the core judged it. What that leaves open:

- **A link put in the way meanwhile.** Claude Code 2.1.355 compares where the path led when it asked with where it leads as it writes, and refuses if that changed. Measured with a link
  in place of a new file, of a file that was there, and of its folder: nothing was written through any. What is left is the instant between that check and its write. Neore's own agent
  opens every file by a walk that follows no link (`fs/replace.rs`).
- **Who could do it.** Only something that runs programs in the worktree already: a command the person allowed, or a program of theirs. The agent's allowed changes make no link.
- **Another text than the one shown.** The agent could write something else than it asked for. Nothing here can see that; it is the person's program, as in every request they answer.

Measured with the published adapter (0.120.1) against a local stand-in for the model, with the core and the session code of the app: a file in the worktree, one that is run later and one of a
sub-agent were written without a question. One outside, `.git`, a hook of the repository's, an ignored file, the agent's settings and a command waited, and so did the
first kind again in the next turn, which was typed.

## What a run may rely on

A chat such a run begins goes without the project's own settings. So it has its instruction, the files of the folder, and what the person has in their home folder. It
does not have the project's skills, commands, sub-agents, servers or hooks, and its `CLAUDE.md` or `AGENTS.md` is not loaded: the agent is told to read it. `deny` and `ask` of
Claude Code's project settings still hold. A form that sets up such a run has to say so.

The comparison of the project's files is left for a run that writes into a chat of the person's own, which is the pull request watch, and for an agent that is not known to
start without the project's settings.
