# WORKFLOW EDITOR — AGENT NOTES

How the editor saves and takes in a workflow.

## SAVING

- **One path.** `utils/sync-engine.ts` (`SyncEngine`, no React) is the only writer: autosave, the Save button, Ctrl+S, Run (`flush()`, which says whether everything got there), leaving the page and opening another workflow (`dispose()`, which sends from a copy of the canvas taken before the next workflow overwrites it, after any save still on its way). `hooks/use-workflow-sync.ts` binds it. A second save path brings back lost updates and saves that run against the wrong workflow.
- **A closed engine never reads the canvas.** The store is one object for every workflow; after `dispose()` it belongs to the next one. The loop and the retry timer stop, and the last save goes from the copy.
- **A failed save is tried again** after 1 s, 2 s, … up to 30 s; `phase` says so (`stores/sync-store.ts`, shown by `SaveButton`). Codes no retry mends (`FORBIDDEN`, `NOT_FOUND`, `PAYLOAD_TOO_LARGE`, `UNAUTHORIZED`) stop it. Run waits for `flush()` and does not start on a graph that is not saved.
- **A tab with unsaved changes takes nothing in**; a clean one loads what arrived (`receive`). A template or a generated workflow is `importContent`, an edit, never `loadContent`, which clears the unsaved mark.

## TESTS

- `utils/sync-test-kit.ts`: a fake server and editors in front of it (`freshStore()` for a second copy of the store).
