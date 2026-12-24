# DESKTOP BROWSER PANEL KNOWLEDGE BASE

A web browser docked in the main window. Off until the person switches it on in the local `device` window
(`<userData>/browser.json`); off, it is not in the menu and links open in the system browser. Reasoning and what was tried:
`docs/agents/desktop-browser.md`.

## INVARIANTS

- **A page in a tab is hostile.** No preload, no Node, `sandbox`, its profile's own session (`session.ts`): no permission, device or
  download, no client certificate, no dialog of the system's (it would pass as ours). What it says (title, address, error) is shown as text.
- **The site has no channel to the panel**, and a page in a tab has none to anything. Only the controls page (`window/`, own preload,
  own in-memory session that loads its own files alone) reaches `BROWSER_CHANNEL`; every handler checks `isOwnFrame`.
- **One rule file decides what may load**: `address.ts`, on parsed URLs. A page from the internet reaches nothing on this computer or
  its network, as a request, a frame or a worker, judged for the tab's page AND the origin that asks (a frame from the internet inside a
  local page is not the local page). The one gap is WebRTC, which the request hook does not see: a page can tell whether a local TCP
  port is open, and read nothing from it (`docs/agents/desktop-browser.md`); a page with no address of its own (a blank popup) counts as the internet. Only a
  person's own tab may be SENT to a local page (a sign-in ends at `http://localhost`), never an agent's.
- **Profiles** (`profile.ts`): `person`, and `agent-<id>` for each agent, each its own `persist:` partition. Never the default
  session, which holds the Neore sign-in. A popup stays in its opener's profile.
- A tab opened from another outlives it (`outlivesOpener`), or putting an idle opener away would close the tab being read.
- **The address shown is the page that is shown** (`getURL`), never one still loading.
- The site gives the panel room through a viewport override (`enableDeviceEmulation`), because a `BrowserWindow`'s own contents always
  fill the window. The override ends with each document, so `did-navigate` applies it again. Never call it on a site whose
  process is gone (`isCrashed`): that crashes the app.
