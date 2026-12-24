# Desktop browser panel

Code: `apps/desktop/src/browser/`. The rules are in its `AGENTS.md`; this is the reasoning and what was checked.

## Why it is built this way

- **Docked, without the site's help.** A `BrowserWindow`'s own contents always fill the window: wrapping them in a `View` and
  resizing that changes nothing (tried on Electron 45.8.2). A viewport override (`enableDeviceEmulation` with `viewSize`) does make the
  site lay itself out in less room, keeps `hover`, the pixel ratio and touch as they were, and clicks land where they should. It is
  dropped by every new document, a reload included, so the panel applies it on `did-navigate`.
- **No search engine.** Text that is not a web address is refused and sent nowhere.
- **Popups are real windows to the page** (`createWindow` with the contents Electron hands over), because sign-in windows report back
  through `window.opener`. They become tabs: at most 20, and only the tab on screen may open one.
- **Local addresses.** Loopback, private, link-local and tailnet (`100.64/10`) ranges, `localhost` and `.local`. The URL parser has
  already written `2130706433`, `0x7f.1` and `::ffff:…` in one form by the time they are judged. A public NAME that resolves to a
  local address is not caught: nothing here resolves names.
- **Who asks.** A request is allowed only if both the tab's page and the origin that made it may make it. Judged by the page alone, a frame
  from the internet inside a local dev page could read every other local port (shown in a real Electron, and in the e2e test).
- **No shared and no service workers.** Electron never calls `onBeforeRequest` for a WebSocket either kind opens, so a page could read a
  local WebSocket server through one (shown in a real Electron). Shared workers are switched off (`disableBlinkFeatures`) and a service
  worker's script request is cancelled. Sites lose offline use here.
- **WebRTC and WebTransport can still knock.** WebTransport sends its first packets to a local UDP port. For WebRTC, `disable_non_proxied_udp` stops UDP, but a page can still make the browser open a TCP connection to a local
  port as a "TURN server", which tells it whether the port is open; it reads nothing. Every Chromium browser allows this. Tried and
  dropped: deleting `RTCPeerConnection` from a preload (a blank frame still has it), Chromium's local-network-access features (no effect in
  Electron 45), and a proxy rule for loopback (works, but replaces the person's own proxy settings and breaks intranet names).
- **PDFs** need Chromium's viewer let through: its extension address as a frame and as a request, and `chrome://resources/`. It is judged as
  the page it is drawn in.
- **Page dialogs through Electron's internal event.** The system draws `alert` as a sheet of the main window with only the page's words, which
  would pass as Neore's. `disableDialogs` answers "no" at once, so a page's own confirmation could never be accepted. Electron's code listens
  to `-run-dialog` on each `webContents`; replacing that listener gives the text, the kind and the frame's real origin, and the page waits
  for the answer (tried on Electron 45.8.2, frames included). It is not public API: after an Electron upgrade run the e2e test. If the event
  goes away, `disableDialogs` still refuses every dialog. `prompt()` does not exist in Electron. The debugging protocol was tried first: it
  reports dialogs too, but Electron has answered them by then.
- **Logins** come through the `login` event, which says whether the main page asks. A picture from another server that asks is refused: a
  page could otherwise borrow the site's name for its own password box. Chromium keeps every accepted login until the app quits, so one
  the person did not want remembered is cleared (`clearAuthCache`, which takes the profile's others along; kept ones are supplied again).
- **Camera.** macOS ends an app that asks for the camera without `NSCameraUsageDescription`, and refuses one without the entitlement: both are in
  the packaging files. The system's own question comes after the panel's.
- **Logins from other browsers.** Chromium's store (`Cookies`, SQLite) holds values encrypted with AES-128-CBC under a key derived from a
  password in the macOS keychain or the Linux secret service; reading it makes the system ask the person. From store version 24 each value
  starts with the SHA-256 of its host, which is checked. On Windows Chromium locks cookies to its own program, so only Firefox, which
  stores them as plain text, can be read there. Partitioned and container cookies are left out. "Exactly as you use it there" matters: a
  cookie of `www.example.com` alone is not sent to `example.com`, and matching subdomains would need the public suffix list to stop
  someone typing `co.uk`.
- **Idle tabs** (30 minutes off screen) lose their page and keep their address.

## Checked in a real Electron

`pnpm --filter @neore/desktop exec playwright test e2e/browser.spec.ts` (not part of CI, like the other desktop e2e tests): the menu
entry only when switched on; the site narrower with the panel and after a reload, and full again after it closes; the site's cookie
absent from a page on the same host; no bridge and no app name in a page; a popup that reaches its opener; `file:` refused from the
address field and from a page; a foreign frame in a local page reaching no other port; a tab that outlives its opener; tab buttons that
still work under a page that keeps changing its title.
