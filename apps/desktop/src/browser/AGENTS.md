# DESKTOP BROWSER PANEL KNOWLEDGE BASE

A web browser docked in the main window. Off until the person switches it on in the local `device` window
(`<userData>/browser.json`); off, it is not in the menu and links open in the system browser. Reasoning and what was tried:
`docs/agents/desktop-browser.md`.

## INVARIANTS

- **A page in a tab is hostile.** No preload, no Node, `sandbox`, its profile's own session (`session.ts`): no device, no client
  certificate, no permission but the ones below. What it says (title, address, error, a dialog) is shown as text.
- **What sites are told** (`session.ts`): Chromium's user agent without the app's names (`browserUserAgent`), except Google's sign-in host,
  which gets the session's own string, app name and version and `Electron/` included (`signInHeaders`): it refuses the cleaned one after the email step. Never set `app.userAgentFallback`:
  the app window's own service worker reads it even with the default session set first (measured once), and the offline shell (`offline-shell-sw.js`) needs `Electron/` there.
  Why, and what a frame of another site still reads: `docs/agents/desktop-browser.md`, "User agent".
- **The panel asks, never the system** (`questions.ts`): camera and microphone, a login, a page's dialog, a file to save, a certificate. The heading
  names the site from the browser's own record; the page's words come after it, in quotes, cut and without control characters. A question
  goes with its page, one of a kind waits at a time, an answer in its first half second is dropped (a click meant for the page), and the
  keyboard leaves with the question it was in (what is still being typed must not reach the next site that asks).
    - Camera and microphone: for the page itself, never a frame of another site; per site and profile until the app quits
      (`site-access.ts`, memory only). "Stop" ends the process of every tab of the site (`restart`): a reload alone leaves the camera on for as
      long as the page's server likes. A refusal holds until another page is there.
    - Login (HTTP authentication): for the page and its own server. Without "Remember" Chromium's copy is dropped when the tab leaves the site,
      and before another login is given. A proxy's is kept until the quit, and says so.
    - Dialogs: Electron's own `-run-dialog` listener is replaced (`routeDialogs`); `disableDialogs` stays as the fallback, a refusal.
    - Downloads (`downloads.ts`): only in the person's profile. Bytes wait paused in the app's folder, are marked as downloaded, then moved.
- **A certificate the system does not trust** (`certificate.ts` judges, `certificate-warning.ts` asks; reasoning and measurements: `docs/agents/desktop-browser.md`):
  refused first, then the person may open that scheme, host and port with that one certificate, in their own profile, until they quit, take it back or clear the profile.
    - Never answer `certificate-error` inside its event: Electron 45 crashes the app for anything but the tab's page. No answer is a refusal.
    - Listen on the tab's contents only, never on `app`: every other window and session keeps Electron's refusal. Never `setCertificateVerifyProc`: it knows no port and its answer is cached.
    - Only the tab's own page asks. What a page loads, a redirect, an agent's tab, a weak or revoked certificate and a host with HSTS (`insistsOnTrust`) get a reason and no question.
    - After a no, no page gets another question for that certificate, nor any tab of that page and of those it opened (`TabFamily`) for any address, until the person acts in one of them. A navigation is
      the person's only when the panel announced it (`announce`): Electron does not always name the page that began one. A new way for the person to send a tab somewhere announces it.
    - Whose a page is comes from `site` (`page-view.ts`), never from its address alone: a page fills an `about:blank` window with what it likes.
    - A connection that is open serves every page of the profile without the event: `hidesUntrusted` in the request hook decides who may use an accepted address, and taking it back closes the connections (`distrust`).
    - Accepting or taking back drops the site's camera, microphone and logins: they were given to another server. Its other tabs end when it had a camera or microphone, or the row to stop them would go while they run.
- **Who may speak to the panel.** Only the controls page (`window/`) reaches `BROWSER_CHANNEL` and only the picker (`window/picker.*`) reaches
  `PICKER_CHANNEL`: two local pages with their own preloads, in one in-memory session that loads its own files alone, each handler checking
  `isOwnFrame`. The site may say that it listens, take the notes the person handed over and answer with one fixed word (`main.ts`, main
  window only); it steers nothing. A page in a tab has no channel to anything.
- **One rule file decides what may load**: `address.ts`, on parsed URLs. A page from the internet reaches nothing on this computer or
  its network, as a request, a frame or a worker, judged for the tab's page AND the origin that asks (a frame from the internet inside a
  local page is not the local page). The request hook does not see everything: a shared or service
  worker's sockets pass it, so neither kind of worker exists here (do not switch them on), and WebRTC and WebTransport can knock on a
  local port and read nothing (`docs/agents/desktop-browser.md`). A page with an overlay name (`*.ts.net`) is not local: anyone can publish one; a page with no address of its own (a blank popup) counts as the internet. Only a
  person's own tab may be SENT to a local page (a sign-in ends at `http://localhost`), never an agent's.
- **Profiles** (`profile.ts`): `person`, and `agent-<id>` for each agent, each its own `persist:` partition. Never the default
  session, which holds the Neore sign-in. A popup stays in its opener's profile. A pairing or an unpair empties every one of them
  (`sign-out.ts`): owed on disk before the unpair, retried until it worked, and nothing opens in the panel meanwhile; an answer to a request sent before it is refused (`request-rounds.ts`), or its cookies would sign the profile in again. A new way to open a page asks `signOut` first.
- A tab opened from another outlives it (`outlivesOpener`), or putting an idle opener away would close the tab being read.
- **Copying a login from another browser** (`import/`): local device window only, one site at a time, a native question before any file is
  opened, the profile chosen by the person. Only rows a browser would send to that exact site are selected (`cookieHosts`); another site's
  are never read or decrypted. Values stay in this process: no error, log or window carries one, and errors are our own words
  (`CookieImportError`), never the cause's. The copy of the store waits in a 0700 folder and is deleted before the function returns.
