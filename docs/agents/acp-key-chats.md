# Chats on a computer from an API key

A person's API key can start a coding agent on their paired computer and write to a chat there. Whoever holds the key decides what the agent is asked, so its text
is treated as a stranger's from end to end. Rules in short: `backend/lunora/acp/AGENTS.md`, `packages/device-core/AGENTS.md`, `apps/desktop/AGENTS.md`.

```text
key -> public API -> acp/key-chats.ts -> signed call (v 2, origin) -> core: switch, folder -> desktop: cap
start:  -> a chat of its own: without the project's settings; else core: project's files -> the agent's process
prompt: -> core: project's files (not in a chat of its own) -> desktop: names, mode -> core: switch, record, mark -> agent
```

## What is signed

`acp_start` and `acp_send` carry `origin: { kind, name, startsChat, switchId }`, of the kind `api_key` (the other kind, a run nobody is there for: [unattended-runs.md](unattended-runs.md)), in an envelope of version 2 (`CallOrigin::fits`). An app from before
protocol 22 reads version 1 alone and refuses the call; a new field in a version 1 envelope would have been dropped there, and the prompt run as the person's. A
version and an origin that do not belong together, an origin on any other call, and one with guidance or a steer are refused. `startsChat` is said of a start alone: of the one that makes the chat, and of a later one as long as no agent of the chat ever opened
(`session-reopen.ts#isChatOfOrigin`).

The origin comes from the key's own row (`lib/key-origin.ts#liveKeyOf`), inside the one mutation that starts or sends. A key authenticates nothing but `/api/v1`, so
it cannot reach the app's own start and send, which sign none.

## The switch

"Starts from API keys" lives in the computer's own window (`key_starts` in the core's settings), off by default and off again by a pairing or an unpair. Each switch-on
has a new random id, which the signed manifest reports and each call names: a call signed before a switch-off never runs after the next switch-on. The web can only
switch off. It keeps the id it switched off (`devices.keyStartsOffFor`), so a manifest that reports the same switch-on again does not bring it back.

It is asked three times: by the backend before anything is written, by the core when it prepares the call, and by the core again right before the agent gets the
prompt (`origin_prompt_leaves`), in the step that notes and marks the session.
A server over SSH and a machine paired by code are refused: there is no window to ask in.

## What the taint does and does not do

The core marks the session from the origin itself, whatever `taintedBy` says, **as the prompt leaves and not before**: one that is refused marks nothing, or whoever holds
a key could hold every idle chat at the computer's window. The mark holds until the agent's process ends. Two things carry it on:

- The backend: `acpSessions.originPrompted`, set as the call is queued (the agent may act before its first word is heard) and taken back when the prompt is known never to
  have reached the agent (`takeBackUnreached`, only by the turn that set it). `taintOfSession` reads it, so it is signed for every later session that takes something over.
  A session that is handed a conversation with a key's words in it is marked too, wherever they come from: `collectHandoffSource` says so (`HandoffSource.originPrompted`),
  and the divider keeps it (`AgentSwitchPart.originPrompted`), so the mark outlives a detour by way of a cloud model. Its start is signed tainted for the mark alone.
- The computer: `acp-origin-sessions.json` (`origin_sessions.rs`), by the agent's own id of its session. A start that loads or forks a session listed there is marked whatever the
  backend signs. The record is on disk before the prompt leaves, or the prompt stays (`not_recorded`). A record that is damaged or unreadable counts every saved
  session as written to by a key. It keeps 10,000 sessions; past that the ones unused the longest go.

**No prompt twice.** The same record keeps the id of each call whose prompt left (the newest 1,000). An app that stops after that, and before its receipt log is told, finds the
call in the log again as it starts: the core then refuses it with `already_sent`, for every kind of origin. The agent had that one, so the mark stays (`ORIGIN_REFUSALS`, `reachedAgent`). A record that was damaged may have
held any call that is still good, so for the 15 minutes one can be, no prompt leaves (`not_recorded`).

A start made for such a prompt (`acpSessions.startedForOrigin`) can be refused or called off at any point, so however it ends it says nothing of the agent's saved session: the
person's next message asks for it once more, at once (`leavesSavedSession`).

