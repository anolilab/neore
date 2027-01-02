# Runs nobody is there for

A schedule, a webhook, an event or a pull request watch of the person's can start a coding agent on their paired computer while they are away. It is a second kind of
"nobody typed it", beside an API key's, and all of [acp-key-chats.md](acp-key-chats.md) holds for it: the mark on the session, the mode in which the agent asks, the names of
commands, the project's files, a chat without the project's settings. Here is what differs. A task sends one (`backend/lunora/tasks/computer-start.ts`, "The tasks that start one" below);
a routine and the pull request watch do not yet. The backend knows from which protocol on a computer takes it (`MIN_UNATTENDED_PROTOCOL`, 24).

## What is signed

`origin: { kind: "unattended", name, startsChat, switchId, source, leaveBy }`, in an envelope of version 2. Both of the last two are required of this kind and refused of a key's.

- `source`: `schedule`, `manual` ("Run now" and a retry), `dependency` (what it waited for was done), `webhook`, `event` or `pull_request`. The computer shows and notes it, and decides nothing by it. The backend
  keeps it with the turn, and finds by it whose run that is (`acp/lib/run-origin.ts`).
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
- The backend keeps the list with the device (`devices.unattended`, read through `unattendedSwitchOf`). The web can only switch a pair off (`switchOffUnattended`): it keeps the id it did
  that for (`unattendedOffFor`), so only the computer's window turns it on again, with a new id.
- Off stops what comes next. For what is at work for that pair the window asks (`unattended-switch.ts`), as it does for keys.

**On the web.** The form lists every approved pair of the person's computers, those that cannot be chosen too, each with its reason (`apps/web/src/features/devices/lib/computer-places.ts`, for whatever starts
runs). The reason is the backend's own: `listDevices` returns `unattendedRefusal` from the rule a save and a start are judged by (`placeRefusal`). The page of the devices switches a pair off. A notice of a run opens the task's own history (`/tasks?task=<id>`, `taskLink`).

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
`unattended_turns_full`: at most three at once on one computer, counted apart from the turns of keys, and `unattended_unanswered`: the run was stopped, since nobody answered.
`web_search_on` is the desktop's too: Codex gets a run's prompt only with web search off ([acp-key-chats.md](acp-key-chats.md), "Web search"). A run begins a chat of its
own, which is started so, and meets it only with an adapter that is too old, or one that does not take the session's name (`session/set_title` fails). A key's prompt Codex gets not at all (`key_codex_refused`, "Codex takes no key" there).
The backend knows them all (`ORIGIN_REFUSALS`), and has one of its own for a call that waits to be taken: `unattended_called_off`, when its round is over by then.

**Thirty minutes.** What a run has to ask waits for the person as in any turn. When nobody answers a request (`WAIT` in `acp_permission.rs`) or a form in that time, the agent hears a cancel,
as before, and the app stops the turn (`origin-guard.ts#stopUnanswered`): there is nobody it could go on for. The session stays open and the chat can go on. For a task it is no failure: its run is `cancelled`, and the task is `todo`
again with the reason in `lastError` and `lastEnd.how: "stopped"`, which the web shows as "Stopped". Its notice says "Task stopped", goes by the "needs you" switch and is never told as a failure; a slot that was skipped is
"Task skipped" in the same way. As nothing starts a stopped task again, the owner is reminded after 2 and 7 days as of a failed one. What the run had changed until then is told all the same. A turn the person typed, or one
of a key's, goes on without the answer, as it always did.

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

- **What the backend is told** as the turn ends are four numbers (`unattended_counts`, `turn_end.run`): the files a rule allowed (`changed`), those of them something runs later (`runLater`), and the
  folder's places for worktrees that are taken (`placesTaken`) and left (`placesLeft`). The names of the files stay here.

## The worktree of a run

A folder takes ten worktrees, and a daily task would fill it in ten days. So the worktree of a run goes by itself when nobody will miss it. The core's list marks it as one made for a run, with when its prompt
left and when it was last at work (`AcpWorktree.unattended`), and a pass of the cleanup takes it away (`worktree-sweep.ts#clearRuns`). Never the end of a turn does, and no agent is ended for it: one can wait
for a timer, a workflow or a sub-agent, and nothing tells the app so. All of this has to hold:

