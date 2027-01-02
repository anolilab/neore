# STORYBOOK

Storybook 10 (`@storybook/react-vite`) for the web app, `packages/ui` and `packages/chat-ui`. Config in
`apps/web/.storybook/`, the mock backend and fixtures here. `pnpm storybook` (port 6006) and `pnpm test:storybook`
from the root (the vis target `test:storybook`); CI runs it, and the preview deploy publishes the static build.

## HOW A STORY GETS ITS DATA

- **Everything goes over the network to MSW; nothing in the app is stubbed for a story.** `lunora.ts` answers
  `/_lunora/rpc` and `/_lunora/rpc-batch` by `functionPath`: `lunora(api.x.y.fn, value | (args) => value)` is typed
  against the generated API, so a backend change breaks `lint:types` here. `lunoraError` / `lunoraPending` give the
  error and loading states.
- Live subscriptions (`useQuery` from `@lunora/react`) work too: the story client's socket never opens, so Lunora
  polls the same fixtures every 500 ms. A resolver function is called on every poll, so a stateful one updates the
  page live (`fixtures/chat.ts#streamingBody`). `parameters.connection` sets the connection banner.
- Handlers go in `parameters.msw.handlers` as NAMED groups (`lunora`, `gateway`, `stream`, `apiKeys`, `uploads`…); a
  story replaces a group by name. One `lunoraHandlers(...)` per story: spread the shared sets first, the story's own
  after (later wins). Shared sets: `fixtures/user.ts` (preferences, settings, admin flag, paid access, relay flags via `relayFlags` — never `featureFlags` — following the
  persona; the settings rows are STATEFUL), `fixtures/shell.ts` (header chrome), `fixtures/chat.ts` (threads,
  messages, everything a thread page reads), `fixtures/models.ts` (the gateway's `/v1/models`), `fixtures/gateway.ts`
  (`/v1/chat`, `/v1/stream`), `fixtures/uploads.ts` (TUS), `fixtures/api-keys.ts`. A new domain gets its own
  `fixtures/<domain>.ts` exporting `<domain>Fixtures(options)`; dates come from `clock.ts` (`ago(2 * DAY)`).
- A missing fixture answers `NOT_FOUND` and logs `[storybook] no Lunora fixture for "<path>"`; an unmocked request
  logs an MSW warning. Read the console: a story is done when neither appears.
- **Persona** (`session.ts`): `pro`, `free`, `guest`, `admin`, `org-member`, `signed-out`, from the toolbar or
  `parameters.persona`. A loader waits until better-auth's session holds it (`settleSession`).
- A `play` that edits must wait for the data the edit builds on: `await lunoraAnswered(api.x.y.fn)`. axe runs after
  the mock backend has gone quiet (`lunoraIdle`), so it sees the page with its data.
  Lunora answers do not cover better-auth's session read: wait for the control to be enabled (a save needs the account).
- A read that a click opens queues behind the page's others (three at a time, a poll each) and can take over 5 s to go out: `await lunoraAnswered(...)`
  it too, before a `find…`.
- Click a button that starts disabled through `await pressable(canvas, name)` (`play.ts`): `lunoraAnswered` marks the
  answer before the page has rendered it, and a disabled button has `pointer-events: none`, so the click throws.
- After `lunoraAnswered`, find what the page shows by role and name, never the first match of a broad query. A fade
  (a toast) holds `opacity: 0` until the browser draws frames: `await transitionsEnded(element)` (`play.ts`), then
  `toBeVisible()`. An alert dialog fades in with a CSS animation, which that does not see: `await animationsEnded(dialog)`.
  A closing dialog, alert dialog or menu stays mounted through its exit animation, and a `waitFor`'s 1 s does not cover it on a loaded runner:
  take the popup before the press that closes it, `await exitAnimationEnded(popup)`, then check it is gone. A bottom sheet (the vaul drawer: a phone's dialog) is marked `data-state="closed"`, not `data-closed`, so wait for
  that and then for `sheet.getAnimations()` (`responsive-dialog.stories.tsx`). `lunoraIdle` waits on Lunora calls only, so a play reading a better-auth list waits for its content.
- A card's title is drawn with its loading skeleton, and its rows a render after the answer: `findByRole` for the control the story asks for, never a `getByRole` after waiting for the title.
- Stories share `localStorage`: a draft one story leaves in a chat comes back in the next, with a chunk `lunoraIdle` does not see. A play that
  empties the message box first waits until `useBoundDraftStore` (`composer-drafts.ts`) holds the chat.
- A story of a page on a phone: `...PHONE` and `await expectInPage(element)` for its main actions (`play.ts`).
- The clock is pinned to `STORY_NOW` (5 Nov 2026, 12:00 UTC); `parameters.now` moves it.
- Server-only modules are swapped by `.storybook/vite.config.ts` (`@tanstack/react-start`, `lib/auth/server-functions`,
  `lib/posthog/client-state`, `next-themes` → `.storybook/mocks/`). Add one there when a story pulls in Start's server
  entry (symptom: `Could not resolve '#tanstack-router-entry'`, every story failing at once).

## WRITING STORIES

- CSF 3, next to the component (`foo.stories.tsx`), `satisfies Meta<typeof Foo>`. Titles by area: `UI/…`, `Chat/…`,
  `Settings/…`, `Auth/…`, `Pages/…`. One story per state that looks or behaves differently: default, empty, loading,
  error, long content, disabled, each persona that changes it. A `play` asserts the state is what the name says.
- Query by role and accessible name (`findByRole("button", { name: … })`); a missing name is an a11y bug to fix.

## PAGES

- `pages/*.stories.tsx`, not next to the route: the router generator would read a story in `src/routes` as a route.
- `StoryPage` (`page.tsx`) mounts the REAL routes as a chain of levels at a URL: `{ path: "chat/$threadId", route:
ThreadRoute }`, `{ id: "(chat)", route: ChatLayoutRoute }` for a pathless group. Their component, search validation
  and loader run, with the story's clients in the router context; `beforeLoad` guards do not.

## A11Y

- `a11y.test: "error"` is global: an axe violation fails the story in CI, in light, dark + violet, a 390 px phone and
  RTL (four Vitest projects, `vitest.storybook.config.ts`). Fix small ones (a missing `aria-label`); otherwise mark
  the story `a11y: { test: "todo" }` with a comment naming the rule and an issue (#546 `text-primary`, #547 sidebar,
  #548 chat) — never relax the global setting.
- `tags: ["!test"]` drops a story from every Vitest project (it stays in Storybook) and the runner has no per-id
  list, so any story can carry it: it is a temporary quarantine, not a way to settle a flaky `play`. Only one
  carries it, for #1189: `documents` › PhoneTreePickClosesAndRestoresFocus. Another one
  needs the owner's say-so, a comment naming its open issue, and a row in this list; remove it with the fix. A flaky axe
  check alone gets `a11y: { test: "todo" }`.

## GOTCHAS

- Run `pnpm build:packages` in a fresh checkout first: stories import `@neore/ai`, whose `dist` is gitignored.
- Vite re-optimizing mid-run ("dependencies optimized: <name>" then "reloading") fails every test in flight. The crawl
  (`optimizeDeps.entries`) misses packages reached only through a lazy import: add `<name>` to `optimizeDeps.include`
  in `.storybook/vite.config.ts`. On a warm cache a new story can trigger it once; run again.
- The dev server compiles a module when it is first asked for, so a lazy chunk over a big graph (the phone's menu, `phone-menu.tsx`) took
  22 s on a loaded machine: the tap was right and no sheet was drawn within any wait. Such a chunk goes in `server.warmup.clientFiles`
  in `.storybook/vite.config.ts`; a story that asks for one cold has no wait that fits.
- New UI strings need `pnpm --filter @neore/web run translate:extract` and `translate:compile`.
- `.storybook/public/mockServiceWorker.js` must be the installed `msw`'s worker (`mock-service-worker.guard.test.ts`);
  msw 3 has no postinstall. After an msw bump: `pnpm --filter @neore/web exec msw init` (no path: it writes every
  `package.json#msw.workerDirectory`, no prompt).
- Timing a page in a built Storybook: turn `features.highlight` off first. That tool reads the style of every element after each change.
