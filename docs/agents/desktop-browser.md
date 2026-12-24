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
- **Idle tabs** (30 minutes off screen) lose their page and keep their address.

## Checked in a real Electron

`pnpm --filter @neore/desktop exec playwright test e2e/browser.spec.ts` (not part of CI, like the other desktop e2e tests): the menu
entry only when switched on; the site narrower with the panel and after a reload, and full again after it closes; the site's cookie
absent from a page on the same host; no bridge and no app name in a page; a popup that reaches its opener; `file:` refused from the
address field and from a page.