- **Nobody else ever wrote in its chat.** Any message that is no run's takes the mark away for good (`session.ts#noteSender`), and so does a start of the chat that is not the run's. From there on the chat is the
  person's, and its worktree follows the rule of every other: archived or deleted, then clean. A mark that could not be taken away is remembered until the app ends.
- **Its agent has ended, and a day has passed** since the run was last at work: its last turn's end, one that its agent began by itself among them, or the end of its session. An app that stopped under a run never
  wrote that, so the longest a turn lasts is counted from its start (`RUN_MAX_MS`).
- **Nothing is in it:** no change and no file git does not know, no ignored file with content (what a build makes again, `node_modules` for one, does not count: `worktree-contents.ts`), and no program with its
  folder there. A file in such a build folder that is newer than the run's start can be the run's own report, so it keeps the worktree for a week.
- **No commit of its own** (`worktree-empty.ts`). Every commit the worktree was ever at, by its own log, is held by a branch, a tag or a remote: a rebase on no branch makes commits that nothing else leads to.
  And what was made in it is in the main branch, which is the one the remote names (`origin/HEAD`), here and as last fetched, else `main` or `master`. Work that was squashed into it is another commit
  there, so such a worktree stays: a place lost and never a file.
- **No other state of its files in the checkpoints** (`checkpoints/index.ts#holdsOnlyWhatIsThere`): their store goes with the worktree, and after a restore it can hold the only copy of some work. Every tree that is kept has
  to be the one the files are in now, and no restore may be on record.

Any doubt keeps it: a git that does not answer, a reading that failed, the person's own Keep. It is all judged inside the worktree's lock. The branch always stays, and the next message of the chat makes the worktree
again from it. One that stays is no leftover, since its chat is there, so no list of the window has it for this.

**Windows** tells nobody which programs work in a folder, and renames none that one works in. So before git deletes any worktree there, its folder is given another name and its own back
(`worktree.ts#canBeRenamed`). Where that is refused nothing is deleted: git would take the files and leave a folder in which nothing can start.

One whose folder somebody deleted by hand gives its place back after 30 days, when its checkpoints are over: it can have been a mistake, and they are the way to get the work back. A folder that an app which stopped left under an undo's name gets its own back first.

## The agent of a run

The app takes eight agents at once (`MAX_SESSIONS` in `manager.ts`), and a run leaves one behind each time: the ninth of a day would find no place. So the agent of a run is ended when it has been quiet for 60
minutes (`quiet-runs.ts`, looked at every five). When a run or a start of the person's finds no place, the one that was quiet for longest goes first, if that was for ten minutes. The chat goes on from
its saved session, as after a restart of the app.

- **Quiet** is: no turn and none of its own, no open request, no question and no command in a terminal (`session.ts#quietRunSince`), nothing heard of it since, and no program running that it started in the run.
  `run-programs.ts` compares what runs under the agent with what ran right before the prompt. While there is one the time does not begin.
- **Only of a chat that runs alone wrote in.** One that a person started or wrote in keeps its agent, as does one an API key sent a message to.
- Measured with Claude Code's published adapter (0.120.1): its program is there before the first prompt, and nothing is left of a file it read or a command it ran.
- **Not covered:** a computer that does not tell which programs run, and an agent that starts a server of the person's only after the prompt. Neither is ever quiet, so its place is free once the app quits.

## Runs that bring text of others

A webhook's delivery holds words anybody who can send to it wrote (`RunSource::brings_others_text` in `envelope.rs`, `bringsOthersText` in the app and the backend; a test compares the three). What differs:

