# BROWSER EXTENSION — AGENT NOTES

The rules for working in `apps/browser-extension/`. The protocol and the reasoning are in this folder's `README.md`.

## AGENTS IN THE PERSON'S BROWSER (`src/agent-browser/`)

The threat model is [docs/agents/extension-agent-browser.md](../../docs/agents/extension-agent-browser.md). Read it before a change here, and change it first when a rule moves.

- The panel is a paired device (`use-agent-browser.ts`): it verifies every call's signature, signs every answer, and works only while it is open and not stopped.
- `agent.ts` decides, with no browser API in it: is the call ours, may the site be used, must the person be asked, is the page still what they were asked about. Acting always asks; opening and reading ask unless the site is set to "read" and the call carries no taint.
- `sites.ts` is the one test of an address (`https`, a public host, never Neore, a sign-in page, a password manager or a store). `store.ts#modeOf` counts a site only while the browser's own host permission is there.
- `page-agent.ts#pageAgent` is serialised into the page: no import, no outside helper. It never returns what a field holds, never offers a secret field, and acts only on the element that was shown. Check a change in a real browser too: jsdom has no layout.
- Never add the `tabs` permission, a content script that stays, a message channel for pages, or a way to answer a question but the card.
- A click must reach `permissions.request` before anything is awaited (`QuestionCard.tsx`).

## SIGN-IN

- Both builds (Chrome, Firefox) sign in through the app grant only: `identity.launchWebAuthFlow` → `/extension/auth/exchange` → grant token in `storage.local` → `/extension/auth/token` for the bearer (`src/lib/extension-grant.ts`). Never add a cookie path back: the server must tell the extension's sends from the web app's.
- Every request to our origins sends no cookie: `credentials: "omit"` on our fetches, and the Lunora client gets a `fetch` that forces it (`src/lib/lunora-client.ts`), since it asks for `"include"` on its own. The backend strips the cookie off extension-origin requests anyway (`backend/src/extension-cookie.ts`).
- No host permission for the app origin: the extension only opens it in the sign-in window.
- A 401 from `/extension/auth/token` drops the grant (revoked or expired); sign-out revokes it server side, then forgets it even if offline.
- Sign-out (`endSession`, `src/lib/session.ts`); sequence and reasoning in
  [the reference](../../docs/agents/extension-sign-out.md):
    - Hold new tokens by count (`releaseAccessTokens`), then check and write the mark (`neore.signedOutGrant`) under the grant lock; the bearer stays until the mark is written.
    - Never report a rejected sign-out as done: a failed grant read or mark write brings the session back and shows the error.
    - Never sign back in after a failed removal: `readGrant` hides a marked grant; every open or later panel removes it (`finishPendingSignOut`), once per grant, reading again once it holds the sign-out lock. So a sign-out whose panel closed mid-way is finished by the panels still open, one at a time, never during a sign-out still running.
    - A storage read that fails after a change keeps the session shown and retries with capped backoff; only the first read counts a failure as signed out.
    - Lock order: the sign-out lock (`neore.signOut:<key>`) first, then the grant lock inside it.
    - Warn only from the storage failure mark (`neore.signOutFailed`) or a removal this panel tried and failed (`failedHere`, its sign-out or its cleanup), never for a failed revoke alone, and not while a removal runs here or a sign-out runs elsewhere.
    - Bound the revoke (`REVOKE_TIMEOUT_MS`) and never await its body: only the status counts. Out of time is a failed revoke; the grant goes either way.
    - Act on the grant Settings shows (`grantKey`), one sign-out per grant; leave a newer grant or session alone.
- A Chrome install updated from the cookie build is told once to connect (`migrateFromCookieSession` on `runtime.onInstalled`, `neore.reconnectNeeded`), only when the old build's Lunora read cache holds something (`hasCookieBuildReads`): that build queried only when signed in. Keep the migration mark (`neore.authMigration`) so it runs once per install.
- A Chrome build signs in only when the backend lists `https://<id>.chromiumapp.org/` in `TRUSTED_EXTENSION_REDIRECT_URIS`. That one list also holds the desktop and mobile callbacks, and a value replaces it whole: add the Chrome URI to what is set, and list the Firefox URI when it was unset.
- Live queries: the socket signs in with a ticket minted for the bearer (`wireLiveSocket`, `@neore/client-runtime`); no cookie rides it.
- Every bearer goes to `lunora.setAuthToken(token, sub)` with the token's own `sub` (`src/lib/auth-token-sync.ts`): without a subject a refresh reads as another user and the offline queue is dropped, and another account's token kept under the old subject holds the queue and its cached reads until a session read names the user. `createAuthTokenSync` clears the bearer only on sign-out or another account; a new grant for the same user swaps it.
- The bearer cache and anything written after a round trip are keyed to the grant: a refresh or revoke that answers after another sign-in never touches the newer grant.
