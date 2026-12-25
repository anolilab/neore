# DESKTOP PORT PREVIEW KNOWLEDGE BASE

Opens a dev server the agent started in an isolated window on the same computer, and shows it on the person's other devices. Local `device` window only;
reasoning, check order and what was not verified: `docs/agents/desktop-preview.md`.

## INVARIANTS

- **A request names a process and a port, never a URL or an address.** The IPC argument is `{ sessionId, pid, startedAt, name, port }`
  (`device/validate.ts#readPreviewRequest`). The main process re-reads the live row (same pid, start time, name and port below the
  agent, by the ports list's own `sameProcess`), refuses a wildcard row while another process could answer on that port, makes one
  plain `GET /`, and builds `http://<literal>:<port>/` itself. No name is ever resolved.
- **Checked again, not trusted.** The identity and shadow checks run before the probe, again after it, and every 5 s while the window is open
  (`GUARD_MS`); a failed read closes the preview too. Whatever ends a preview is said on the row, except a close the person asked for.
- **The window shares nothing with Neore**: no preload, no Node, `sandbox`, its own in-memory partition (`neore-preview-<random>`, never reused,
  cleared on close), every permission, device and download denied, the title set by the main process only.
- **One rule decides what may load**: `request-filter.ts` compares the parsed scheme, host and port (never text; userinfo is refused) for every
  request (`webRequest`) and every navigation, redirect and frame navigation. `data:` and a same-origin `blob:` are subresources only.
- The page's unload guard must never keep the window, or the app, from closing (`will-prevent-unload`), and a cancelled first load closes the
  window instead of leaving it hidden.
- Neore opens no listener here. Do not add a preview path outside the local window's top frame.

## SHARING IT WITH THE PERSON'S OTHER DEVICES (`share.ts`, `tunnel.ts`)

- Offered only in a build with `NEORE_PREVIEW_DOMAIN`. The computer connects to that domain and no other: from the backend's answer only the share's random
  name, the ticket and the end are taken, never a host.
- **Only the person at this computer begins one**, in a question the system draws (`askNative`). The IPC argument is a session id. No page, agent or backend
  message can.
- **A share hangs on its preview**: whatever ends the preview ends the share first (`onEnded`). Every request and WebSocket asks `stillServes`, and goes to the
  literal address the window shows. A frame carries a path and never a host, and a page of another site (`Origin`) is refused.
- What the computer sends on is what the relay asked for, cut down (`localHeaders`): `Host` and `Origin` are the local server's, and nothing of Neore's is added.
- It ends within an hour by this computer's own clock, with a "no" to a beat (every 15 s), after four beats without an answer, and with the relay's word.
  Each attempt has a new id: the backend takes an id once.
- **Main must not stall or fill up**, whoever floods: one WebSocket message per turn of the loop (`allowSynchronousEvents: false`, here and to the relay), `resume`
  only when none waits, and the end of a tunnel whose relay does not read (`MAX_UNREAD`).
