# The background-processes panel (desktop)

A person can see and stop the background processes Neore's own agent started (its `s4b` arm: the `process` tool). The agent's side
(`neore/processes`, `neore/stopProcess`, the rows, the scrubbing, the note to the model) is in [device-core.md](device-core.md), "The
`process` tool".

## Where it lives, and why

In the **device window** (`apps/desktop/src/device/window/`), under the open session's "Servers listening" list, because the thread view
is the deployed web app and the desktop owns only this window. It is never in the page: no channel for it is offered to the site.

- **Main process** (`acp/session.ts#backgroundProcesses` / `stopBackgroundProcess`, `acp/manager.ts`, `device/index.ts`): the window
  names a session id and, for a stop, a handle (`p<digits>`, `readProcessHandle`, the one value it sends back that the agent gave it);
  the main process asks the agent itself. Both channels (`LOCAL_CHANNEL.acpProcesses`, `acpProcessStop`) go through `local(...)`, so
  only the device window's own file can call them.
- **Offered only when** the core's `firstParty` flag of the session's plan is set, the agent said `_meta["neore/processes"] === true` in
  its handshake, the folder is on this computer and the session is not over (`AgentSession.processControl`). Nothing in the product turns
  the arm on (only the eval does), so the panel stays hidden outside it. `SessionSummary.processControl` carries it to the window, and it
  is present only when true, so a session without the arm reads exactly as before.
- **What the agent sends is untrusted** (`acp/processes.ts`): at most 16 rows, each id once, a closed set of states, bounded numbers,
  the command cut to 200 characters and scrubbed with the session's own scrubber again, a failure's text scrubbed and cut. The window
  draws it with `textContent` only.
- **The panel** (`window/processes-panel.ts`, pure and tested; `acp-page.ts` only draws): state is said in words, never by colour alone;
  each running row has a "Stop" button whose accessible name says which process; the list is a labelled live region; focus that falls to
  the page after a redraw goes to the list. A read that finishes after the open session changed, or after a newer read, is dropped, a
  Stop drawn for another session sends nothing, and a repeat click on a row that is stopping is ignored. It reads when the session list
  changes (at most every 1.5 s) and every 5 s.
- **A server's agent** is not covered: its frames go through the host, which does not carry these requests (`folderIsRemote` keeps the
  panel away).
