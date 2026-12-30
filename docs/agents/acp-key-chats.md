# Chats on a computer from an API key

A person's API key can start a coding agent on their paired computer and write to a chat there. Whoever holds the key decides what the agent is asked, so its text
is treated as a stranger's from end to end. Rules in short: `backend/lunora/acp/AGENTS.md`, `packages/device-core/AGENTS.md`, `apps/desktop/AGENTS.md`.

```text
key -> public API -> acp/key-chats.ts -> signed call (v 2, origin) -> core: switch, folder -> desktop: cap, mode -> core: switch, record, mark -> agent
```

## What is signed

`acp_start` and `acp_send` carry `origin: { kind, name, startsChat, switchId }`, of the one kind `api_key`, in an envelope of version 2 (`CallOrigin::fits`). An app from before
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
- codex-acp tells of a change of mode before it answers the request for it. What it said meanwhile counts as the answer only where all of it names the mode asked for.

In such a session every call to a server of the person's asks, a read-only tool and Neore's own reads included (`asksAlways`).

**Left open on purpose:** what the agent's own settings files allow, it does without asking, and most agents read files unasked. Neore cannot see those rules. The
switch says so. That includes the slash commands the person or a trusted project gave an agent, which a key's prompt can name. A form question is answered from any device, as in any tainted session: an answer authorises nothing.

## Before an agent is added

The table is the one place where a wrong row undoes all of this: an agent that does not ask runs what a stranger wrote. Each of these is answered from the published package
or by a measurement against a stand-in for the model, never from what the agent says of itself, and the answers go here with the version:

1. **Its asking mode.** Which exact ids ask before a file changes and before a command runs? What does it do unasked in them?
2. **Its sub-agents.** In which mode does one run that it starts, that a file names, and that a skill, a command, a hook or a workflow starts? Can a file in the project or in
   the home folder give it another?
3. **Who answers its approvals.** The person, always? Or a model, a policy, an earlier session's setting? Does what it reports say which?
4. **Whether it reports every change** of its mode, by whatever way it came, before it acts in the new one.
5. **What a message can name.** Does a slash command or a skill named in the text allow tools in advance?

| Agent | 1 | 2 | 3 | 4 |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.355, claude-agent-acp 0.120.1 | `default` | The parent's, unless its file names a `permissionMode`: `acceptEdits` and `auto` hold, `bypassPermissions` does not (measured) | The person | Yes |
| Codex 0.180.0, codex-acp 2.18.0 | `read-only` | The parent's: a role file cannot set approval, sandbox or reviewer (`core/src/agent/role.rs`, `child_config.rs`) | The person only in a mode it was given | Yes |
| Qwen Code 0.34.0 | `default` | **`auto-edit`** in a trusted folder, which is every one by default: after one question about the start, files are written unasked (measured) | The person | |
| Gemini CLI | | | | **No**: it changes after an approved plan or an "always" |

## Where nobody typed it, and where it is a key

A prompt nobody typed carries its origin all the way: signed in the call, on its row (`deviceCalls.origin`), on the turn (`persistentStreams.hostOrigin`), on the saved
prompt (`promptOriginOf`), and as a mark on the session (`originPrompted`). Everything that follows from "nobody typed it" asks whether there is an origin, never which.
What differs between the kinds stands in a table of its own in each program, by kind, so a new one does not compile until it has an answer to each question:

| What a new kind needs | Where |
| --- | --- |
| The word, signed and stored | `OriginKind` in `device-core/src/envelope.rs`, `vPromptOrigin` in `acp/validators.ts`, `OriginKind` in the desktop's `acp/origin-prompts.ts` and in `chat-ui/src/utils/prompt-origin.ts` |
| Its switch on the computer: a setting, its row in the device window, its id in the manifest, off by a pairing and an unpair | `store.rs`, `engine.rs` (`origin_refusal`, `settings_update`, the manifest), `device.html`, `devices/lib/state.ts` |
| Its refusals: switched off, not on this machine, too many | `acp_call.rs`, `vOriginRefusal`, `ORIGIN_REFUSALS` in the backend, `REFUSAL_WORDS` in the desktop |
| Whether it still may, how many at once, what its message is called | `ORIGINS` in `acp/lib/origin.ts`, and in the desktop's `acp/origin-prompts.ts` |
| Its line under the prompt | `prompt-origin-note.tsx`, the phone's `host-run/text.ts` |
| What makes the start or the send, inside the mutation that reads its own row | a file beside `key-chats.ts`: it hands `origin` to `startHostSessionFor` and `sendToHostFor` |

Nothing else changes: the mode (`origin-guard.ts`), the mark, the record on disk, what a later handoff leaves out and what is known of a refused prompt hold for every kind.

## Other rules

- **Never typed.** The prompt is saved with the outside agent's mark, the not-typed mark and its origin (`originTextPart`): it is in no prompt search and no
  memory, and it marks the chat for good (`agent/others-words.ts`). An edit, a resend or a "Run it again" by the person is their own act (version 1, no origin), but keeps the
  not-typed mark and the key's name, on a cloud model too (`/chat/start`, `/chat/edit`), and its call is signed tainted: the words are still a stranger's.
- **Said by every caller.** `origin` is a required field from the public API to the signed call, and on the computer from the call to the session: whoever starts or sends
  without one says `undefined`. A caller that forgot it would have a key's prompt run as the person's.
- **Never sent again by itself.** "Continue when the limit resets" is not offered for a prompt a key wrote, and its job refuses one (`stopped-turn.ts`).
- **At most three turns** of keys run or wait on one computer: an agent there can hold a key and start more agents with it. Counted by the backend
  (`originTurnsOn`) and again by the desktop (`ORIGINS`, `maxTurns`), over all its sessions and held messages.
- **A key that goes.** The key is read again when the computer claims the call: revoked, expired or without the scope, the call is refused and the turn says so. A turn
  the agent already has goes on until somebody stops it. "Stop them now" in the device window ends all of it: the turns, what an agent goes on with by itself after one, and a
  start that is being prepared, its setup script included. A start that a message of the person's waits for goes on.
- **Whose chats.** The person's own, unlocked, on a computer. One that belongs to a team is refused, though the person can write in it. No chat on a computer can be
  shared, made public, made a group or opened to a guest (`refuseHostThread`).
- **Seen.** The chat, the phone and the device window name the key beside the prompt, and the computer shows a notice when a key starts an agent.

## Threat model

| Who | What they could try | What stops it |
| --- | --- | --- |
| Somebody with a stolen key | Run commands on the computer | Off until the person turns it on there; every request waits in the device window; no agent in a mode that does not ask |
| The same | Allow the agent's requests | No route answers one, and the core refuses every allow from another device in a marked session |
| The same | Read the person's accounts through the agent | Every call to a server of theirs asks in the window |
| The page, or an app in between | Drop the origin | It is signed, and the version says one must be there |
| An agent on the computer that found a key | Start agents without end | Three turns at once per computer, the start and send limits of the account, the key's own |
| An admin acting as the person | Make a key that does it for them | A key cannot be created while impersonating |
| Text in a repository | Have the agent change its own mode | The turn is stopped when the agent leaves the asking mode; the next prompt of a key is judged again |
| A compromised backend | Say of a chat of the person's that a key started it, to have its mode changed | Only a chat a key's start opened here is ever put in another mode, from the computer's own record |
| The same | Forget that a key wrote to a chat, and load it again unmarked | The computer's own record marks it |
| The same | Leave the origin out and send a key's text in version 1, as the person's | **Nothing here.** The backend signs what the person sends from the web and the phone, so it can sign that. It meets what any prompt from the web meets: the agent's own questions, which another device may then allow |
