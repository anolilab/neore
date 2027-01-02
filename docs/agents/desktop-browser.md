# Desktop browser panel

Code: `apps/desktop/src/browser/`. The rules are in its `AGENTS.md`; this is the reasoning and what was checked.

## Why it is built this way

- **Docked, without the site's help.** A `BrowserWindow`'s own contents always fill the window: wrapping them in a `View` and
  resizing that changes nothing (tried on Electron 45.8.2). A viewport override (`enableDeviceEmulation` with `viewSize`) does make the
  site lay itself out in less room, keeps `hover`, the pixel ratio and touch as they were, and clicks land where they should. It is
  dropped by every new document, a reload included, so the panel applies it on `did-navigate`.
- **User agent.** Measured in the panel of a built app on Electron 45.8.2 (Linux, Xvfb, 2026-12-27); each point is one to a few runs:
  - The session's cleaned string reaches the page, its requests and a dedicated worker of the same site. A frame of another site
    (Cloudflare's own check frame, say) reads the app-wide fallback, which still names the app and Electron; with a cleaned fallback
    it read the cleaned string, and the managed check below behaved the same (one run).
  - Cloudflare: the non-interactive check gave a token. The managed check fired its "before-interactive" callback and no error, before
    and after the Google change below. One run's captures of the panel showed its label without the box plain Chromium draws, and a
    synthetic click gave no token and no further callback, so whether it passes in the panel was not measured. A site behind
    Cloudflare loaded its own page with no challenge page in front, though the two Cloudflare frames on it gave no token (no
    plain-Chromium reference for that site).
  - A cleaned `app.userAgentFallback`, with the default session set to Electron's string as it is made (before any window): the app's
    own window (the web app) keeps `Electron/`, but that page's service worker loses it (one run), and the offline shell's worker
    (`apps/web/public/offline-shell-sw.js`) finds the app by that. So the fallback stays as Electron sets it.
  - Google's sign-in, with the cleaned string, ends after the email step at "This browser or app may not be secure". With the session's
    own string (the app's name and version, and `Electron/`) for `accounts.google.com` alone, Google serves its lighter sign-in page
    (`flowName=WebLiteSignIn`, where the cleaned string gets `GlifWebSignIn`), which does not refuse the browser at the email step: one
    address got "Couldn't find this account", the other, already tried in an earlier run, a robot check with "Too many failed attempts". The
    password step was not reached. Only the request header changes: the page's own `navigator.userAgent` there stays cleaned.
  - Every request to that host gets the string, the "Continue with Google" button of other sites too: that button's frame showed the
    same text and size with either string (two sites), and the sign-in it opens was not tried.
  - Electron sent no `sec-ch-ua` hints on the requests looked at. Hints with Chromium's brand list only (no Google Chrome brand), added
    to every https request, did not change Google's refusal (one run, cleaned string). They are not added.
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
- **Certificates the system does not trust.** Measured in Electron 45.8.2 (macOS, 2026-12-29) with servers on this computer.
    - `certificate-error` on the tab's contents gives the address, the certificate and whether it is the tab's page. `setCertificateVerifyProc` gives a host
      without its port, for everything in the session, and its answer is kept by the network service, so an exception could be neither for one address nor taken back.
    - **An answer inside the event crashes the app** (a segmentation fault) for a fetch, a frame, a worker, a socket, a beacon and a preconnect, whether
      it is yes or no. One given a moment later, or none, is safe, also when the tab is gone by then.
    - Electron keeps no decision, but an open connection goes on serving, also to another tab's page and after a "no" (a script and a frame of another site's
      page got through). So the request hook judges each request, and `closeAllConnections` ends the connections when an exception is taken back. An HTTP/2 connection was not
      shared with another name of the same certificate.
    - Only the worst fault is named. A 1024-bit key and a SHA-1 signature came as an unknown authority, so key, signature, name and dates are read from the certificate.
    - **HSTS** is not reported, and a "yes" opens the page of such a host. Chromium turns an `http:` request to it into `https:` before the headers are made, so a request with a
      random path, stopped at its headers, tells the two apart and is never sent.
    - A host that is only pinned (`google.com`) cannot be told apart when its certificate comes from an unknown authority: it is warned about like any other.
    - **Refused first, then asked.** The page that led there is gone while the person reads, no connection waits, and a form is not sent again: the page is opened anew.
    - **A no holds against pages.** A page can open such an address in a window and send it there again after each "Don't open", without a click, or go through ports and windows. So a no
      silences every tab that page can reach (those opened from it, and from those), and is kept for the certificate against all pages. Closing the tab and sending it on count as a no; the person's own
      next address does not. `initiator` is empty for the panel's own navigations and also for some of a page's (`about:blank`), so the panel announces its own.
    - **A window without an address** (`about:blank`) runs as the page that filled it, also when that is not the page that opened it (a named window). `mainFrame.origin` says so; `blob:` carries it in its address, and a page
      cannot open `data:` in a tab. It throws for a crashed page.
    - **A name or a date alone** means a trusted authority signed it. On this computer or its network that is a developer's own; on the internet it stays refused.
    - `wss:` counts as the `https:` of the same host and port: it is the same server and certificate, and live reload needs it.
    - **Not for agents.** An exception is the person's profile's, and an agent's tab offers none: over such a connection somebody else could write what the agent reads and get what it types.
    - Until the quit, like the camera and kept logins: the panel writes no permission down. Cookies the page set stay, as those of any page.
    - A preview of an agent's server (`acp/preview`) is `http:` in a window of its own and is not touched.
- **Camera.** macOS ends an app that asks for the camera without `NSCameraUsageDescription`, and refuses one without the entitlement: both are in
  the packaging files. The system's own question comes after the panel's.
- **Logins from other browsers.** Chromium's store (`Cookies`, SQLite) holds values encrypted with AES-128-CBC under a key derived from a
  password in the macOS keychain or the Linux secret service; reading it makes the system ask the person. From store version 24 each value
  starts with the SHA-256 of its host, which is checked. On Windows Chromium locks cookies to its own program, so only Firefox, which
  stores them as plain text, can be read there. Partitioned and container cookies are left out. "Exactly as you use it there" matters: a
  cookie of `www.example.com` alone is not sent to `example.com`, and matching subdomains would need the public suffix list to stop
  someone typing `co.uk`.
- **Idle tabs** (30 minutes off screen) lose their page and keep their address.

- **A pairing or an unpair signs every profile out**, the person's too (`sign-out.ts`): cookies (those copied from another browser included), storage,
  caches, kept logins, the agents' names and the recordings. The next account to have this computer must not find the last one's logins.
    - **Made up for.** It is written down as owed (`browser.json`, `signOut`) directly before an unpair and struck out only when every profile is empty.
      A pairing cannot be marked before the core makes it, so the file also says which device the profiles were used under (`pairedAs`), compared at
      each start. Until it is done nothing opens in the panel, for the person or an agent, and a failure is shown. It has a time limit, since a
      pairing waits for it, last of all it does.
    - **Late answers** (`request-rounds.ts`). A `keepalive` request or a beacon outlives its page and `closeAllConnections`, and the cookies of its answer
      are stored: a site that renews its cookie on every answer signed the emptied profile in again, up to seconds later (measured in Electron 45). So a
      request belongs to the round it was sent in, a sign-out begins a new one, and an answer to an older round is refused. A second round begins once the
      profile is empty, for what was sent while it was being emptied.
    - Pages are waited for, and an import under way writes nothing.
    - An unpair on the web does not reach this computer; the next pairing here does it.

## An agent in the panel

- **Why the core asks the panel first.** The person has to see "Click the button “Place order”", not "click 14", and only the panel knows
  what 14 is. So the core asks it for the words, shows those, and hands the token of that description back once the person agreed. The
  signature, the switch, the expiry and the prompt stay in Rust; the panel cannot start a call.
- **Why every call asks.** After a page was read, everything the agent does may be the page's idea (`taint.ts`), and that is every call after
  the first. Up to 10 steps are one approval, so a form is one question.
- **Real input, through the debugging protocol.** Clicks and keys go in as Chromium's own input events, so sites see what they see from a
  person. They are taken only by a page whose view is in a window that has been shown; lying under the person's own tab is enough, which is
  why an agent can work while the person reads something else. Frames of other sites are sessions of their own and are read and typed into
  through those. The debugger is attached only while a call runs and six seconds after: that long a page may still use the click to open a file
  dialog, which is held back (only the person has files to give).
- **What a hostile page tried, in a real Electron.** An invisible frame of another site over the button that was approved got the click; a button that
  moved the keyboard to "Delete account" before the approved Enter; a list whose first option had the approved one's value; a redirect from the
  internet while a local page was still on screen; 4,000 invisible characters that pushed a step out of the prompt. A frame inside the approved button, and one that jumped over it and away
  with every drawn frame, got the click too while the page was looked at only once: the browser routes input by the last drawn frame, a little
  behind the page's own state. So the page has to hold still for 6 to 12 drawn frames, with no frame near the point. Another put its frame in place in a
  `ResizeObserver`, after every script and just before the drawing, and took it away after: an `IntersectionObserver` of ours sees where a frame was
  drawn. Each is a case in
  `e2e/agent-browser.spec.ts`, the unit tests or `engine/panel.rs`. A description too long to show is refused, never cut.
- **What stays the person's.** From the moment they press a key in the page or take it over, the content of its fields is hidden from the agent
  until the next document, but for what the agent typed after that.
- **Very large pages** (over 15,000 elements in a document) are read from their beginning, 4,000 nodes at most: a whole tree of 60,000 links took
  1.1 GB of the main process.
- **After a step** the page gets a moment (`afterStep`), or the next step would land in the page the last one is leaving.
- **Its own profile per agent**, by the agent id the backend signs, and only for an agent of the person who owns the device. The
  plain assistant's belongs to the paired account. A pairing or unpair closes every tab, forgets every plan and empties every profile. It is signed in where the
  person signed it in: in its tab, or by copying one site's login to it.
- **Local addresses.** An agent may open one itself (the person sees that it is local), but never a debugger's, a database's or another
  service's port, and a page from the internet cannot send it there.

### What failed in the page

The agent gets the page's console errors and the requests that failed (a status of 400 or more, or no answer), before the page itself: an
answer is cut off its end at 64 KiB (`sign_result`), which a long page in a script of three bytes a character passes.

- **Electron's events, not the protocol's `Runtime`, `Log` or `Network` domains.** The protocol is attached only while a call runs, so what went
  wrong while a page loaded or between two calls would be lost, and a page can tell that its console is read once `Runtime` is on. The events
  are there from the page's first load, and a page sees nothing of them.
- **A new document** is `did-navigate` or `did-fail-provisional-load` (measured in Electron 45.8.2). The answer for a document comes before
  `did-navigate`, so its own failure is held until then. A server that is not there never navigates. `did-fail-load` also comes for a page
  that is there and broke off, which would drop its errors.
- **A page that was left still speaks.** Going to another site, its `pagehide` and `unload` lines, and the requests it makes there, end after
  `did-navigate`, in the next document's record, with the person's flag already reset (seen in Electron 45.8.2: what was typed in one page
  came back as the next one's). So a line and a request count only when their frame is under `contents.mainFrame`. A late request of the same
  site reports no frame at all. A live page's requests, its workers' too, report one; only a frame removed before its request ended is lost.
- **What is left out:** warnings and logs; a load that was given up; the browser's own "Failed to load resource" lines, which never reach the
  event. Values of addresses are cut out, also of `name=value` in one that is not written whole; a value written without a name stays.
  A dedicated worker's errors and requests come through like the page's own.
- **Once the person worked in the page** only the page's own failure is given (its address is shown above anyway): console text and other
  requests can repeat what they typed. Like fields, until the next document.
- **A debugger's, database's or other service's port** (`isServicePort`) gets no line, of a request or of the console, where Chromium's own
  CORS line would name it only when something answers there. An agent may not open one.
- **What a page cannot read itself is still told:** the status of another site's request, the path a redirected one ended at, and in Chromium's
  CORS line the value of `Access-Control-Allow-Origin`.

## Recordings

- **Pictures after each step, not a film of the page.** A film would hold every moment between two looks at where the secret fields are. One picture can be
  checked: the fields are looked up, the picture is made, they are looked up again, and it counts only if both agree. The player moves the pointer
  between clicks and shows each step in words, so it still reads as one.
- **What is covered.** Password, one-time-code and card fields as the site marks them, also after "show password" turned one into a text field; every field and
  editable part once the person worked in the page; frames of other sites too. **What cannot be:** a field the site does not mark, a secret that the page itself
  writes as text, and what the person typed when a later page shows it again. The device window says so.
- **What a review got past the first version**, each a case in `e2e/agent-recording.spec.ts`: fields kept out of the accessibility tree (`aria-hidden`, another
  role), the 31st frame, a page at 150 %, a scaled frame, text put in without a key, and text running out of its editor. Places come from an observer, as for
  clicks: a page that shows a field elsewhere only while it is drawn is seen where it was drawn.
- **Two seconds** for a picture, and none more in a call after one that failed: the agent's time is not the page's to use up.
- **The uncovered picture** is only in memory, between the protocol's answer and `develop`.
- **Kept**: 50 recordings, 30 days, 120 pictures or 40 MB each. A recording ends after two minutes of nothing, or with its tab.
- **The video** is made in the player's window by Chromium's encoder (VP8) and put in a WebM file of our own making (`webm.ts`): a media recorder would take as
  long as the video lasts and leave out its length, and the player could not jump in it. It leaves the app only where the person saves it.

## Pointing at a page

A person clicks a thing on a page, writes a note, and puts the notes in the message box. One picture and one allow-listed set of words per note.

- **Our own view over the page**, not the protocol's highlighter (`Overlay`): that one draws in the page's surface, runs per frame process and has
  no place for a note. The view is see-through only where nothing is drawn, takes all input, and is a second local page with its own sender check.
- **Second layer.** The page drops its own mouse events while pointing (`before-mouse-event` with `preventDefault`, Electron 45) and cancels
  every key (`before-input-event`); our wheel turn goes in through the protocol and is let through by a flag. **Touch and pen have no such
  hook**: only the view holds them back. Not known: that the view takes a real mouse and shows the page through on a real screen of each system.
- **A page that loads takes the keyboard** (`focusOnNavigation` of the person's profile, and `panel.navigate` focuses it): a dev server reloading
  mid-note would have had the rest of the note and `Enter` typed into a signed-in site, and a hostile page can time that. The keys are
  cancelled, and the focus goes back to the picker on the next tick (from inside the `focus` event the tab would keep it). Text that arrives
  without a key (an input method, dictation) is covered by the focus going back only.
- **Why not the protocol's `Input.setIgnoreInputEvents`** (tried in Electron 45.8.2): with it on, our own wheel turn no longer scrolled the
  page, and text inserted without a key still arrived.
- **Only in the window in front** is the keyboard given to the picker: focusing a view brings its window forward, and a dev page that reloads on
  every save would pull the app over the person's editor. The keys are cancelled either way.
- **An end the person did not choose** is any but Done, Escape, the button, the shortcut and the hand-over: a login a fetch asks for, a download, a
  dialog, a crashed picker, a tab that went. The person may still be typing what was for our view, and the page can reload and take the keyboard.
  So the keyboard goes to the controls if the picker had it (a crashed one cannot say, and counts unless the app beside it has it), and the page's
  keys stay cancelled. Not stopped: a touch tap releases nothing, and text that arrives without a key (an input method, dictation) is not held back.
- **Nothing releases by a change of screen.** A page closes its own tab, or its opener does, and the tab behind it comes on screen with the
  person's next words on their way. So the hold moves to whatever is shown, and only these end it: a mouse press that reaches the page, and what
  the person does in the panel: switching, opening or closing a tab, closing or toggling the panel, the address row, back, forward, reload, stop
  (`Ctrl`+`R` and `Ctrl`+`W` in the page too). Answering the page's question does not. A link the app opens in the panel does not either: the
  site may open one by itself, so it waits for a press. An agent's own keys and links go on working.
- **A held tab that closes itself** hands the controls the keyboard. Where it was is no guide: a focused page that is destroyed has passed it to
  the app before anybody hears of it. The last one leaves a blank tab, not a closed panel, which would give the app the keyboard for good.
- **In the controls it lands on nothing** (`dropKeyboard`): it goes to the line that says the keys are held, last in the document, so `Tab` wraps
  to the panel's edge. A bare blur left `Tab` going on from the button or field that had it, to "Open in system browser" or a question.
- **No window of its own** for a tab that is pointed at or held (`mayOpen`): `window.open` needs no gesture, and the new tab would take the front,
  end pointing and put the keys in its own field. The page's request is refused, not queued. An agent's tab opens it in place.
- **Half a second more** of dropped mouse events after pointing ends: "Put notes in message" takes our view away within 3 ms, and the second
  click of a double click would press what lies there. An agent's own input is let through.
- **Why `everyField` and not "the person worked here".** A driver forgets that at every navigation (to `contents.isFocused()`, which is false
  while our view has the keyboard), and the picture is tried again after one. `everyField` holds on every try.
- **A place inside a frame** of another site is looked up in that frame's own session, if the frame lies upright and unscaled; otherwise the frame
  is the element and its site is named. Same-site frames the hit test enters by itself.
- **What is left in a picture:** anything the page writes as plain text, a secret included. The person sees the picture before it goes and again in
  the message box.
- **To the site.** The shell holds the batch, sends an event without content, and the page takes it once and answers one fixed word. Without an
  answer in 30 seconds, or a refusal, the notes stay. The button shows only while a document of the main window subscribed, so a site without
  this half shows no button.
- The site turns each note into an ordinary attachment that carries the words (`page-note.ts` there) and sends them as `pageContext`, which the
  backend already wraps as untrusted and counts as web taint. A coding agent gets the words as quote lines and no picture: nothing on that way
  carries one.

## Checked in a real Electron

`pnpm --filter @neore/desktop exec playwright test e2e/browser.spec.ts` (not part of CI, like the other desktop e2e tests): the menu
entry only when switched on; the site narrower with the panel and after a reload, and full again after it closes; the site's cookie
absent from a page on the same host; no login left after a sign-out, also when a request is answered after it; no bridge and no app name in a page; a popup that reaches its opener; `file:` refused from the
address field and from a page; a foreign frame in a local page reaching no other port; a tab that outlives its opener; tab buttons that
still work under a page that keeps changing its title.

`e2e/agent-browser.spec.ts`: an agent reads a page and a frame of another site in it, fills in both, and the person's own field keeps the
keyboard; it works under the person's tab, its link opens in its own profile, steps after a page change are not done, and it gets nothing
while the person holds the tab. The core's side of it (signature, prompt, switch) is stood in for there and tested in Rust.

`e2e/certificate.spec.ts`: the warning, its safe default and the mark in the address row; the page with its script, socket and worker; none of them for another untrusted server, for the
site's window or for an agent; reload, back and a second tab without a question; another certificate on the same port; taking it back in two tabs; HSTS, a weak key and a redirect without a question; a page that keeps sending a tab there; a blank window filled by such a page.

`e2e/pointing.spec.ts` (the Linux desktop job runs it): no window of its own and no key for the page through a reload, an asked password and
a lost picker, and what releases the keys; then, at 100 % and 150 %, the label under the pointer, a picture over filled and password fields and a frame of another site with
no trace of them, that frame's element named, the wheel, no mouse event in the page, also one sent straight to it, and a batch a stand-in site
refused coming back.

`e2e/agent-recording.spec.ts`: the colours of a recording's pictures where secrets were, in a frame of another site as well; the player; the saved video, read back by
Chromium with its length and a jump in it.
