# LOCAL MODELS — AGENT NOTES

## INVARIANTS

- **Local models (Ollama / LM Studio)** — custom endpoint `type: "local-browser"`:
  the BROWSER calls the loopback server directly (`apps/web/src/features/local-models`),
  then persists text only via `chat.local_models.saveLocalTurn` (no tools,
  `provider: "local-browser"`, not billed). The server's token counts and the
  times measured here are the browser's claim: they live in
  `providerMetadata.neore.usage` for the stats line, never in the row's `usage`,
  which the usage rollups and compaction read. The server never fetches it and
  `resolveRunModel` refuses it (`local-endpoint`). Regenerate and edit branch to
  the browser in `chat-context.tsx` when the current model is local, and
  `saveLocalTurn({ branch })` saves them as siblings — a regenerate needs
  `failPendingSteps: true` on the reply, or it chains UNDER the old reply
  instead of beside it. **Three lists must agree:** `LOCAL_ENDPOINT_HOSTS`
  (`@neore/ai/models`), `LOCAL_MODEL_CONNECT_SOURCES` in the web CSP, and the
  loopback-only validator — widen one alone and saves succeed that the browser
  then blocks, or the CSP opens the LAN. Safari cannot use it (WebKit upgrades
  `http://localhost` from https pages); Chromium and Firefox exempt loopback.
  The Electron desktop shell is Chromium, so the Safari mixed-content check
  (`isSafariUserAgent`) is skipped inside it (`isNativeShell()`).
- **Images** — only `runLocalTurn` decides: `readLocalModelFacts` asks Ollama (`/api/show`), LM Studio (`/api/v0/models`)
  and llama.cpp (`/props`), through parsers in `@neore/ai/models` (`local-server.ts`). Known "no" refuses the send before
  anything leaves the browser; unknown sends the prompt's images but keeps earlier ones out, since a server that takes no
  images may refuse the whole request. Images go as `data:` URLs (`local-images.ts`; anything but JPEG and PNG is
  converted, llama.cpp reads no WebP). A file left out leaves a note in the text, never silence. `saveLocalTurn` takes the
  uploaded `fileIds`; a regenerate and an edit name none, the backend keeps the prompt's own.
- **Causes** — `localRefusalOf` (`@neore/ai/models`, shared with the desktop) reads a server's status and words; its patterns
  come from real answers of Ollama and llama.cpp, so check a new one against a server. Ollama ends a prompt that fills the
  window with a normal 200 and no text: a reply with no text is `empty`, never `complete`.
- **Servers on the network** — the desktop app offers them as `local-browser` endpoints at `http://127.0.0.1:<port>/s/<id>/v1`
  (`network-servers.ts`), so no list of hosts grows. Compare saved endpoints with `endpointKey`, never by URL: the port can
  change. A wait comes inside the stream (`neoreWait`) and restarts the idle clock and the reply's own time.
- **Small jobs** (titles, commit text) — `userSettings.backgroundModel`; a button that asks for a text is `useLocalModelAnswer` + `LocalModelButton`; `askSmallJob` retries once for an empty answer and once without
  the one optional field a server refuses by name, nothing else. The backend decides whether a chat needs a title
  (`getLocalTitleNeed`) and never lets a cloud model write it while the setting is on, reachable or not; do not add a fallback. On a
  network server they use `/b/` instead of `/s/`, which puts them behind the chats.
- User docs: `docs/local-models.mdx`.
