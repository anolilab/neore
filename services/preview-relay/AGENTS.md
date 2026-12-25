# PREVIEW RELAY KNOWLEDGE BASE

Shows a dev server on a person's computer to that same person on another device, for an hour at most. Off unless `PREVIEW_DOMAIN`,
`PREVIEW_ZONE_ID` and `PREVIEW_TICKET_KEY` are set for the deploy (`scripts/preview-domain.ts`). Reasoning, the set-up and what was not
measured: `docs/agents/desktop-preview.md`.

## INVARIANTS

- **Every page it serves is code nobody reviewed.** It runs on a registered domain that serves nothing else, one random label per share, never on
  or below a domain of the product. Do not add a page, an asset or a route of the product here.
- **It writes no log and keeps no traffic.** Observability is off, no `console` call exists, and an object stores the four values of `Stored`
  (`share.ts`) and no other: the share, hashes of the viewers' cookies, used ticket numbers, how much has passed and when. Never a path, a header or a byte of a page.
- **It asks nobody anything.** No binding to the backend. What it must know is in a ticket the backend signed: 30 seconds, once, one share, one kind
  (`@neore/preview-wire/tickets`). The backend opens and closes shares through `RelayControl`, which only a service binding reaches.
- **One door per share.** A frame to the computer carries a path, never a scheme, host or port (`isTarget`); the computer knows the one server.
- **A viewer enters by a form the app posts** (`Origin` must be `SITE_URL`), never by a link: a link is good for whoever opens it first, and stays in
  a history. What the browser keeps then is signed for that share (`mintViewer`), so a stranger is turned away without waking an object.
- `/__neore/here` counts as a look and answers nothing: a desktop app that reaches the other computer directly keeps the share alive with it.
- **No service worker** (`isServiceWorker`). One answers the page's requests itself, without any of our headers, and stays after the share.
- **After an `await`, look again** whether the share is still the same one: it can end while a ticket is read, and nothing may be written then.
- **The checks are in this order** (`index.ts`, then `share.ts`): a host that is a share, a cookie or a good ticket, a live share, a grant, the
  request's own origin (`isOwnRequest`), the relay's own paths, the target and the limits. A stranger does not wake an object, and everyone
  without a grant gets the same answer.
- **Headers are the fence** (`headers.ts`): what the server says about framing, caching, transport security or permissions is replaced, its own
  content policy stays beside ours, its cookies are held to the share's host. A new header a page could reach further with belongs in `REPLACED`.
- **Bytes move against credit** (`SendWindow`, `ReceiveWindow`). A computer that sends more, gives more than was used, sends empty
  pieces or anything that does not decode, is cut off. A viewer's socket cannot be paused, so what it has not taken yet
  (`bufferedAmount`) is limited. Never
  buffer a body whole.
- The wire and its limits live in `packages/preview-wire`, used by the desktop as well: change both ends in one PR.

## TESTS

`pnpm test` bundles the Worker and runs it in workerd (`test-relay.ts`), with a computer made of frames. `miniflare` stays at the version wrangler
depends on.
