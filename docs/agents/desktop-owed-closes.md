# The end of a coding agent's session, owed to the backend

`apps/desktop/src/acp/owed-sessions.ts` keeps and sends it; `HostPoster` (`acp/ingest.ts`) says when, and writes the file.

## Why it is kept

A quit or a crash sends no close. The backend's row then stays `idle` for an agent that is gone, a message waits for nobody, and the chat cannot
go on. So each session is written down as its `session_open` leaves, not when the answer comes: an answer can be lost after the backend made the
session. The close of a session the backend never had is answered "over" as well, so writing one down too many costs one post.

The record holds ids and one word: never a prompt, a path, a title or a word of the agent.

A start called off before its agent (a Stop or an unpair while its worktree was being made, or while it waited for its setup script or for the worktree, `HostPoster.startCalledOff`) never sent a
`session_open`: its record is written then, and closed at once as `app_stopped`. The backend takes it for a start that failed, without
marking the worktree failed, so the worktree can still be cleaned up.

## Which word the close carries

| How it ended         | Set by                                                      | Close             | The chat     |
| -------------------- | ----------------------------------------------------------- | ----------------- | ------------ |
| `closed`             | `AgentSession.close` alone: the person, or the app on purpose | plain, no reason  | stays ended  |
| `agent_ended`        | the agent exited or gave its session up by itself, or the person stopped it on the Diagnostics page (`AgentSession.rest`) | `app_stopped`     | goes on      |
| `stop_unanswered`    | the agent did not answer a Stop                             | `stop_unanswered` | goes on      |
| `app_stopped`        | nobody: what a record says while its agent runs             | `app_stopped`     | goes on      |

- A record always has one of these. Nothing is read from a missing value, because the plain close cannot be taken back.
- An agent that exits by itself is not a person's wish: a system that shuts down stops the agents before the app, and the two look the same. The
  backend has no word for it, so its note to the agent says that its session was stopped, or that the app was closed or restarted.
- An exit seen after `HostPoster.stop` is not written down: a quit kills the agents first, and the record says `app_stopped` already.

## When it is sent, and when it is settled

- After the session's last turn, its held report and the report of a failed start: the backend takes nothing more for a session it has closed.
- One sender with one retry policy, for a session that ended now and for one an earlier run left. No answer: the usual backoff, up to 30 s. A refusal
  (an organization's rule, a wrong clock) can pass, so it settles nothing: 1 minute, then twice as long each time, up to 10 minutes.
- Settled by the answer that the session is over, or by a pairing to another device, which cannot close it.
- Nothing waits for it, the start of the app neither: the worktree cleanup asks about chats, not sessions.

## A session an earlier run left

- It is _lost_: a message for it is refused at once (`EarlySends`), also after its close was answered.
- A start that is replayed from the command log opens the same session again, and takes a while. From the moment it is accepted the session is alive:
  not closed, and a message replayed after it is held until the agent has opened. `runRequestedStart` says so before its first wait. If the start
  fails, the session is lost again and closed.
- A session that is opened again has a new record. A close still on its way for the old one neither closes nor settles it.

## Known limits

- The file of an app from before this names a session only by a turn that was running, and not how the session ended. One the person had closed just
  before the update, with its last turn still undelivered, is closed as `app_stopped` once: a new message goes on in that chat.
- A crash between the open of a session and the write of the file leaves the chat waiting, as before.
- The file of a server that was removed from the app is never read again.
