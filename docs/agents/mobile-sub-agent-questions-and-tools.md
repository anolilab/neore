# Phone: sub-agent questions and a project's servers

Reference for `apps/mobile/AGENTS.md`. Both features are phone-only; the backend already supports them.

## A sub-agent's question (`src/chat/sub-agent-questions/`)

- The server lists a waiting child's open requests through `listSubAgentApprovals(parentThreadId)` (the parent's owner only).
  A request with `question` set is the child's own `askUser`; it is answered by `answerAskUser` on the CHILD's thread id
  (`request.childThreadId`), never the parent's, with no `fileIds`. Tool approvals in that list are not answered from the phone.
- One component, `SubAgentQuestions`, is mounted in the chat screen and reads two live lists: the open chat's own (its
  sub-agents' questions) and, when `getThreadRelationship` says the chat is a sub-agent's (`branchType: "subagent"`), its parent's
  list filtered to this child. So the question shows in the parent chat and in the child chat alike.
- A single question sends `answer`; a card of several sends `answers`, one entry per question in the model's order (a note only
  when typed); a dismissal sends `answer: null`, never both fields. Text is capped at `ASK_USER_ANSWER_MAX`.
- The answer resumes the run and closes the run's other open requests unanswered: the card says so from `othersOpen`, and says
  more wait in the child's chat when the list was cut. `alreadyResolved` is a success. A failed send puts the form back with the
  phone's own words (a rate limit told apart), never the server's message.
- Write control `approve`; the call is `onlineOnly`. Nothing is read from or saved to the offline copy: a failed read (a locked
  parent needs its proof, which the phone does not hold) shows no card rather than a guess.

## Servers and apps of a project (`src/projects/tool-choice/`, route `/projects/tools/<projectId>`)

- The rules are the server's (`backend/lunora/projects/tool-choice-rules.ts`, `bots/tool-selectors.ts`): `null` = every server, a
  list = only those, `[]` = none. A key is `mcp=<address>` or `connector=<slug>`; a computer is not offered. Two saved servers at one
  address share a key that names neither: shown disabled with the reason, never hidden and never on.
- The screen reads the choice, the saved servers (`getAIUserPreferences`) and the connected apps (`listConnectorCatalog`) from the
  server on open and again after each reconnect (`refreshTick`; a failed re-read leaves what is shown). Any failed first read is an error with a retry, never "every server". Not connected apps are not offered.
- Every change is one `setProjectToolChoice` call (`onlineOnly`, write control `manage`). A change waits for the one before it, so
  it is built on the list being saved; keys the catalog no longer offers stay in the list.
- The project's skills (`/projects/skills/<projectId>`) are the same view and hook with another `ChoiceSource` (`skill-choice.ts`): ids
  from `getSkills` (an action, so it has a deadline of its own), `setProjectSkillChoice`, and only the words that name skills.
- Keys hold server addresses: never log them, never put them in the offline cache, crash reports or analytics.