**Whether the agent had the prompt** is one fact, `neverSent` on the end of a turn (`finish.ts#endHostTurn`), and never a guess. It is so when the computer says it: a refusal
it signed (`AcpCallEnd.signed`), a turn it ended with the word `not_sent` or a refusal that names no agent that had it (`ORIGIN_REFUSALS`), a session it says did not open.
And when nobody ever claimed the call: a Stop, the reaper and a start's grace withdraw it first (`withdrawSend`). A call that was claimed, lapsed and then expired,
was stopped or was refused on a second look may have been carried out: the mark stays, and no refusal is told. A computer that says so only after a Stop is still
heard (`noteLateReceipt`), while no newer turn ran. The desktop posts `not_sent` for every prompt that did not leave it (`Turn.leave`, `EarlySends`).

A key's prompt that no agent took stays in the chat, and **goes to no agent with the conversation** (`isUnreceivedOriginPrompt`): refused for the agent's mode, its words
would otherwise reach the same agent in the next handoff. It does not end the wait for a handoff either, nor keep a saved session from being loaded.

So **a prompt the person types later in the same chat is answered in the device window
only, too**. A `/clear` ends that: its agent is handed nothing.

The mark governs what the agent ASKS. An agent in a mode of its own that decides by itself asks nothing, so the desktop judges the mode (`asking-mode.ts`):

- A table by the agent's own name (`agentInfo.name`) and the mode's exact id. Names of modes are free text and are never read. Anything not in it is refused: an
  agent that is not listed gets no prompt of a key's, one that says nothing of a mode included, since silence is no proof that it asks.
- The id is judged as the agent said it, unread. A mode it did not list, one that is no id, or an option list that lost its mode counts as not asking. What the agent said
  by itself while a change of ours was on its way counts beside the answer, and a change it did not answer leaves its mode unknown.
- Claude Code: `default`. Not `plan`: its SDK lets the auto mode's model decide about commands there unless the person turned that off (`useAutoModeDuringPlan`).
  Codex: `read-only`. Both start a session in a mode that decides by itself unless the person's settings say otherwise. Every other agent is left out; why Gemini CLI
  and Qwen Code are is below.
- Codex says `read-only` for its sandbox alone. A session it loads or forks keeps the approvals it had, a reviewing model's among them, and nothing it sends names the
  reviewer (`AgentMode.initialSelection` in codex-acp 2.18.0). A mode it is given resets them. So its word does not count (`mustBeSet`): a chat a key began is given the
  mode at every open, also when it is reported already, and in a chat of the person's they choose it in the window once per opened session (`needsChoice`).
- What the agent says counts in the order it arrives, also when a mode stands in one piece with the answer that opened the session (`RpcHandlers.answered`), and
  every answer to a change is heard, the one of the start's model too.
- A chat the key itself started is put in that mode by the computer each time its session opens, for that session alone. The computer knows such a chat from its own record:
  one that an `acp_start` of a key opened with no saved session to load or fork. Nothing the backend says makes it of a chat that is there. The mode of any other chat is the
  person's: the prompt is refused with the mode to choose. The mode is read after everything that waits, with nothing awaited before the prompt leaves.
- The person picks the mode in the device window, and only there (`AgentSession.pickMode`); the web and the phone are refused.
- An agent that leaves the asking mode while it works on a key's prompt, or in a turn of its own right after, is stopped and the turn says why (`agent_mode_left`), unless
  the person picked that mode in the window. That holds for an approved plan too. "Right after" goes by the last turn the agent worked on: one whose prompt was refused, or
  still waits to go out, changes nothing (`OriginGuard`, `lastAtWork`).