- **A switch of its own**, "Also by webhooks, with text others wrote", under the first one and never on without it (`AcpConsent.starts_from_others`, the manifest's `othersSwitchId`). The yes to one's own tasks does not
  cover a stranger's text, and its question says so. Such a call is signed under that id, so the first switch's id does not start one, nor the other way round.
- **No rule answers** (`grants.rs#unattended_grant`): "change files" and a stranger's text together would let the stranger write into the worktree. What the agent's own settings allow is out of our reach; window, form and docs say it.
- **8 of the 24 a day and 1 of the 3 at once** (`MAX_OTHERS_A_DAY`, `MAX_OTHERS_TURNS`), so that a sender cannot use up the person's own runs. The computer counts them itself (`unattended_others_full`).
- A computer below protocol 25 (`MIN_WEBHOOK_RUN_PROTOCOL`) gets none: it would let a rule answer.

**On the backend** (`triggers/computer-target.ts`, `computer-start.ts`, `computer.ts`; the owner of the source `webhook`). `triggers.computerAgent` names the pair, `triggerExecutions.computer` where a delivery went or how it waits.

- **The text.** The person's words go in as written. The body follows as one JSON string in which `/`, `$`, `@` and `<` are escaped, so nothing in it is the name of a command, a skill, a plugin, an agent or a file, or a tag of the agent's own, and it cannot end its own quote.
  The computer has the agent take the whole prompt as it is written besides, by its origin alone (`as-written.ts`). A chat and a
  notice are named after the trigger, never after the body.
- **One transaction** judges, charges and sends (`startDelivery`), as a task's round. A wait or a skip before that costs nothing, and a skip gives the replay claim back, so the sender can deliver again. The
  computer can still leave out what was sent (`left_out`): the claim is kept with the run (`computer.claim`) and goes back then too, as it does for every end of which the agent never had the prompt (`RunEnd.neverSent`), but the charge stays, so such a run counts toward the 8 (`runsOfDay`,
  `withUnreached`), or a sender could spend the person's daily limit with runs that never happen.
- **The last places of a folder** (`PLACES_KEPT_FROM_OTHERS`) are the person's: a run's worktree stays while anything is in it, so senders could fill the folder. The backend judges them by the
  computer's last report, before anything is charged. The computer has the last word (`acp_worktree.rs#admission`): as the start arrives, and as the worktree is registered, since the folder can fill while git
  makes it. It refuses with the words of a full folder, which every backend knows, so neither side has to go out first.
- **The end of a wait** has a job of its own, scheduled in the transaction that begins the wait (`endOverdueWait`). The looks go by the queue, which can lose one, and nothing else ends such a delivery. It
  is left out then, as by a look that comes after the 15 minutes, and never started late, whatever the computer could take by that time.
- **The daily limit** is told once until it is renewed, for each webhook trigger (`functions.ts#isLimitNews`), whatever it starts. By a claim and not by the notice's own key: a notice can be deleted. What the
  person ran themselves is told each time.
- **Redelivery.** What ends before its admission gives the replay claim back, also one that would lapse by itself (a timestamped delivery's): the trigger was off or changed, the job failed, a pause had no
  place left. Such a one stays where whoever holds one signed request could do something with it each time: what the admission refuses (the day, the model, the account), or fails at, writes a failed run, and can pause
  the trigger, and a run of ours that fails after the charge spends one of the day's. Neither is over in the 5 minutes its signature counts. The admission writes on the claim which execution it was, and from then
  on only that may give it back, as a run on the computer does whose agent never had the prompt: another try of the job would free the key of what ran. Until the admission a redelivery can take the original's place, with headers and a query of its own: no signature covers
  those, and a template says which it reads. What keeps the original and its redelivery from both running is
  the admission, which asks that no other delivery holds the key (`holdClaim`), for every kind of claim. Of a timestamped one it asks before it writes a refusal too, and holds it once the run is charged for longer than the original can be kept: a job that failed is tried
  again by the scheduler, and that try can be held through a pause for 28 days (`TRIGGER_RUN_CLAIM_TTL_MS`; one that is older than that, after several pauses, is skipped). Where a run can have been kept for the end of a pause and only the answer was lost, a claim
  that lapses by itself is left to lapse.
- **What ends what waits:** the trigger switched off or on, deleted, its secret replaced without the day's overlap, other filters, another pair, and every switch-off nobody asked for: the pause after failures, the end of its plugin (`endUnsent`, but for the merge of a guest, who can have no computer; a new way to
  switch one off calls it too), and a pause of everything (`endUnsentOfPerson`). A delivery that is still in a queue has no row to end, so the
  trigger has a mark that each of these changes (`computerFrom`), and a delivery carries the one it was accepted under, also once it was sent (`computer.computerFrom`, compared as the computer takes the call). It is compared as it is and never by time: the webhook route reads the trigger before the
  body, and a sender can hold the body back. That also stops deliveries that were meant for an agent of ours, or kept through a pause. A turn that was given up
  because its computer slept is taken up again only under the same mark (`mayReopen`): nothing could end it meanwhile.
- **Who.** Making, changing, switching on, a new secret, "Run now": the person's own sign-in alone (`requireMayUse`). Switching off and deleting stay open. An update of a plugin leaves such a trigger as it is (`entry-hash.ts`).
- **A pause** keeps none: what starts on the computer belongs to its moment. It is asked at every look, and once more as the computer takes the call (`placeOf`).

## The tasks that start one

`tasks.computerAgent` names an agent, a computer and a folder, with the names they had. What every source of a run needs lies in `acp/`: `lib/run-place.ts` judges the place, the day and the wait, `run-start.ts`
starts one, `lib/run-end.ts` says how a turn ended, and `lib/run-origin.ts` has one row for each source with whose run it is, how it settles and how it is taken up again. A new source is a row there.
Of the tasks are `tasks/worker.ts` (who works a task, and what each worker refuses), `computer-agent.ts` (the choice and the prompt), `computer-start.ts`, `computer.ts` (how a round ends) and `computer-rounds.ts`
(the skipped slots). The state machine is the tasks' own (`tasks/AGENTS.md`).

- **Who.** Setting one up, changing one, starting one, taking its schedule up again: only the person's own sign-in in the app (`requireMayStart`). An API key, an admin acting as them, a browser
  extension and an agent's own tool are refused with words. Stopping and deleting is for any of them. A task
  that waited for others starts by itself only when the schedule or the person's own sign-in began each of them, or approved it, or deleted it. Who that was is kept with the cycle and handed on through the chain
  (`tasks.cycleBegunBy`), so the end of a pause asks the same. Behind anybody else it waits for the person, who is told (`cycle.ts#releaseTask`).
- **An edit by an older form** leaves the field out, and the task keeps its computer. `null` takes it away. The same pair is kept as it is while its switch is off, or no word of the task
  could be changed then.
- **A round** is a new chat in a worktree of its own or no start at all (`onlyInWorktree`), through `startHostSessionFor` and `sendToHostFor` in one transaction. It has one attempt. The prompt says that it was
  started without the person, and that the project's `CLAUDE.md` or `AGENTS.md` was not loaded. `leaveBy` is 15 minutes ahead.
- **One transaction** judges a round, charges it and sends it (`startComputerRound`; the checks are those of every claim, `tasks/claim.ts`). So room that was there when it was judged is there when it is used, five
  tasks of one minute share a computer, and there is no round that was claimed and not sent: a delivery that comes again starts from the first check, or finds the round at work. A start that is refused takes all of
  it back, the charge too. Then the round waits when the refusal says no more than "not now", and has failed with the words otherwise (`refuseComputerRound`).
- **A slot the computer cannot use** is skipped and not made up for. Off, or with its three runs at work: the round stays queued, looks again every minute for 15 minutes, and is skipped then. Anything
  else is skipped at once. It costs nothing of the daily limit. A task that repeats goes back to rest; one the person started has failed, since nothing would start it again.
- **Told once.** The slots in a row that passed for one reason are one row in the history (`status: "skipped"`, with a count) and one notice. A computer that is off over the weekend is one line.
  A run the person asked for has a row and a notice of its own each time.
- **What pauses the schedule:** what only the person can cure (the switch, the approval, worktrees, the app's age, a computer kept to some projects, an agent that is signed out,
  a project that is not trusted) at the third in a row, a removed computer at once. One that
  is off, busy or full never does.
- **The end** comes from the turn's own (`acp/lib/finish.ts`). `finished` is a status of its own: nothing checked the result, no verifier gets the answer and there is no repair round, but what waits for
  the task goes on. A Stop is told nobody, and a deleted chat is one. A refusal of the computer whose prompt never left becomes a skipped row.
- **A round is alive while its turn is** (`liveComputerTurn`), not by `updatedAt`: an agent may work for hours. A computer that slept takes its turn up again (`acp/lib/revive.ts`) and the round with it, so a
  failure that was told is corrected by another notice, each time. When the task runs again by then, or is gone, the turn stays given up: the computer hears that it is over and stops the agent.
- **While it waits for the person** the board says until when (`persistentStreams.hostWaitsUntil`), and the notice that a request can be allowed in the window of that computer alone. The phone gets no
  Approve and no Deny for it.
- **An organization** that caps what runs unattended, or holds a chat to `supervised`, keeps it from starting: read when the round is claimed.

## What a run may do without asking

Three boxes under the switch, for each approved agent and folder (`AcpConsent::unattended_rules`), all off. They go with the switch and with the approval, and only the
device window ticks one. Which requests a rule may answer is `request_rules.rs` ([device-core.md](device-core.md), "Fixed rules for permission requests").

| Rule | Who can have it today |
| --- | --- |
| Change files | Claude Code and Neore's own agent, in a worktree of the chat's own. Codex does not say what becomes of a file |
| Run commands | Nobody: Claude Code and Codex run theirs outside our sandbox, and no start of Neore's agent keeps a command in the worktree tightly enough |
| Read the pull request | Nobody yet: the app's own server hears a call and not which turn it belongs to |

The window greys out what an agent cannot have, with the reason (`Unavailable`), and the core refuses to store it for the same reason. Which agent it is goes by the name it gave when
it was last started, which the app's main process adds to the change: the window's word on that does not count.

**The grant** (`unattended/grants.rs`) is the one place that says yes without a person.

- **Only the first message of a chat the run began.** What works in a session can outlive its turn: a sub-agent, a workflow, a command left running. An agent does not always say of a
  request what it belongs to (Claude Code's adapter 0.120.1 leaves the parent of a call out where it does not find it, always for a workflow's), adds a new prompt to a turn that
  still runs, and announces a call right before it asks. So no reading of a request can tell old work from new. In a process that has heard nothing before the run there is none.
  **A run into a chat that is there already waits for the person with everything**, the pull request watch among them.
- **Who knows that.** The core reads the signed calls: the start is a run's, under the same switch-on, makes the chat, and loads, resumes and forks nothing; and this message is the first
  that came for the session. What the person typed in the app's own window it never sees, so the desktop adds whether the agent has worked on anything yet (`run-turn.ts`), and says no
  for a chat that is handed over. Both have to agree.
- **It ends** as the agent's answer to the prompt arrives (the turn is over later: its commands and its folder are looked after first), with a Stop, with the session, with words the
  person puts into the turn, and with a form they answer. A change of the settings that takes the switch, the approval or a rule from it ends it too, and ticking the rule again does
  not bring it back. It is not opened twice, since a call leaves once.
- **The second net:** the request has to be about a call that the agent began in this turn after the prompt left (`session.ts#beganIn`). A sub-agent's names the call that started it, which has to
  have begun there. A sub-agent of a sub-agent and a call to one of the person's servers wait.
- **The worktree** is the one the core has for the session from its signed start, never a folder somebody names. A session without one gets no rule.
- **Right before the yes goes out** the desktop asks the core in the same tick whether the grant still stands (`unattendedGrantStands`). A request is judged on a thread of its own, and a switch can go
  off on the main one meanwhile. The record and the log then name one change more than the agent got.
- **After the change is judged and written down** the switch-on, the rule, the session and the grant are asked for again, last of all. What ended meanwhile keeps the yes back.
- **A rule that is ticked while a run is starting or at work is for the next one:** what git says before the agent starts is read only where a rule is on by then.

**What git says** is fetched by the desktop (`worktree-git.ts`) and judged by the core (`request_rules/git.rs`). The core runs no git, and the desktop's main process is trusted as the core is: it
starts the agent and carries the answer to it. So it hands over what git printed, whole, and decides nothing. It is read twice: before the agent's process starts, which the core holds
it to (a session that is open gets no first reading), and again before the prompt. Either finding counts. Where git fails, says less than was asked, or a word nobody here knows,
there is no grant.

- **The repository's own settings** are held to a list of single names (`git/keys.rs`). No section is taken whole: git puts a program (`gc.recentObjectsHook`) beside plain figures. A note a tool left
  under a branch passes when its name has a hyphen, since none of git's own has one there. Of a section git does not know only the names that were found are listed.
- **A program of the person's** (a pager, an editor, a credential helper) may stay when no file of the worktree decides what it does (`git/command.rs`). Listing the bad ones does not work: `python3.12 -m x`,
  `npx x` and `nice sh` all run a file of the folder. So one shape is taken: one command, its program by a bare name or a full path outside the worktree, and behind it only options and full
  paths outside. A few common commands with a word in them are known word by word. Whatever else a person has set costs them the rule, not their safety, and the log says so.
- **What git would not show:** a value of `core.bigFileThreshold` below git's own, any new file where `status.showUntrackedFiles` is off, and, where `core.ignoreCase` is on, a file or folder that differs
  from one git knows in the case of its letters alone.
- **It is the person's own git** that is asked: the one their terminal finds. An app from the Dock finds another, with another file of settings for the whole computer.
- **The person's terminal** can tell git more than the app hears (`XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL`, `GIT_PAGER`, a folder in `PATH`). The login shell is asked once in a run of the app, as for
  `PATH` (`login_path.rs`); bash twice, since a login shell and any other read different files. Where one leads git to other files, finds another git, or cannot be asked, there is no grant
  (`request_rules/environment.rs`). What a person changes in their shell's files counts once the app starts again.
- **Windows** has no login shell to ask: the app's own variables are the terminal's. Git goes by `HOME`, else by `HOMEDRIVE` and `HOMEPATH`, else by `USERPROFILE`; where the last two do not agree there is no
  grant.

**Who hears of it.** The decision log says "allowed by your rule" with the file, and so does the window under the turn. Of a request no rule answered the log says why, without what it was
about. The backend gets the event that ends a request, with `byRule` and nothing of what it was about.

### Between the yes and the write

The agent writes the file itself, a moment after the core judged it. What that leaves open:

- **A link put in the way meanwhile.** Claude Code 2.1.355 compares where the path led when it asked with where it leads as it writes, and refuses if that changed. Measured with a link
  in place of a new file, of a file that was there, and of its folder: nothing was written through any. What is left is the instant between that check and its write. Neore's own agent
  opens every file by a walk that follows no link (`fs/replace.rs`).
- **Who could do it.** Only something that runs programs in the worktree already: a command the person allowed, or a program of theirs. The agent's allowed changes make no link.
- **Another text than the one shown.** The agent could write something else than it asked for. Nothing here can see that; it is the person's program, as in every request they answer.

Measured with the published adapter (0.120.1) against a local stand-in for the model, with the core and the session code of the app: a file in the worktree, one that is run later and one of a
sub-agent were written without a question. One outside, `.git`, a hook of the repository's, an ignored file, the agent's settings and a command waited, and so did the
first kind again in the next turn, which was typed, and in a second run in the same chat.

### Why no agent may run commands

Only Neore's own agent runs its commands in our sandbox. `Place::with_commands_of` names what its start would have to say; `isolate_ipc` is the one part no start says today.

- **macOS** can hold a command to all of it. Measured with `isolate_ipc` on and off, home hidden, no network: `node --test`, Python's `unittest`, `cc`, `xcrun` and `git` work alike; `open` and `security`
  do not work with it. What fails with it and without is a test that listens on this computer (`listen EPERM`), since no network means none at all.
- **After the turn** is the larger part. A sandboxed command may write any file of the worktree but git's and the shell's: an agent's settings, CI files, an ignored file, `package.json`. None goes through a
  rule, so none is in the record. The folder has to be compared with what it was before, and what is kept out, hidden or run later has to be told.
- **Linux** cannot keep a command from `.git` in a folder it may write in; that takes a mount namespace. **Windows** has no `isolate_ipc` and does not protect those paths from a command.

## What a run may rely on

A chat such a run begins goes without the project's own settings. So it has its instruction, the files of the folder, and what the person has in their home folder. It
does not have the project's skills, commands, sub-agents, servers or hooks, and its `CLAUDE.md` or `AGENTS.md` is not loaded: the agent is told to read it. `deny` and `ask` of
Claude Code's project settings still hold. A form that sets up such a run has to say so.

The comparison of the project's files is left for a run that writes into a chat of the person's own, which is the pull request watch, and for an agent that is not known to
start without the project's settings.