- **Pointing at a page** (`pointing/`, `window/picker.*`; reasoning and what is not proven: `docs/agents/desktop-browser.md`, "Pointing at a page"):
    - The picker lies over the tab's page and takes the mouse, keys and wheel. The page also drops its own mouse events (and half a second
      beyond, for a double click) and cancels its own keys; touch and pen are held back by the view alone. A page that takes the keyboard
      (reload, address row) gives it back to the picker, one tick later, and only in the window in front: `webContents.focus()` brings the
      window forward. Nothing is drawn by the page or put into it.
    - Done, Escape, the point button or shortcut and the hand-over are the person's ends (`stop({ isChosen })`). After any other, the controls
      get the keyboard on their "keys are held" line and the page's keys stay cancelled (`PageDriver.holdKeys`). The hold goes with the screen: only
      a press in the page or the person's doing in the panel (`panel.byPerson`, address row, reload) releases it, never a changed tab as such.
      A new way for the person to move goes through `byPerson`. Pointed at or held, a tab opens no window of its own. A pointed-at or held tab that closes itself gives the keyboard to the controls, unless the person had moved it to the chat from one of our views before (`KeyboardTrail`, `picker-view.ts`): a page that closes while it has the keyboard passes it to the site first, and that is not the person moving on. The views of the panel are in `panel-window.ts`, the rest of the composition in `index.ts`.
    - The picker stays at zoom 1 (`placeOf`; `pointing/picker-view.ts`). A picture is taken with `everyField` on every try, covered before it
      is cut; no note is kept without its picture. A pairing, an unpair, a cleared profile and the panel switched off drop the notes.
    - Words are an allow-list (`spot.ts`), bounded, never a value or an address; no name or text of what is, holds or names a field, and no
      name put together from elsewhere in the page (`aria-labelledby`, `aria-owns`, a slot, a label holding a field).
    - A driver is made for the person's own tab only for pointing and held keys, and **no agent call reaches that tab or its driver** (`agent/agent-panel.ts`,
      `panel.peekAgent`; tested in `panel.test.ts`). One `PageDriver` per page, shared: a second one would take the first one's messages.
    - Agents' calls on a pointed tab are refused before the driver attaches, one under way is waited for (`AgentBrowser.point`), and the
      driver is let go of before they are taken again; a late `end()` or `detach()` keeps hold. Notes are in memory only, never logged.
- **An agent's use of the panel** (`agent/`; the core's half: `packages/device-core/src/{browser_call,panel_call,engine/panel}.rs`): its own switch in
  the device window, off by default and off again with the panel, a pairing or an unpair. Every call is a signed device call and asks every time.
    - **Two questions per call.** `describe` words what it WOULD do from the page as it is now (`AgentBrowser`), the person agrees to those
      words, `run` does that description by its token, once. A page or an element that is no longer what was shown gets nothing: never act on
      an input that was not worded, and never word one with text that was not made safe (`shown`, `pageText`).
    - **Input only while the person allows it**: `guard` runs before every step (the tab taken over, the call cancelled, the page asking the
      person something). An agent never answers a login, a dialog or a permission, never gets the keyboard and never the person's profile.
    - **A click goes only where the element itself is hit** (`isHit`, through every frame around it) and no other
      frame is near the point over several drawn frames (`isClear`): the browser sends a click by what it last drew. Text goes in by a script on
      the element (`REPLACE_TEXT`), which no frame can catch. A key only to an element the person was told
      of and that has the keyboard (`needsElement`, `needKeyboard`). Asking (`describe`) opens, loads and saves nothing.
    - **Redirects** are judged by the address that sent them (`askedOf` in `page-view.ts`), not by the page still on screen.
    - **What it reads** is the accessibility tree (`snapshot.ts`), without what fields for passwords, codes and cards or shown as dots (`HAS_DOTS`) hold, or anything the
      person typed (`hiddenFields`), and without the values in the address. The few scripts of ours are fixed and run in an isolated world. Errors are `DriverError` with our own words; the protocol's can quote the page.
    - **What failed in the page** (`page-errors.ts`; agents' tabs only): console errors and failed requests of the shown document, from Electron's
      events, never the protocol's console or network domains. One bounded line each, no query values, none for a service port; once the person worked in the page, only why the page itself failed.
      A session has one listener per event: `noteRequest` is called from `session.ts`'s, never registered beside them.
      A page that was left still logs and asks after the next is there: only what comes from a frame under `contents.mainFrame` counts.
      Text that goes back to the core is never cut through a character (`shortened`): the core cannot read half of one, and the call hangs.
- **Recordings of what agents do** (`recording/`): off by default, on this computer only, for the person alone (0700, 0600). A picture is painted over
  (`develop.ts`) before anything else holds it: every field that is or was a secret in this document, and all fields once the person worked in the page
  (`agent/covers.ts`: from the document itself, never the accessibility tree, which a page can keep a field out of; a frame that is scaled, turned or cannot be
  read is covered whole; looked at before and after the picture, and one that would not hold still is not kept). A press of the mouse or the focus is work of the
  person as a key is: text also comes from a menu or by voice. Captions never hold what is typed, chosen or in an address
  (`captionOf`). No picture while the person has the page or is asked something. An unpair deletes all and switches it off, clearing a profile deletes its own.
- **The address shown is the page that is shown** (`getURL`), never one still loading.
- The site gives the panel room through a viewport override (`enableDeviceEmulation`), because a `BrowserWindow`'s own contents always
  fill the window. The override ends with each document, so `did-navigate` applies it again. Never call it on a site whose
  process is gone (`isCrashed`): that crashes the app.
