# Turns a coding agent begins itself

The reasoning behind the rules in `apps/desktop/AGENTS.md` ("Between two prompts") and `backend/lunora/acp/AGENTS.md`.

An agent can act when nobody prompted it: a command it left running ended, a timer of its own ran out, a sub-agent reported back. ACP has a turn only
for a prompt. Until this was written the output went nowhere but the computer's own window, and a permission request was answered `cancelled` without
anyone seeing it.

## On the computer (`acp/own-turn.ts`, `acp/session.ts`)

- **What begins one** (`isAct`): words, a thought, a new tool call, or a request to the person (a permission, a form question, a command in a terminal, a
  call to one of their MCP servers). Not a blank, a plan, usage or options, nor a late report of a call an earlier turn made. A sub-agent's own updates do
  not begin one either; what it asks, and what the agent says once it is done, does.
- **What does not**: anything before the session's first prompt (a greeting, or the history a loaded session is still replaying), anything for the length of
  the cancel grace after a Stop (the agent is coming to rest; later work is shown again), and anything while a move holds the session.
- **Its end.** No answer ends it, so quiet does: 5 s after the agent spoke, 30 s after it thought or used a tool (its model is likely at work, which no
  update announces), 10 minutes while a call is open. It does not run out while the person is asked. Too short a time costs a second divider, never words.
- **An agent that never comes to rest** (a watcher that prints a line now and then) must not fill the chat: from the 21st own turn in a row on, 2 minutes of quiet
  end one, so its work gathers in fewer. One that lasts an hour, or is too long to keep whole, goes on in another, because the backend would stop the agent at its
  own bound; its open calls go with it. The window keeps the last 50. The cost: a message queued on the web behind such an agent can wait up to that hour, unless the
  person stops it or sends the message now.
- **A prompt takes over at once.** The agent gets it as it does between turns, so nobody waits for a quiet time. What the agent was still asking is told as
  cancelled in its own turn and asked again in the prompt's (`Turn.isHandedOver`, the loops in `decide` and `onElicitation`): the agent hears one answer, the person's.
  A call still open goes on in the prompt's turn too (`adoptOpenCalls`), since its own takes no more reports, and a Stop there ends its command. From the web, a message waits in the composer's queue until the turn ends, as behind any turn.
- **While one turn is ending and the next has not begun** (its changed files are still read, a queued prompt is judged again) acts and requests are held
  and go to whichever turn follows.
- **A Stop** sends `session/cancel` and ends the turn here. There is no prompt whose answer would show that the agent stopped, so the grace timer, which ends the
  session, does not run.
- **No file checkpoint** is recorded: the agent is already at work, so the folder's state is not the one "before". Its changes read as `edited` in a restore, as before.

## On the backend (`acp/lib/own-turn.ts`)

- The first post says `ownTurn`, a field of the post and not of the event (the event is stored in a column). In place of a prompt it writes a divider, an empty
  `system` row marked `neoreOwnTurn` (`agent/own-turn-shape.ts`): no model reads it, and the web, the phone, the exports and the desktop window say that
  the agent continued on its own. Everything after that is an ordinary host turn: the live view, Stop, the phone's alert, the reaper.
- It waits (`409`, asked again) behind a live turn, and while the chat is moved. If a message from the web gets there first, the divider and the work before it land
  below that message's answer: later than they happened, but not lost.
- An archived chat stays archived (`keepArchived`): nobody asked for the turn. A request that waits for the person brings it back (`raiseHostPermissionAlert`).
- It inherits `hostImpersonated` from the turn before, so work an admin began does not reach the person's accounts by going on alone.
- It settles no pull request guide and no worker run: neither was sent by it. It does not end the wait for a handoff (`pendingHandoffOf` looks for a prompt).
- Deploy the backend before a desktop that posts these: an older one ignores the field and would save an empty message.
