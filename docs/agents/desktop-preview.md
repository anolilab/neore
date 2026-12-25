# Desktop port preview

Opens a dev server the agent started in an isolated window on the same computer. Code: `apps/desktop/src/acp/preview/`.
The rules are in `apps/desktop/src/acp/preview/AGENTS.md`; this is the reasoning and what was checked. The second half is about the relay that
shows the same server on the person's other devices (`services/preview-relay`, `packages/preview-wire`).

## What it is

- A button next to "Stop" on each listed server of a local session, in the `device` window only. It reuses the ports list
  (`acp/ports/`): macOS and Linux, a local agent (a server's agent has no `agentPid`), nothing outside the agent's tree.
- No page, backend call, ACP command or site channel can open one. The IPC argument is `{ sessionId, pid, startedAt, name, port }`
  and the handler never takes a URL (`device/validate.ts#readPreviewRequest`).
- Until it is shared, Neore opens no listener and sends nothing to the backend. The window connects out to loopback.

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

# The relay: the same server on another device

```text
browser of the owner ──https/wss──▶ <share>.<preview domain> ──▶ Worker ──▶ one Durable Object per share
                                                                                 ▲ one WebSocket, opened BY the computer
                                          127.0.0.1:<port> ◀── desktop app ──────┘
```

## Why it is built this way

- **A domain of its own.** The page may do on its origin what any page may. On a subdomain of the product it could set cookies the product's
  hosts receive, and a frame of it would be same-site. So the deploy refuses a domain the product uses, and each share has a random host.
- **The page in a frame needs `allow-same-origin`** (without it: no storage, no cookies, `Origin: null` on its sockets), which is safe only
  because the origin is another site.
- **`SameSite=None; Partitioned` on the page's cookies.** In a frame of the app the browser would drop a login's `Lax` cookie. Other sites gain
  nothing: requests that do not come from the share's own page are refused by `Origin` and `Sec-Fetch-Site`, but for a plain visit.
- **`Referrer-Policy: same-origin`, not `no-referrer`.** With the latter, browsers send a page's own form with `Origin: null`, which looks like an
  attack. `null` is taken only together with `Sec-Fetch-Site: same-origin`, which no page can forge.
- **Tickets never stand in an address.** A computer's travels in a header, a viewer's in a form the app posts to the share's host, into its frame or
  a new tab. The relay takes it only with the app's own `Origin`, so the owner cannot be talked into sending somebody a link that works.
- **No service workers.** Tried in a browser: the page's worker answered the next visit itself, without the content policy, showed a page of its own
  in place of the relay's notice, and was still there after the share had ended. Apps that need one (offline apps, mocked networks) work without it here.
- **What the fence cannot do.** A page can always send its own tab elsewhere with something in the address, and tell the owner to click. It has only what
  is on the share's own origin to give away. WebRTC works as well: the policy forbids it (`webrtc 'block'`), but Chromium does not know that yet.
- **Requests wait for their turn** (32 at the computer at once, 1,024 in line): a dev server that does not bundle is asked for hundreds of modules
  at once, and refusing the 33rd would break the page. 3,000 a minute, 10 MiB up, 25 MiB down for each, 1 GiB for a share.
- **Three viewers, the least recently used one goes.** A person who reopens the card would otherwise lock themselves out.
- **No hibernation.** Requests in flight live in the object's memory, and a share lasts an hour at most. What a restart must not lose (the share,
  the grants, used tickets) is stored; the computer connects again with a new ticket.
- **Slow viewers.** An answer is paid for as the viewer reads it, and what arrives in between is written in one piece: a server that sends byte by
  byte would otherwise cost a thousand times what it says. A viewer's WebSocket cannot be slowed from a Worker, so what waits for the computer is limited
  to 4 MiB, and what the viewer has not taken yet (`bufferedAmount`) to 8 MiB: a sleeping phone would otherwise fill the memory the relay shares with other
  shares. Counting what is sent since the viewer last spoke was tried first: a page can speak without reading, and a log or a chart only listens.

## Setting it up

All of it once, and none of it before: without these values no relay is deployed and nothing of the feature is offered.

