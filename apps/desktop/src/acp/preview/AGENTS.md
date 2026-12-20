# DESKTOP PORT PREVIEW KNOWLEDGE BASE

Opens a dev server the agent started in an isolated window on the same computer. Local `device` window only;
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
- Neore opens no listener here and sends nothing to the backend. Do not add a preview path outside the local window's top frame.
