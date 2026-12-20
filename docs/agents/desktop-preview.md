# Desktop port preview

Opens a dev server the agent started in an isolated window on the same computer. Code: `apps/desktop/src/acp/preview/`.
The rules are in `apps/desktop/src/acp/preview/AGENTS.md`; this is the reasoning and what was checked.

## What it is

- A button next to "Stop" on each listed server of a local session, in the `device` window only. It reuses the ports list
  (`acp/ports/`): macOS and Linux, a local agent (a server's agent has no `agentPid`), nothing outside the agent's tree.
- No page, backend call, ACP command or site channel can open one. The IPC argument is `{ sessionId, pid, startedAt, name, port }`
  and the handler never takes a URL (`device/validate.ts#readPreviewRequest`).
- Neore opens no listener and sends nothing to the backend. The window connects out to loopback.

## Checks, in order, before the window opens

1. **Identity.** `PortsService.list` is read again and must still hold the same `(pid, startedAt, name, port)` below the
   agent. A pid alone is not identity: a reused pid has another start time or name. If the agent's pid changed while the
   table was read, the session ended and the answer is dropped.
2. **Eligibility** (`eligibility.ts`, pure). Not the agent's own socket; port 1024 or above; not in `DENIED_PORTS`
   (databases, the SSH port, the runtime inspectors 9229-9235, the browser debugging port 9222, the Android debug bridge
   5037); the address is loopback or all interfaces. `*`, `0.0.0.0` and `::` map to `127.0.0.1`; `127.x` and `::1` are used
   as reported. Anything else is refused, which includes `127.0.0.53%lo` (an interface-scoped address) and every name.
3. **Shadowing.** The window dials the literal address, so any other socket that would take that connection could answer in
   place of the agent's server. Every listening socket on the machine is read once (`readPortListeners`) and the row is
   refused if one that accepts a connection to the dialled address is not held only by the agent's own tree. That is
   wider than "a more specific loopback socket", on purpose:
   - a `::` row is dialled at `127.0.0.1`, and a v6-only `::` socket cannot be told from a dual-stack one, so another
     process on `0.0.0.0` or `127.0.0.1` refuses it;
   - a second socket on the same address (reuse-port) refuses it;
   - a socket whose owner `ss` cannot show (another user's) counts as not ours.
   - the process's own socket must be seen: a read with nothing on that port (the listener closed between the two reads) refuses
     too, since "nothing shadows it" is not evidence that the server is still there;
   - `lsof` sockets are told apart by their own identifier (`-F` fields `D`, `F`, `i`), so two reuse-port sockets held by two
     processes of the tree are two entries and the second one shadows the first. A socket with no identifier is never merged.
   `ss` lists every user's addresses. `lsof` without root does not, and that is the only tool on macOS, so on macOS a
   wildcard row is refused. A row bound to loopback is not shadowed by a wildcard socket there, so it still opens.
4. **Probe** (`probe.ts`). One `GET /` over a raw socket to the literal address, `Host` the literal, 2 s, cut after the first
   bytes, and the answer must begin with `HTTP/1.`. A raw socket cannot follow a redirect.
5. **Identity and shadowing again**, because the probe took time, then the window opens.

While it is open the same checks run every 5 s (`GUARD_MS`) and any failure closes it with a fixed reason shown on the row.
A failed read closes it too: a preview never stays on trust. The window also closes with its session and on quit.

## The window

`sandbox`, `contextIsolation`, no `nodeIntegration`, no `webviewTag`, **no preload**, and its own in-memory partition
(`neore-preview-<random>`, no `persist:`). Electron has no way to dispose a session, so "gone" means: the name is never
reused, and storage, cache and connections are cleared when the window closes.

- Every request goes through `allowsRequest`, every navigation, redirect and frame navigation through `allowsNavigation`.
  They compare the parsed URL's scheme, host and port, and refuse userinfo: `http://127.0.0.1:5173@evil.example/` begins with
  the origin's text and goes to `evil.example`. `data:` and a `blob:` of the same origin load as subresources only; neither
  can be a document.
- Permissions, devices, screen sharing and downloads are denied. `window.open` is denied. The title is set by the main
  process and `page-title-updated` is cancelled, so a page cannot pose as a Neore window.
- `webRequest` does not see WebRTC, so the IP handling policy is `disable_non_proxied_udp`.
- A page's `beforeunload` guard is cancelled (`will-prevent-unload`), because it would otherwise keep the window open and cancel
  quitting the app. A first load that is cancelled (`/` redirecting to another origin) closes the window instead of leaving it
  hidden; a cancelled navigation after the first page has loaded leaves the page as it is.

## Not verified here

- No Electron binary was run: the unit tests mock `electron` and assert the options and handlers. The first real run should
  check, by hand: a bundler dev server below an agent opens and live-reloads; `fetch("http://127.0.0.1:<other port>")` and
  an `https://` script are cancelled; the window closes within 6 s of the server stopping.
- Whether an unprivileged `lsof` on macOS lists another user's loopback socket was not checked (no Mac here); the code
  assumes it does not.
- Whether `webRequest` reports a `blob:` or `data:` subresource at all in Electron 45 was not checked; the filter allows
  them either way.
- There is no feature flag: the desktop has no flag mechanism, so this ships on.