1. **Register a domain** that will serve nothing else, such as `<something>.net`: the domain itself, not a subdomain, and none the product, its mail
   or its documentation uses. Do not put it on the same registrable domain as `SITE_URL`.
2. **Add it to the Cloudflare account** the deploy uses, on any plan, and wait until the zone is active. Cloudflare's own certificate covers the
   domain and one level below, which is all that is used. Leave out features that change pages or look at them (Web Analytics injection, Zaraz,
   Rocket Loader, Email Obfuscation, Early Hints, Logpush) and keep "Always Use HTTPS" on. The relay keeps no address of what is looked at;
   Cloudflare's own analytics of the zone may.
3. **The deploy's Cloudflare token** needs Workers Routes and DNS edit rights on that zone.
4. In the GitHub environment (production, staging or preview; the stages of pull requests never get a relay): variables `PREVIEW_DOMAIN` (`example.net`) and `PREVIEW_ZONE_ID` (32 characters, on the zone's overview page), secret
   `PREVIEW_TICKET_KEY` (`openssl rand -hex 32`). Each environment
   needs a domain of its own: two would fight over one route. The next deploy makes the Worker, its wildcard route and the DNS record.
   The web app takes the same `PREVIEW_DOMAIN` at its build, for its content policy and to offer the card.
5. Set the repository variable `DESKTOP_PREVIEW_DOMAIN` to production's domain. The desktop app is built with it (`NEORE_PREVIEW_DOMAIN`) and connects to
   nothing else, so sharing appears in the next desktop release, not with the deploy.
   Before production has one: give staging a domain first, and go through "Only a deployed relay can show" at the end of this page, with a phone. Nobody has yet.
6. Worth doing: ask for the domain to be listed as a [public suffix](https://publicsuffix.org/submit/). Until then a script on one share can set a
   cookie for the whole domain, which the same browser sends to the owner's other shares.

## The computer's side

`acp/preview/share.ts` asks the person, then the backend (`POST /hosts/preview`, signed by the device core with the `preview` domain), then connects to the
relay with the ticket it was given. `tunnel.ts` answers the relay's requests from the local server.

- `share` begins it with a random id that counts once. Without an answer the computer says `stop` for that id and the person can try again.
- `beat` every 15 seconds asks whether it may go on. A stop on another device, a locked or deleted chat, a removed computer and a changed project scope all
  come back as a "no". `connect`, with an id of its own, is the only thing that gives a new ticket after the first.
- Four beats without an answer end it: nobody could stop the share any more.
- The preview's guard looks at the server every 5 seconds. A request that comes when the last look is over 10 seconds old (the computer slept) waits for a new one.

## The viewer's side

A card above the composer of the chat (`apps/web/src/features/chat/host/host-preview.tsx`), for the owner alone and only in a build with
`VITE_PREVIEW_DOMAIN`. It asks the backend for a ticket and posts it as a form (`host-preview-entry.ts`), into its frame or a new tab.

- **The frame**: `allow-scripts allow-same-origin allow-forms`, and `allow=""`. Never add a way out of it (top navigation, popups, downloads), nor dialogs.
  `frame-src` holds the preview domain's hosts, `form-action` their entry, and nothing wider.
- **What the page tried from in there** (a review's attacks, all of which worked first): it sent its frame to an address of the app between the two clicks of a
  double click, so the second landed on a button of ours: the app's pages can no longer be framed by anyone, itself included. It pulled the cursor out of the
  composer and read what was typed: `use-keep-focus.ts` keeps the frame inert until the person goes there, by pointer, tap or Tab. In the desktop app its redirects opened windows:
  one from a preview's frame now goes nowhere else.
- **The tab** is opened during the click, empty, because a browser blocks one that is opened after waiting for the ticket. Its `opener` is cut before anything
  is loaded into it.
- **The app's referrer policy matters**: the relay takes a ticket only with the app's own `Origin`, which a browser replaces with `null` on a page whose policy
  is `no-referrer`. A chat reached inside the app from a page that holds a bearer address (`lib/snapshot-link.ts`) has that policy until it is reloaded, so
  the entry sets `strict-origin` first: the origin, never a path.
- **Inside the desktop app** the frame's first answer is a redirect, which the shell would send to the system browser: `trust.ts#isPreviewFrame` keeps one on
  the preview domain in its frame. A build that knows of it says so (`preview-frames`), and the card offers no frame in one that does not.

## Straight to the other computer

```text
window on computer B ──▶ door on 127.0.0.1 ──┬── TCP, encrypted ──▶ computer A, on its LAN, Tailscale or NetBird address ──▶ 127.0.0.1:<port>
                                              └── https ──▶ the relay ──▶ computer A
```

In the desktop app the card also offers a window. It goes straight to the computer that shares where the two reach each other, and through the relay otherwise.
Code: `apps/desktop/src/acp/preview/direct/`.

- **Only between two desktop apps.** A browser page cannot do it: an `https` page may not talk to a plain address of the network, and a certificate for one
  does not exist. A browser and a phone use the relay.
- **Not instead of the relay**: sharing still needs the preview domain, the backend's yes and its beats. A share without a relay would be a second feature
  with a second set of rules.
- **How they find each other.** The sharing computer says where it listens with its beats (`places`), and the backend tells it to the owner's app together with
  the key. Tailscale and NetBird need nothing special: both give a computer an address of `100.64.0.0/10` (NetBird a block of it for each account), and Tailscale, or a NetBird network with IPv6 on, a private IPv6 one.
  A NetBird network whose administrator chose a range that is not private is not used: the page goes through the relay.
- **Why our own handshake code.** The app has no library for Noise, and TLS with a shared key is not offered by the TLS library Electron is built with. The pattern is
  a published one, checked against a published test vector (`noise.test.ts`), with the primitives of the runtime. It gives each connection fresh keys, so
  a key that leaks later opens no recorded connection.
- **The relay first, then all places at once, 1.5 seconds, the first one wins.** The ticket is what shows that there is a share at all, so without the relay's yes
  nothing on the network is touched, and a computer without internet access opens no window. A failure takes the whole 1.5 seconds: the site names the places, and in a review a
  page of it could tell an open port from a closed one by the time. A broken direct connection sends the next request through the
  relay and is tried again every 30 seconds. While something waits for an answer, a silence of 4 seconds is asked about, and after 4 more the relay takes over. A WebSocket does not move: it closes and the page's own code connects again, as after any lost connection.
- **The page's address stays** (`http://127.0.0.1:<port of the door>`) when the way changes, so its storage and logins do. The door rewrites `Origin`, `Referer`
  and `Location` to what the page would have had at the relay, so the server behind it sees no difference.
- **The relay is told every minute that somebody looks** (`/__neore/here`), or it would end a share nobody uses there.
- **What the network sees**: an open port on the sharing computer, encrypted bytes, their size and timing. The first message shows neither the share's name nor the person.
- **What a compromised site can still do**: name a computer of its own on the same network, with a key of its own, for a share that exists. The window then says
  "directly from your computer" about a page of the site's. The page is shown as every stranger's page is, and only a proof from the backend could tell.
- macOS asks once whether the app may reach the local network. A "no" means the relay is used.

To check: `https://aaaaaaaaaaaaaaaaaaaaaaaaaa.<domain>/` answers 401 and `https://www.<domain>/` 404, both with the relay's own page.

## Checked, and not measured

Checked in workerd on a developer machine (`services/preview-relay/src/relay.test.ts`): a WebSocket kept in an object's memory, answers of 3 MiB
streamed against credit and one cut at 25 MiB, a request cut at 10 MiB, bridged WebSockets with messages in pieces, the end by time, by idling
and by the backend, what is stored.

Only a deployed relay can show: how long Cloudflare keeps an object's sockets open and what a deploy does to them, the delay between two networks,
the price of an hour, whether a viewer that goes away is noticed before
the next byte, whether `bufferedAmount` tells the same there, whether iOS Safari sends the partitioned cookie in the frame (the new tab is the way out), and how a large unbundled app
feels on a phone.
