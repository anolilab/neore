# A person's MCP servers in coding agents (the proxy)

A coding agent on a paired computer can use the MCP servers and connected apps its owner is signed in to on the site. The sign-in never leaves the
backend: the agent asks, the backend calls, the agent gets the result.

```text
agent <- stdio -> neore-host mcp-bridge <- 127.0.0.1 -> desktop app <- signed post -> backend <-> the MCP server
```

Neore's own agent is the same binary as the bridge, so it speaks to the desktop app itself (`device-core/src/agent/connected.rs`).

| Part                                | Where                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| The person's switch per server      | `acp/connected-servers.ts`, `userSettings.codingAgentServers`; web: `coding-agent-switch.tsx`                |
| Who may ask, once per request       | `acp/connected-servers.ts#admitHostMcpRequest`, `acp/lib/open-session.ts`                                    |
| The servers, the tools and the call | `acp/mcp-proxy.ts`, `POST /hosts/mcp`; the client is `chat/lib/mcp-client.ts`, shared with the MCP App proxy |
| The local server                    | `apps/desktop/src/acp/connected-servers.ts`; `AgentSession.askServerCall` asks the person                    |
| The bridge                          | `device-core/src/mcp_bridge.rs`, `NEORE_MCP_BRIDGE_HEADERS_FILE`                                             |

## Rules

- **Off until the person allows a server.** The allow is stored by the server's key (its address, or the connector's slug), so an edited address or
  another server under the same name is not allowed by itself. Two saved servers at one address, or with one name, are both left out.
- **It only narrows.** On top of the allow: the chat's project choice, the servers turned off for the chat, a teammate's level on a connection, a bot's
  tools, the person's tool permissions, the organization's cap and the tools the server declares for its app only. A read that fails leaves out, never lets in.
- **A tool that is not read-only asks, every time.** An "Always allow" given in a chat, `full` mode and time-boxed allows do not lift that: they were said to
  a chat the person writes in, and an agent on a computer reads files anyone may have written. The person's Ask and Off hold for every tool.
- **The question is the agent's kind of question** (`session.ts#decide`): in the device window, and on the web and the phone, allow once or reject. The whole
  input goes where a command goes (`askServerCall`), because that is the field every place shows in full: a cut one cannot be allowed from another device,
  and the phone's alert, which shows no command, cannot allow it at all. An input's own `command` or `url` never stands in for the rest. A tainted session's
  is answered in the window only. In the window an input over 16 KiB is cut, says so,
  and can still be allowed there, as any request can. A call that holds one of the agent's own secrets is refused: the question would show it masked.
- **A session that holds what an API key sent asks about every call**, a tool that only reads included, until a `/clear` (`acpSessions.originPrompted`,
  `asksAlways`; `acp-key-chats.md`).
- **Only while a turn runs**, the person's or one the agent began itself (`desktop-own-turns.md`), which the agent's report of the call opens. With none no
  call is made, asked about or not. Work an admin began stays barred in the agent's own turn after it.
- **Not for an admin acting as the person.** They can allow no request of an agent (`answerHostPermission`), and a turn they began
  calls nothing here (`persistentStreams.hostImpersonated`, set by every sender of a host turn).
- **What was asked is what runs.** The `ask` answer carries the tool's fingerprint (`mcp-tool-fingerprint.ts`) and the approved call must bring it back.
  A tool whose schema, hints or address changed meanwhile is asked about again.
- **A signed call runs once**: its nonce is claimed before anything is sent, and a call that was sent goes again only when the server's HTTP answer was 401,
  never because an error's words read like it. The desktop never repeats a call whose answer was lost; it tells the agent
  that the call may have run.
- **No server's words in an error.** They can hold an address or a credential. A dead sign-in is answered with the app's own "Reconnect …" text.
- **The list is the account's.** Never add a server from a repository (`.mcp.json`, `.codex/config.toml`) or from the agent's own configuration to it.
- **Not for a server over SSH or a machine paired by code.** The local server is on this computer's loopback address, and nobody is asked there.
- A session the backend does not know yet (typed on the computer: its row is made once the agent has opened) may read the lists and call nothing. Those
  lists hold what the person allowed for coding agents, not yet narrowed by the chat; a call is.
- **An allow ends with its server**: removing the server or disconnecting the app takes it back (`lib/coding-agent-server-rows.ts`). While the catalogue
  cannot be read, a disconnect leaves it, and the next change of any switch drops it.

## Neore's own tools

