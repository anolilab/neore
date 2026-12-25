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
- Do not add a way to begin a preview outside the local window's top frame.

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

## STRAIGHT TO THE OTHER COMPUTER (`direct/`)

- **While a share lasts, and only then**, the sharing computer listens on its private addresses, one by one, never on all interfaces and never on one the
  internet can reach (`placesToListen`). The switch in the device window (`setting.ts`) turns both directions off, at once.
- **What ends the share closes what its guests had open at the server** (`closeDirect`). A new way for a share to end goes through `end`.
- **Who connects is nobody** until the handshake (`noise.ts`, `Noise_NNpsk0_25519_AESGCM_SHA256`) shows that it holds the share's key, which the backend gives
  to the owner's desktop app alone, and that it is no recording (a first record of its own). Until then: no word, 5 seconds, eight at once, and a ninth takes the
  place of the one that waited longest, so nobody can keep the owner out. Do not write a second handshake, and never log or keep the key.
- After it, a connection is a `Link` like the relay's: the same `Tunnel`, the same limits, the same question (`stillServes`) before each request.
- **The site asks for a window and names nothing that is believed**: `readSharedPage` takes a share on this build's own domain and private addresses of other
  computers only. The network is not touched before the relay has taken the ticket, and a direct try that fails always takes `CONNECT_MS`: the site could
  tell from the time what is on the network.
- **The window's page lives on a door of its own** (`door.ts`), a loopback server that answers only a request with the header its session adds. Never drop that
  check: every page and program on the computer can reach the port. What the other side would not take (`isTarget`, `isMethod`, `sendableHeaders`) is refused here:
  it takes such a frame for a broken connection.
- The page is still a stranger's code: the same window as a local preview (own partition, no preload, one origin).