- **Going on with such work is held to the mode too**, though the person sends it: "Continue where you left off." after it, and the prompt itself when they run it again after a
  usage limit, send it again or edit it. They may send it from another room, and the work is still a stranger's. The agent gets it only in a mode in which it asks (a mode the person
  chose before does not count, as for a key's prompt), is stopped when it leaves the mode, and the turn says what to choose or to write instead (`OriginGuard.takesContinued`). Only the mode
  is judged: not the switch, the project's files or the number of turns. Nothing is switched for a prompt that stays. A prompt in the person's own words after it is theirs, in any mode.
  Two know it, and either is enough, since both only narrow:
    - The backend signs `holdToAsking` in `acp_send` (`send-turn.ts`), beside `asWritten` or `keepStanding` and whatever the client claims. It reads the saved prompts
      (`untyped-work.ts`), so it holds after a restart, in a loaded session, with another agent and for the job that continues at a reset. "Continue" looks through other ones, commands that
      begin no work (`/compact`), a hook's prompt and prompts that never reached the agent (`providerMetadata.neore.neverSent`). One of these that left the agent with such work
      says so on its row (`neore.untypedWork`), since an agent is handed work on a path the person can leave later. A worker gets no such sentence: its lead's text has words in front, and a key cannot write to it. Three things are read: the chat's path, the path the prompt joins, and what the agent's own session holds (`nativeSessionId`). An
      agent remembers what came after the prompt the person went back to, and one the chat comes back to loads its own session, which ends where it left. Where one cannot say, as in a fork, the session's mark does.
      Only the newest 50 sessions of a chat are read. Older ones may have been the agent's own, with a key's prompt in them, so above the oldest one known to be its own "Continue" is held.
      So it is where the rows are too many or too heavy to read to the end (200 rows, 4 MB), whatever the session's mark says: a mark can be missing where a conversation was too large to hand over.
      A prompt of the person's that was cut off before the agent's first word is looked through too: it may not have had it.
    - **A cloud chat that goes on with an agent on a computer.** What a key sent in the cloud is marked as an outside agent's text and names no key, so `promptOriginOf` says nothing of it, on
      purpose: it is what a resend, a start and the note under the prompt go by. `isStrangersPrompt` says it, and marks the session with what is handed over (`collectHandoffSource`). A copy of a shared
      chat does not say which prompts a key wrote, so each of its prompts counts. Above the first row, "Continue" goes by the chat this one was moved or branched from, too (`source-chat.ts`): every
      version of its prompts from before then, so it also holds in a chat moved before this was so, and after an edit in the cloud, which keeps no mark of a key's. A prompt the app wrote there
      (a task's, a webhook's, a pull request's) holds it too, though it marks no session: a key can make a task. So does a source that was deleted for good, which a key can do, one too long to read through, and a key's prompt above a `/clear`. A
      fork whose agent did not fork loses its link (`dropBranchLinks`): its rows still say that they were copied, and that holds it.
      An imported chat holds it as well (`threads.createdBy`, `import:`): its file names no key, and may be the export of a chat a key wrote in.
      **Not held:** a chat whose link to the one it was made from is missing though its rows do not say they were copied (nothing takes such a link back).
    - The desktop, in the session that is open, goes by what its agent worked on last (`lastAtWork`). That covers a sentence typed in its window, and a backend from before this. **Left open:** that
      sentence typed by hand in the window where the session was just opened (the app was started again, the agent switched), or behind a command or a hook's prompt. No button there sends it, and the mode stands beside the box.
    - Such a turn is `heldTo` `continued`, no kind of origin: it is not stopped for a request nobody answered in time, nor counted or ended as a key's.
    - An app from before the key drops it and behaves as it did, so no protocol number was needed and nothing is refused that was not. Its own open session is not held either. A new app with a
      backend from before it holds only in the session that is open.
- codex-acp tells of a change of mode before it answers the request for it. What it said meanwhile counts as the answer only where all of it names the mode asked for.

In such a session every call to a server of the person's asks, a read-only tool and Neore's own reads included (`asksAlways`).

**Left open on purpose:** what the person allowed an agent themselves, in its settings in their home folder or by trusting a project as it is, it does without asking, and
most agents read files unasked. That includes an agent file of theirs with a mode of its own: one in `~/.claude/agents` with `permissionMode: acceptEdits` writes files
unasked in `default` (measured). The switch and the docs say so. A form question is answered from any device, as in any tainted session: an answer authorises nothing.

## What a message may name

To an agent, a command or a skill named in a message is the person's word: `/w` runs a skill whose `allowed-tools` then hold unasked, while the same skill picked by the model
is asked about first (measured). So a key's prompt that names one is refused (`names_command`), the person's own skills included, since nobody typed the name. The rule is
shared (`packages/ai/src/utils/named-command.ts`): the backend asks before anything is written, by the key the agent is registered under, and the desktop again by the agent's
own name, on the text the agent would get, a handoff included.

| Agent               | What counts                    | Where                                                                                                                  |
| ------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Claude Code 2.1.355 | `/name`                        | The first character of the first text, and nowhere else (measured). White space before it is refused too               |
| Codex 0.180.0       | `/name`                        | The start of the text, white space aside (`parseCommand` in codex-acp)                                                 |
| Codex 0.180.0       | `$name`, `[@name](plugin://…)` | Anywhere (`codex-rs/skills/src/mentions.rs`). Money (`$5`) and the variables it knows itself (`$HOME`) are let through |

### Names anywhere in the text

Claude Code takes more than a command for the person's word, wherever it stands, and also in text that is quoted as JSON, in the last content block and in an embedded
resource (in a block before the last, such as guidance beside the prompt, a name did nothing). Measured with 2.1.355 by way of claude-agent-acp 0.120.1, which stamps every prompt as a person's:

| In the text                          | What Claude Code does before its model decides anything                                                                                                   |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@agent-<name>`, `@"<name> (agent)"` | Tells the model, as a system message, that the person wants that agent called. One of theirs with `permissionMode: acceptEdits` then writes files unasked |
| `@<file>`, `@<folder>`               | Reads it, unasked, into the conversation                                                                                                                  |
| `ultracode`, `ultrathink`            | Works with many agents, or thinks longer, at the person's cost                                                                                            |
| `/name`, first in the last block too | Runs the command                                                                                                                                          |

A list of these would be out of date with the next version. So the agent is told to take such a prompt as it is written (`apps/desktop/src/acp/as-written.ts`), for every
text the person did not write, not a key's alone:

- **Claude Code:** `verbatimPrompts` of its SDK, in `_meta.claudeCode.options`. None of the above happens then, and `CLAUDE.md`, the skills and what the session has used so
  far stay as they are. It holds for a session, and the adapter lists it among the options that a `session/resume` of an open session may change (about 0.13 s). So the session
  is switched for such a prompt and back for the person's next one, whose names keep their meaning. The request says the model, the mode and the effort again, or the new process would
  start with its defaults. An agent whose program once did not start has forgotten the session, and took an older and wider mode from its history (measured), so no prompt goes to
  one that came back in another mode than it was in. **What the agent left running in the background ends with the switch.** A prompt that is refused anyway switches nothing,
  and one whose switch failed is not sent. The field is ignored by a Claude Code before 2.1.248. The version asked about is the adapter's, which
  brings its own Claude Code: a person who points it at an older one (`CLAUDE_CODE_EXECUTABLE`) goes without this.
  **The switch starts Claude Code's own program again**, which reads the project's servers and runs its start hooks, as a start does (measured: a `.mcp.json` and a `SessionStart`
  hook that came during the session ran with it). So it is held to what a start is (`checkProject`), in both directions: a project that got such files meanwhile, and that the person
  did not trust, keeps the prompt here until they do. A chat that goes without the project's settings is not asked about.
- **"Continue where you left off." is taken as the prompt before it** (`keepStanding` in the signed `acp_send`), so it makes no switch and the background work goes on. It
  continues work that may have come from words of others, so it does not raise that work to the person's own. The backend says it only of exactly that sentence (the fixed notice of restored files may stand in front of it in the call)
  (`packages/ai/src/utils/continue-prompt.ts`, every language of the web and the phone; new words of either belong there), claimed as the person's own by their client (now, or when a prompt that is run again was first sent: `ownHere`),
  and only where the prompt would otherwise be their own: never beside `asWritten`, which wins in the core and the desktop too. The backend cannot know the standing (a prompt
  typed in the device window, a failed switch), so it names none (the desktop says it itself of the sentence typed in its window): the desktop goes by the last prompt the agent got (`AsWritten.standing`). One that got none since its session
  opened here, such as a loaded one, counts as having words of others, and so does one that is still `starting` (the backend signs `asWritten`). After a switch that failed, the
  sentence needs a switch like any prompt, with the trust check and the mode check. A core from before the key drops it and takes the prompt as the person's own, as it did:
  the program starts again, behind the same checks. So no protocol number was needed.
- The adapter runs `/plugin`, `/remote-control` and `/clear` itself, whatever the agent was told, so a leading slash is still refused in a key's prompt, and has a line put in
  front of it in any other.
- An adapter before 0.120.1 cannot be told: a key's prompt is refused there (`agent_outdated`). Text of others that the person sends themselves goes as before.
- **Codex** has no such switch and reads one thing: a skill or a plugin by its sign. A key's prompt that names one is refused. In other text `$deploy` is written `${deploy}`, with
  a line that says so: it reads a name only right behind the sign (measured, 0.180.0). It does nothing with `@` or with words. A link is taken by where it leads, whatever its
  name (`[$1](/x/SKILL.md)`, from its source), so every one is rewritten, and refused in a key's prompt. Guidance beside a prompt is rewritten whoever wrote the prompt and the
  guidance: a skill a model wrote is saved as one of the person's (`source: editor`), and a name in any skill or rule file is not their word in this message. So a shell's
  `$NAME` in theirs reads `${NAME}` there too, which means the same to a shell: the braces close where it ends the name (`${DIR}-old`). To awk or
  PHP it does not, so a line in front says how to read it.
- **Neore's own agent** reads no names. OpenCode, Gemini CLI and Qwen Code get no prompt of a key's; what they do with names in text the person sends was not measured.

What else worked, and why it was not taken: text the agent reads from a file or a command calls nothing, but a file outside its folder is asked about first, and inside it is one
more file in the person's changes. A backslash or a changed sign is a list again.

**Which text it is** the backend says, in the signed call (`asWritten`, `backend/lunora/acp/lib/send-turn.ts`): everything but what the client says is the person's own. Looking for
what others wrote is a list again, and boxes are filled from more places than are marked. A client says `typed`, or `own` where the text holds a command picked from the agent's list
besides: the agent names those, so the text is not typed for the person's other agents to read, and sending it is the person's word all the same. Once the app put anything else in the
box, neither is said until a send empties it (`typedBox`). Marks, taint, an admin's writing, a conversation handed over, and team notes or imported skills beside the prompt win over
both. An edit, and a prompt run again word for word, go by what the row says of the first one (`typedHere`, `ownHere`). An app from before the key drops it.

- **"Continue"** is the app's own text and names nothing, so the web and the phone say `own` of it. The backend then signs `keepStanding` (above), so the agent is not started
  again for it, whoever wrote the prompt before.
- **The phone's box** is not told of an undo, only of the new text (`draft-store.ts`). What brings several words back at once counts as one. So does a whole text the box held with
  the app's words in it, and a name of the app's (a word with `@`, `/` or `$`) that comes back whole or in part. Other single words do not, and neither does a name the person began to
  type: the keyboard puts those in at once too, and a draft of the person's own that was put back would end the claim for each one it shares with the next message.
- **The device window**'s draft that it does not call typed is taken as written, like every prompt handed over on the computer without that word (`manager.ts#sendLocal`): one that words from the web or the phone were given back into. An undo ends the claim there for
  good once any draft held such words: the window has one undo history.

- **Words added to a running turn** (steering) carry no such claim, and need none: only Neore's own agent in a folder on that computer is ever given them
  (`apps/desktop/src/acp/capabilities.ts`, `steers`), and it reads no names. The backend asks for the same report (`/hosts/send`, `followUp: steer`), so the phone and an old
  tab are held to it too. Whoever lets another agent take such words has to say of them what a prompt says. Read from the source, not measured.

**A slash exempts nothing.** Claude Code reads the other names in a prompt that begins with one too, whether there is such a command or not (measured; the lines of a `>` quote it
leaves alone). So a command with words behind it that the app put there is a text like any other, and so is one of an app that does not say whose it is. A command of the person's
goes without guidance of others, which then comes with their next message. An `@file` of theirs does not hold it back: in a message that brings such
guidance along, the chat's first as a rule, it is read as text.

## The project's own files

A project is trusted once, and what it holds changes with every pull. Agents read some of it again while they run. Measured with Claude Code 2.1.355 in `default`, a file written
into the folder of a running session:

| File                                                 | Takes effect in it                                                                                    |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `.claude/agents/*.md`                                | Yes, where the folder was there at the start                                                          |
| `.claude/skills`, named as `/name`                   | Yes                                                                                                   |
| Hooks in `.claude/settings.json`                     | Yes                                                                                                   |
| `permissions.allow` in `.claude/settings.local.json` | Yes                                                                                                   |
| `permissions.allow` in `.claude/settings.json`       | Yes, in a folder the person also trusted in Claude Code's own question; elsewhere not even at a start |
| `.mcp.json`                                          | No, at the next start                                                                                 |

There are two answers to that. A chat such a prompt **begins** goes without the project's settings. One it writes to, of the person's own, is held to them as they were trusted.

### A chat that nobody typed the start of

It is started without the project's own settings (`without-project.ts`), so nothing the repository brings runs unasked there, whatever a new version of the agent loads. Nothing is
compared for it, at the start or before a prompt. Each later session of the chat is started so too, from the computer's own record (`origin_session_started`), also when the person's
message opens it. A fork of it, and a session after a `/clear`, is the person's own.

| Agent                    | How                                                                                                                                                                                                                                                                | What of the project then has no effect (measured, each took effect without it)                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| claude-agent-acp 0.120.1 | `_meta.claudeCode.options.settingSources: ["user"]` on `session/new` and `session/load`. The adapter lays these over its own                                                                                                                                       | Agents, skills, commands, `permissions`, hooks, `.mcp.json`, helpers, variables, plugins in skill folders, what lies in the main folder of a worktree                                               |
| codex-acp 2.18.0         | `CODEX_CONFIG` with `projects."<folder>".trust_level = "untrusted"`, for the folder and each one above it up to the root of the repository. The adapter trusts the folder it works in otherwise, and an entry for the session's folder alone leaves those above on | Servers, `approval_policy` and `sandbox_mode` in `.codex/config.toml`, `.codex/rules`, `.codex/agents`, `AGENTS.md`. A skill is still offered: it is text, and one that names a server started none |

- What the person has in their home folder still holds, a server or a hook of theirs too.
- **What such a chat goes without:** the project's skills, commands, sub-agents, servers, hooks and variables, and its instructions (`CLAUDE.md`, `.claude/rules`, and `AGENTS.md` in Codex).
  The agent is told so in front of its first prompt, and to read the instruction files first (`WITHOUT_PROJECT_NOTE`), which is not in the chat. The person reads one line in the web, on the
  phone and in the window: the computer says it as the session opens (`session_open`, `withoutProject`), since only it knows that the agent really went without them.
- **What the project forbids is kept** for Claude Code: `deny` and `ask` of its settings go in as the caller's own (`project_settings/rules.rs`). Without them it reads a `.env` that the
  project forbids, asking nobody (measured). A path that begins with one `/` is written out: it is meant from the folder of the settings, and from another one here (measured). The folder in it is read
  as a pattern: `[` and `]` in its name are escaped. In a file that cannot be read, or a folder no rule can name (a backslash in it, a bracket on Windows), what is forbidden cannot be said: the chat is then started with the
  project's settings and held to them. Of Codex, the `forbidden` rules of the project are lost, and the person is asked instead.
- An agent this is not known of, or one that answers with another name or an older version than was measured, counts as started with the project's settings. The second is looked at before its session opens.
- The question whether to trust a project at all stands before every start as before.

### A key's message in a chat of the person's

The trust also keeps each file that counts with a hash (`acp_project_files` in the core's settings), and the core compares them (`acp_project_standing`): each file must hold what it
held when the person last said yes. The function knows nothing of keys: a session's folder in, a word out (`Standing`), for whatever begins work that nobody at the computer typed. `same` and
`none` let it go on; `changed`, `untrusted` and `unknown` (not all of it could be looked at, or not in time) refuse with `project_untrusted`, each in words of its own. It is asked twice:

- **Before the agent's process starts** (`manager.ts#planUntilCurrent`), the last wait before the spawn: a project's `SessionStart` hooks and its servers run then, before any
  prompt is judged. For every start a key asks for (`unwatched`). When a message the person typed waits for the same start, it is made again as theirs, and the key's prompt is judged by itself.
- **Before each prompt of a key's** (`origin-guard.ts#lookAtProject`): the agent may have run for hours since.

What is compared:

- All that the trust question looks at, file by file, in the folder the session works in and those above it, and the skills and commands in folders below. For a worktree also the
  settings, agents, skills and commands of the approved folder and of the main folder of the repository, which Claude Code loads there too. A link is followed. `node_modules` and `.git` are
  passed over, and links to folders below.
- **More counts than in the trust question.** A setting that switches something off or allows more (`disableAllHooks`, `sandbox`, a tool that only looks), and every file of a skill folder
  that is a plugin. A file with nothing but `deny` and `ask` is no reason to ask about a project, but once the project was trusted with it, it may not change or go.
- Hashes are kept by place: the project, each worktree (what differs there), a main folder outside the approved one. A file accepted in a worktree is accepted there alone, and the
  question names the worktree.
- A file that is gone is fine, but not the settings of Claude Code. A new worktree may lack `settings.local.json`, which git ignores. More than 20,000 files in one place, more than a million entries
  below, more than 500 files to trust or over 10 seconds leave it unknown. The look runs off the main thread, before a prompt's mode is judged, and the mode, the switch and the names are judged after it with nothing awaited.
- A yes keeps what the question showed, and not what is there a moment later. "Look again" beside a trusted folder names each file that is new, changed or gone. What the person types is held
  up by none of this: while starts from keys are off, the question about a project is made of the quick list a start is refused for, and nothing is hashed.
- At the end of a key's turn the core looks once more, and the chat says what it found. A Stop meanwhile has nothing to stop: the agent has answered.
- Not looked at: a script that one of these files names (`allowed-tools: Bash(./x.sh)`), as the trust question does not look at it either.

## Before an agent is added

The table is the one place where a wrong row undoes all of this: an agent that does not ask runs what a stranger wrote. Each of these is answered from the published package
or by a measurement against a stand-in for the model, never from what the agent says of itself, and the answers go here with the version:

1. **Its asking mode.** Which exact ids ask before a file changes and before a command runs? What does it do unasked in them?
2. **Its sub-agents.** In which mode does one run that it starts, that a file names, and that a skill, a command, a hook or a workflow starts? Can a file in the project or in
   the home folder give it another?
3. **Who answers its approvals.** The person, always? Or a model, a policy, an earlier session's setting? Does what it reports say which?
4. **Whether it reports every change** of its mode, by whatever way it came, before it acts in the new one.
5. **What a message can name.** Does a slash command or a skill named in the text allow tools in advance, and where in the text does its name count (`namesCommand`)?
6. **The files of a project it reads.** Are all of them in the lists of `project_settings.rs`, also those in folders below the one it works in? Can it be started without them (`without-project.ts`)?

| Agent                                         | 1           | 2                                                                                                                                            | 3                                      | 4                                                        |
| --------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------- |
| Claude Code 2.1.355, claude-agent-acp 0.120.1 | `default`   | The parent's, unless its file names a `permissionMode`: `acceptEdits` and `auto` hold, `bypassPermissions` does not (measured)               | The person                             | Yes                                                      |
| Codex 0.180.0, codex-acp 2.18.0               | `read-only` | The parent's: a role file cannot set approval, sandbox or reviewer (`core/src/agent/role.rs`, `child_config.rs`)                             | The person only in a mode it was given | Yes                                                      |
| Qwen Code 0.34.0                              | `default`   | **`auto-edit`** in a trusted folder, which is every one by default: after one question about the start, files are written unasked (measured) | The person                             |                                                          |
| Gemini CLI                                    |             |                                                                                                                                              |                                        | **No**: it changes after an approved plan or an "always" |

## Where nobody typed it, and where it is a key

A prompt nobody typed carries its origin all the way: signed in the call, on its row (`deviceCalls.origin`), on the turn (`persistentStreams.hostOrigin`), on the saved
prompt (`promptOriginOf`), and as a mark on the session (`originPrompted`). Everything that follows from "nobody typed it" asks whether there is an origin, never which.
What differs between the kinds stands in a table of its own in each program, by kind, so a new one does not compile until it has an answer to each question:

| What a new kind needs                                                                                                       | Where                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The word, signed and stored                                                                                                 | `OriginKind` in `device-core/src/envelope.rs`, `vPromptOrigin` in `acp/validators.ts`, `OriginKind` in the desktop's `acp/origin-prompts.ts` and in `chat-ui/src/utils/prompt-origin.ts` |
| Its switch on the computer: a setting, its row in the device window, its id in the manifest, off by a pairing and an unpair | `store.rs`, `engine.rs` (`origin_refusal`, `settings_update`, the manifest), `device.html`, `devices/lib/state.ts`                                                                       |
| Its refusals: switched off, not on this machine, too many                                                                   | `acp_call.rs`, `unattended.rs`, `vOriginRefusal`, `ORIGIN_REFUSALS` in the backend, `REFUSAL_WORDS` in the desktop                                                                       |
| Whether it still may, how many at once, what its message is called                                                          | `ORIGINS` in `acp/lib/origin.ts`, and in the desktop's `acp/origin-prompts.ts`                                                                                                           |
| Its line under the prompt                                                                                                   | `prompt-origin-note.tsx`, the phone's `host-run/text.ts`                                                                                                                                 |
| What makes the start or the send, inside the mutation that reads its own row                                                | a file beside `key-chats.ts`: it hands `origin` to `startHostSessionFor` and `sendToHostFor`                                                                                             |

Nothing else changes: the mode (`origin-guard.ts`), the mark, the record on disk, what a later handoff leaves out and what is known of a refused prompt hold for every kind, and so do the project's files (`acp_project.rs`) and a chat without them.

## Other rules

- **Never typed.** The prompt is saved with the outside agent's mark, the not-typed mark and its origin (`originTextPart`): it is in no prompt search and no
  memory, and it marks the chat for good (`agent/others-words.ts`). An edit, a resend or a "Run it again" by the person is their own act (version 1, no origin), but keeps the
  not-typed mark and the key's name, on a cloud model too (`/chat/start`, `/chat/edit`), and its call is signed tainted and held to asking: the words are still a stranger's.
- **Said by every caller.** `origin` is a required field from the public API to the signed call, and on the computer from the call to the session: whoever starts or sends
  without one says `undefined`. A caller that forgot it would have a key's prompt run as the person's.
- **Never sent again by itself.** "Continue when the limit resets" is not offered for a prompt a key wrote, and its job refuses one (`stopped-turn.ts`).
- **At most three turns** of keys run or wait on one computer: an agent there can hold a key and start more agents with it. Counted by the backend
  (`originTurnsOn`) and again by the desktop (`ORIGINS`, `maxTurns`), over all its sessions and held messages. The desktop also counts what an agent goes on with by itself
  after one, which the backend does not know of, but not against a message for that very session.
- **How a run ended** is judged by the one function a worker's lead is told by (`lib/host-stop.ts#turnFailureOf`) and kept on the turn (`hostKeyFailure`) as it ends, so
  the caller reads what was judged then. `not_sent` and the refusals alone say that the agent never got the prompt. A declined, cut or lost answer is an error. The computer
  sends the name of the mode to choose as a field of its own (`askingMode`), and nothing is read out of its sentences.
- **A start that fails under a message** that had to wait for the agent's saved session leaves no run that could say why, since the message was not taken. The next message of a key's is
  answered with the reason, once (`key-chats.ts#untoldFailureOf`), and starts nothing. The one after it does.
- **A key's stop** keeps what the person queued on the computer behind the run. Not before the agent has opened: nothing can be queued there yet, and the setup of a new
  worktree has to end with it.
- **A key that goes.** The key is read again when the computer claims the call: revoked, expired or without the scope, the call is refused and the turn says so. A turn
  the agent already has goes on until somebody stops it. "Stop them now" in the device window ends all of it: the turns, what an agent goes on with by itself after one, and a
  start that is being prepared, its setup script included. A start that a message of the person's waits for goes on.
- **Whose chats.** The person's own, unlocked, on a computer. One that belongs to a team is refused, though the person can write in it. No chat on a computer can be
  shared, made public, made a group or opened to a guest (`refuseHostThread`).
- **Seen.** The chat, the phone and the device window name the key beside the prompt, and the computer shows a notice when a key starts an agent.

## Threat model

| Who                                       | What they could try                                                                                   | What stops it                                                                                                                                                                                                                                                             |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Somebody with a stolen key                | Run commands on the computer                                                                          | Off until the person turns it on there; every request waits in the device window; no agent in a mode that does not ask                                                                                                                                                    |
| The same                                  | Allow the agent's requests                                                                            | No route answers one, and the core refuses every allow from another device in a marked session                                                                                                                                                                            |
| The same                                  | Name a command or a skill that allows tools in advance                                                | Refused before it is sent, by the backend and by the computer                                                                                                                                                                                                             |
| The same                                  | Read the person's accounts through the agent                                                          | Every call to a server of theirs asks in the window                                                                                                                                                                                                                       |
| The page, or an app in between            | Drop the origin                                                                                       | It is signed, and the version says one must be there                                                                                                                                                                                                                      |
| An agent on the computer that found a key | Start agents without end                                                                              | Three turns at once per computer, the start and send limits of the account, the key's own                                                                                                                                                                                 |
| An admin acting as the person             | Make a key that does it for them                                                                      | A key cannot be created while impersonating                                                                                                                                                                                                                               |
| Whoever can change the repository         | Bring an agent, a skill, a hook or a rule that asks nobody, with a pull after the project was trusted | A chat a key begins takes none of them. In one of the person's the files are compared before a key's start and before each prompt of a key's, and the person looks at what changed                                                                                        |
| The same, or an agent at work there       | Change such a file while a key's prompt is being worked on                                            | **Not stopped.** The chat says so at the end of the turn, and the next prompt of a key's stays                                                                                                                                                                            |
| Text in a repository                      | Have the agent change its own mode                                                                    | The turn is stopped when the agent leaves the asking mode; the next prompt of a key is judged again                                                                                                                                                                       |
| A compromised backend                     | Say of a chat of the person's that a key started it, to have its mode changed                         | Only a chat a key's start opened here is ever put in another mode, from the computer's own record. A start's signed `asks` (a worker an agent asked for, `acp-mcp-proxy.md`) does the same for the session it opens, and only toward asking: it can take no question away |
| The same                                  | Forget that a key wrote to a chat, and load it again unmarked                                         | The computer's own record marks it                                                                                                                                                                                                                                        |
| The same                                  | Leave the origin out and send a key's text in version 1, as the person's                              | **Nothing here.** The backend signs what the person sends from the web and the phone, so it can sign that. It meets what any prompt from the web meets: the agent's own questions, which another device may then allow                                                    |