`acp/own-tools.ts` is one more server in the same list (id `neore`, key `NEORE_TOOLS_KEY` in `codingAgentServers`, which neither a saved
server nor a connected app can produce), answered by the backend alone: no outside server, no token.

- **Off until the person turns it on** (web: Settings → Connections → Devices, `CodingAgentSwitch` with `neoreTools`). `setCodingAgentServer` always
  knows the key, so another server's switch never drops it.
- **What it reads**: the person's chats (`list_chats`, `read_chat`) and the pull requests LINKED to the agent's chat (`read_pull_request`,
  `read_failing_checks`, the cloud tools' code in `source-control/pr-agent-host.ts`).
- **What it changes**: a pull request linked to the agent's chat. `reply_to_review_comment`, `resolve_review_thread`, `rerun_failed_checks`
  and `edit_pull_request` are the cloud chat's tools: input and code are said once, in `chat/tools/pull-request.ts#pullRequestChanges`. They get
  `agentReadDependenciesFor`, so none of them can start a watch. There is no merge, and none is to be added. Every tool that changes something passes the gate below.
- **The watch** is `watch_pull_request` (annotations `readOnlyHint: false`, `destructiveHint: false`, `openWorldHint: false`): it starts a watch on a pull
  request linked to the agent's chat, through `agentDependenciesFor` (the only own tool that may reach `setWatch`) and the cloud tool's `watchPullRequestForAgent`. It answers **Ask every time** unless the person set it to
  Off: a stored Always, the chat's mode and `full` never skip the ask (`asks: "always"`), and the desktop asks "Allow once" for each call. There is
  no tool to stop a watch: text from a pull request must not be able to silence the person's own, who stops it in the web. **In a chat on a
  computer the watch only tells the PERSON** (an inbox notice and a push, `claimWatchWake`): it does not wake the agent, start a turn or
  charge a round, and its description says so. Any further tool that would change something waits for the owner's decisions in the private
  plan for agents on a computer: do not add one here without them.
- **What it starts** is below, "What an agent can start". Each is a cloud chat's tool, with its setting, its code and its caps.
- **Which chats** (`acp/own-tools-reads.ts`): for the VERIFIED device's owner only, from the session's chat, which must be the owner's
  alone and not a sub-agent's or worker's (its report reaches a lead chat that may be shared later). It reads on POSITIVE evidence only, as `searchPastChats` does:
  another person's words reach the owner's rows in too many ways (a chat shared once, guest notes, steers, copies, trigger quotes, an
  admin's text, forwarded quotes) and a reply can repeat any of them. A chat is readable when it is the owner's and nobody else's text
  can be in it now (`isDeviceEligibleThread`), one a person types into (`isTypedChatKind`: no helper-agent, task, trigger, eval, pull
  request, messenger or untagged chat such as a copy, import, branch or side chat), its first row is a prompt the owner typed, not locked, trashed, temporary or being deleted, in the agent's space (personal: unset or `""`), and in the computer's
  project scope; anything else reads as missing. `read_chat` returns only `quotableTypedText` of the owner's own successful user rows,
  never a reply (the lead model's replies only of a chat that holds the owner's words alone, `agent/others-words.ts`), and names a chat by the start of that first prompt, never by its stored title (a grantee may have renamed it, a
  model may have written it from someone else's words); whether replies may be added is an owner decision in the private plan. Titles and prompts are masked with the person's
  sensitive terms before they are cut: the reads cut `MAX_SENSITIVE_TERM_LENGTH` later and say so, and the action masks, then drops that
  margin (`finishCut`). The PR reads get `agentReadDependenciesFor`, which has no `setWatch`.
- **A chat that runs on a computer**, this one or another of the owner's, gives only prompts with `messages.typedHere`, and never a reply: it can
  repeat whatever its run read there. The mark is positive evidence, set only when the client says `typed` and nothing contradicts it: the desktop for a
  prompt typed in the agent's window (`turn_start` post field `typed`; not a hook's, not words the agent handed back from a steer, not a draft such words were
  put back into), the web and the phone on `/hosts/send` for a message box the app put nothing into, and on a several-agents send (`fan-out.ts`). When a box may claim it is one rule,
  `lib/not-typed-text.ts#typedBox`, used by the web's two boxes and the phone's (the desktop window has a copy, checked with the same cases); a new
  write into a box counts as the app's unless it is the person's own edit, and a menu of the editor puts the app's words in through `onInsert`. The backend
  drops it for a device that is not the desktop app itself (`isDesktopApp`), a not-typed mark, an admin acting as the owner, an extension's grant, the app's own text and an edit of a prompt without it. No mark (an older
  app, a row from before it, a job's send, an import, a fork's copy) means not typed. `lib/not-typed-text.ts` alone cannot say this: there no mark means typed.
  A prompt a computer saves without the claim also gets that mark (`computer`), so every other reader of typed words, a recall and a re-run treat it as not typed. Two readers let `computer` alone pass, in a chat on a computer only
  (`attached-text.ts#promptCannotNameChat`): the title a local model gives the chat, and the issues its prompts link. Both are the owner's own view of it.
- **Every tool is a `call`**, so the nonce and the refusal of a turn an admin began apply; a session the backend does not know yet calls
  nothing. The person's Ask and Off for the matching cloud tool (`builtin:readPullRequest`, `builtin:readFailingChecks`, and the
  sidebar's `builtin:listChats` for both chat tools) and the organization's cap hold; `full` lifts nothing.

### The gate of a tool that changes something

`acp/lib/own-tool-gate.ts`, for every such tool, whatever it changes. It only ever lowers the mode the person's setting gives the matching cloud tool
(`resolveToolPermission`, under the organization's cap):

1. **Off** removes the tool, an approval brought along included.
2. The input is judged first, by the cloud tool's own schema. One of a pull request has to name `repository` and `number`, so a question always shows which.
3. **Ask** is the default. The fingerprint is a hash of the tool as described and of every argument, so an approval runs the one call the person was shown. Input
   the computer's window would cut (16 KiB) is refused: nobody can approve what they did not see.
4. **Auto** runs unasked only where the person set it for that tool, and only in a turn their own words began. An admin acting as them, or an extension's sign-in,
   cannot set it (`allowsSuchToolAnew`). `full` mode, a time-boxed allow and "Always allow" count
   for nothing: the first two were said to a chat, and the third is refused for these tools there too. Text that hides something from a reader asks.
5. `asks: "always"` asks whatever the setting. A tool that needs a person every time in a cloud chat takes that. Where the cloud tool asks by its input, `asks` is a function of it.

**Whose words began the turn** is known in full by neither side, so both have to say so, of the same turn. Without either, the call asks:

| Turn                                                                                           | The computer (`session.ts#ownWordsTurnId`)                  | The backend (`persistentStreams.hostOwnWords`, `lib/own-words.ts#isInOwnWords`)                                                                |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Typed in the agent's window, on the web or on the phone                                        | vouches                                                     | yes: the client said `typed` or `own`                                                                                                          |
| Holds text of others: a quote, a link's draft, guidance or notes others wrote, a hook's prompt | no, taken as written                                        | no                                                                                                                                             |
| Brings another chat's conversation along                                                       | no                                                          | no; from then on too where that chat left a taint (one on a computer always does, a cloud one where it read a page, a file or a tool's result) |
| In a session forked or loaded from a saved one that Neore did not resume itself (`restored`)   | vouches                                                     | no: nobody here knows what it read                                                                                                             |
| From an API key, a webhook, a schedule                                                         | no                                                          | no, and every call of that turn asks, and of the session until a `/clear` (`originPrompted`). A worker or a follow-up cannot be started at all |
| The person's own prompt, sent again by the job they asked to go on at a usage limit's reset    | vouches: the words are theirs                               | no: nobody is there                                                                                                                            |
| "Continue"                                                                                     | as the prompt before it                                     | yes: it cannot tell, so here the computer alone decides                                                                                        |
| The agent began it itself, between two prompts                                                 | no                                                          | no                                                                                                                                             |
| Words steered into it, and the turn they become when they come back untaken                    | no, from then on in the session: nobody said whose they are | not asked; a turn they become is not noted                                                                                                     |
| Goes on with an answer to the agent's form question                                            | as before the answer                                        | as before the answer: only the person answers, in their own sign-in (`questions.ts`) or in the window                                          |
| Began by an admin acting as the person                                                         | not told                                                    | the call is refused, asked about or not                                                                                                        |
| Over, not the chat's newest, or another one than the computer names                            | names the running one                                       | no                                                                                                                                             |

The computer also stops vouching once an agent got words of others and what it does because of them can still go on: until Claude Code's program was started again
for the person's next prompt (which ends its background work), and for the rest of the session with any other agent. A call that holds one of the agent's secrets is not
vouched for, so it is asked about and then refused. An older desktop names no turn: everything asks.

A program the agent was allowed to start, and that it detached from itself, can outlive that restart and call the local server with the session's secret. That is the
program of the same account of the threat model below, for which no boundary is claimed.

### What an agent can start

Nothing started has more trust or reach than the agent that asked, which reads files anyone may have written. The text a call puts into a new prompt is the
agent's, never the person's.

**A worker** (`start_worker`, the cloud's `delegateToSubAgent`) goes through `sub-agents/functions.ts#createRun`, so the cloud's caps (three at once, the hourly
limits, the daily limit) and the person's Off hold. On top of them:

- **In the cloud** it gets `PUBLIC_LOOKUP_TOOLS`, as its lead's tools: search and read the public web. None of the person's servers, connections, memories, files
  or chats, and no tool that starts an agent. What the person set to Ask or Off is not there either, since nobody is at the run. Nor is it told who the person is
  (`subAgentRuns.leadOnComputer`: no profile, no custom instructions, no location; language and time zone stay): it can open any address, so what its prompt holds
  could leave with one. Each run copies the mark from the worker's first, so a message the person sends it later is no different.
- **On this computer** it gets a session with the asking session's own agent and folder (`own-tools-workers.ts#workerPlace`): the agent names no computer, agent or
  folder. A chat that works in a git worktree keeps its worker out of the shared folder: it gets a worktree of its own, or does not start. It asks every time, on
  Auto too, as in a cloud chat. The session **opens in the mode in which its agent asks the person** (a start's signed `asks`, protocol 26, `acpSessions.asks`; the
  desktop's `OriginGuard.takeMode`), or not at all: an agent's own starting mode can decide by itself, which would be wider than the chat that asked. So it is not
  for an agent whose asking mode is not known (`asking-mode.ts`), nor for an older desktop app. The app goes on holding it to that: a prompt does not leave, and a
  turn is stopped, in a mode in which it does not ask, unless the person chose that mode in the device window. Every later session of the chat asks too, and a fork
  of it. A switch to a cloud model and back makes a new chat of the person's, which does not. Its prompt is signed as untrusted on every count (`LEAD_TASK_TAINT`), so the computer offers no
  "Always allow" there, and its turns are never noted as the person's own words.
- **A turn starts at most `SUB_AGENT_MAX_PER_RUN`** (`computerLeadProblem`, in the admission), ended ones included, and a worker's own chat starts none. So on
  Auto one message of the person leads to a bounded number of runs, one level deep.
- **The write decides again** (`computerLeadProblem`): only in the very turn the call was admitted in, while it runs, and for a start on Auto only if that is one of
  the person's own words. A call that names no turn starts nothing.
- **The result is posted in the chat for the person**, after the agent's turn, however long that goes on. A turn that timed out may be taken up again by its computer
  (`lib/revive.ts`), so the result waits half an hour for that too. The agent is not told it.

**A follow-up** (`schedule_follow_up`, the cloud's `scheduleFollowUp`) is made by the cloud's one write (`chat/follow-ups.ts`): the person's setting for
follow-ups, their own private chat, text stored as it was shown, no secret, at most ten. Two rules differ:

- A cloud chat's history says whether somebody else's words could have written the request. What an agent read on a computer is not in the chat, so the **turn** is
  judged: outside one that both the computer and the backend call the person's own words, it is refused and nobody is asked. The write reads the turn again
  (`runsOnOwnWords`).
- Its runs are told nothing of the person's, no profile and no memory (`fromComputer` on the task or trigger, which nothing takes back). A task's get
  `PUBLIC_LOOKUP_TOOLS` alone (`tasks.scope`, which the person can see and change; one that names no tools falls back to these, never to all); a reminder's have no
  tools, as always.

Neither is there in a session or a turn that an API key, a webhook or a schedule began.

### What an agent can ask for

`request_secret`, the cloud's `requestSecret`, asks for an API key of the person's or a header of one of their saved MCP servers. **The agent gets no value and no
stand-in for it.** A value in a tool's answer would be in the agent's own transcript on disk, in what the desktop posts, and with the agent's model provider.

- The person is asked at the computer like for any such tool, whatever they set. A yes opens a card in the chat (`acp/secret-requests.ts`), on which they type it.
- The open request is kept on the agent's session (`acpSessions.secretRequest`): labels and destinations, never a value. So it is that session's alone, one at a
  time, and no longer there once it ended, or after an hour. It does not end with the turn: the agent is told not to wait.
- What may be asked for, and the checks of a value, are the cloud's (`chat/lib/request-secret-claim.ts#askedFields`, `prepareSecretAnswers`). The value is saved at
  once where the card says, as from the composer (`chat/composer-secret.ts`), so no encrypted copy waits for an agent to use it.
- Only the owner answers, in their own sign-in; the argument is `v.sensitive` and the result says only saved, declined or closed.
- It is not there in a session or turn that an API key, a webhook or a schedule began, nor in a worker's chat. A cloud chat an API key writes to may ask; here the
  card would outlive that turn. In any other turn that is not the person's own words, a hook's or the agent's own, they are asked as always.
- The agent may name the header, so the proxy blanks such a value in every answer of the server, whatever the header is called (`isSecret`, `withoutCredentials`).
  Blanking tells a value an agent can guess: it has a tool repeat guesses and sees which one is gone, and a hundred answers hold every number of eight digits. So a
  header's secret is judged when it is given (`lib/header-secret.ts#isWeakHeaderSecret`), on **the very parts that are blanked** (`partsOfHeader`: whole, without its scheme or
  its quotes, a login's password, each named field), each at least eight characters, not only digits, not a few that repeat and no run. Not on the whole value: `Bearer 4711` is eleven characters
  long. Digits with a short word beside them (`pin:82641937`) count as digits. A user name and settings such as `version=` are no secret; a key given as the user name (`<key>:`, `<key>:x`) is. It knows no dictionary: `password` passes.
  The cloud chat's card and the composer hold a header to the same rule, since a coding agent uses what is saved there too. A new way to save such a secret calls `assertStrongHeaderSecret`.
- **A weak one saved before the rule stays saved, but no agent on a computer reaches that server** until it is replaced (`mcp-proxy.ts#holdsWeakSecret`): it gets the code
  `signed_out` with a hint, the one code whose words every desktop app passes on. Nothing connects, so there is nothing to guess from. Headers typed in Settings are no such
  secrets and are blanked as before, where their name or look says that they hold one.
- What is looked for (`lib/blank-secrets.ts`): any letter case; escapes of JSON, a URL and HTML, in any mix up to three deep; base64 and base64url, also within a longer text, and a file
  that is base64 as a whole stays readable; a number without the zeros before it. What is read for escapes
  is bounded for one answer (`MAX_DECODED`): past that it is refused as `too_large`, never passed on half read. **The work and the refusal go by the text alone**, never by where a
  secret or a piece of one stands: reading only near a match was faster, and let an agent find a short piece in about fifty calls, by the refusal or by the time it took. **Left:** a value cut in two or spread over items, hex, other encodings, base64 within base64 or with
  line breaks inside other text, UTF-16. A server that means to tell can always find one.

## Threat model

| Who                                                                                             | What they could try                                                           | What stops it                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The agent, steered by text in a repository                                                      | Read or send with the person's accounts                                       | Only allowed servers; a tool that is not read-only asks with its whole input shown; `off` and the cap hold whatever it says                                                                                                                                                                                                                                    |
| The agent                                                                                       | Get hold of a token                                                           | It has none: we send none, and the credentials of the connection are blanked in every result (headers that carry one, logins, cookies, and what reads like a key in the address; also escaped and in base64, see above). A server that cuts or encodes one in its own way can still tell it: it is one the person signed in to and allowed                     |
| The agent                                                                                       | Keep using the servers after the chat                                         | The local secret dies with the session; the backend asks again for the open, newest session of an unlocked chat at every call                                                                                                                                                                                                                                  |
| Another program of the same account                                                             | Use the local server                                                          | It needs the session's secret from a 0600 file. A program that can read the person's files can also drive the agent itself: no boundary is claimed there                                                                                                                                                                                                       |
| Another account on the computer                                                                 | Read the secret off a command line                                            | Agents may put a server's settings there, so only the file's path is in them                                                                                                                                                                                                                                                                                   |
| A web page                                                                                      | Reach `127.0.0.1`                                                             | A request with an `Origin`, another `Host` or no secret is a 404                                                                                                                                                                                                                                                                                               |
| Somebody with a stolen signed post                                                              | Run it again                                                                  | Freshness window and the nonce                                                                                                                                                                                                                                                                                                                                 |
| The MCP server                                                                                  | Attack the agent with its tool descriptions or results                        | Same exposure as in a chat, and the person chose the server. Descriptions are cut in Neore's own agent; other agents have their own rules                                                                                                                                                                                                                      |
| The MCP server                                                                                  | Change a tool after it was approved                                           | The fingerprint                                                                                                                                                                                                                                                                                                                                                |
| Somebody with a key of the person's                                                             | Have the agent read or send with the person's accounts                        | Every call of such a session asks in the computer's own window                                                                                                                                                                                                                                                                                                 |
| An admin acting as the person                                                                   | Allow a server or a call, or have an agent read                               | Refused: the switch, the answer to a question, and every call of a turn they began                                                                                                                                                                                                                                                                             |
| The agent, steered by text in a repository                                                      | Read the person's other chats with Neore's own tools and send them out        | Off until the person turns it on, with the risk stated beside the switch; only what they typed, and the replies of a cloud chat that holds their words alone, never a stored title, of their own unshared, unlocked chats of the same space and project scope                                                                                                  |
| A repository's hook, an imported transcript or a web page                                       | Have its text read by another agent as the person's own words                 | In a chat on a computer only prompts with positive evidence of typing are read (`messages.typedHere`), and no reply                                                                                                                                                                                                                                            |
| The agent                                                                                       | Read another account's chat or pull request through Neore's own tools         | Every read is for the verified device's owner, compared explicitly; a pull request must be linked to the agent's own chat by that owner                                                                                                                                                                                                                        |
| The agent, steered by text in a repository or a pull request                                    | Reply, resolve, re-run or edit as the person                                  | Asked about with the whole call shown, and approved for that call alone; only a pull request linked to this chat from the person's account; no merge. Unasked only where the person set that tool to Auto, and then only in a turn their own words began                                                                                                       |
| Somebody with a key, a webhook's sender, another chat's text, a prompt the person did not write | Have the agent change a pull request unasked, by the person's Auto            | Both the computer and the backend have to say that the person's own words began the turn; any doubt asks                                                                                                                                                                                                                                                       |
| The agent                                                                                       | Have one approval run another call                                            | The fingerprint holds every argument, and the nonce runs it once                                                                                                                                                                                                                                                                                               |
| An admin acting as the person                                                                   | Change a pull request through an agent                                        | Every call of a turn they began is refused, and they can answer no question                                                                                                                                                                                                                                                                                    |
| The agent, steered by text in a repository                                                      | Start watches the person did not want, or silence one they did                | `watch_pull_request` answers Ask on every call (a stored Always, the chat's mode and `full` never skip it; only Off removes it), is for the verified owner's own chat and a pull request linked to it by that owner, and has no stop: the person stops a watch in the web. The notice it leads to holds only the repository, the number and fixed reason words |
| The agent, steered by text in a repository                                                      | Use a worker or a follow-up to reach the person's accounts, memories or files | In the cloud it gets the public lookups alone and is told nothing of the person's; on this computer its own approvals, asked about as untrusted                                                                                                                                                                                                                |
| The agent, steered by text in a repository                                                      | Leave behind a prompt that runs later with nobody there                       | Asked about every time with the whole text shown; only in a turn of the person's own words; its runs reach nothing of theirs                                                                                                                                                                                                                                   |
| The agent, or a worker of it                                                                    | Start agents without end                                                      | A number a turn, three at once, the hourly and daily limits; a worker starts none                                                                                                                                                                                                                                                                              |
| Somebody with a key, a webhook's sender                                                         | Start a worker or leave a follow-up                                           | Neither tool is there in such a session or turn                                                                                                                                                                                                                                                                                                                |
| The agent                                                                                       | Get hold of a secret the person types                                         | It is never in an answer, a message, a log or a call to the computer; the agent hears only that the person was asked                                                                                                                                                                                                                                           |
| The agent, steered by text in a repository                                                      | Have the person save a key where somebody else can use it                     | Only their own provider keys and saved servers, named on the card with the server's address, which the save is bound to                                                                                                                                                                                                                                        |
| Another account on the computer                                                                 | Take the port of the local server when it is let go                           | It is kept for as long as the app runs                                                                                                                                                                                                                                                                                                                         |

**Left open on purpose.** With a tool on Auto, text the agent READS while it works on the person's own words can still steer what it writes, as in a cloud chat: the
turn is theirs, and what an agent reads on a computer is not known. That is what the person's Auto allows, and why Ask is the default.
The same holds for the text of a follow-up: it can be shaped by what the agent read in that turn, and the person's reading of it is the check.

A worker in the cloud sends its task to search providers, as a cloud chat's does. On Auto, text from the repository can leave that way unasked; an agent on a
computer can send it out itself as well.

A read-only tool runs unasked, and "read-only" is its server's own word, as in a chat. Its input can carry text from the
repository to that server, which is one the person signed in to and allowed. A person who wants to be asked sets the tool to Ask.
