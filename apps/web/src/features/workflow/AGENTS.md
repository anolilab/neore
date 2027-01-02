# WORKFLOW EDITOR — AGENT NOTES

How the editor saves and takes in a workflow.

## SAVING

- **One path.** `utils/sync-engine.ts` (`SyncEngine`, no React) is the only writer: autosave, the Save button, Ctrl+S, Run (`flush()`, which says whether everything got there), leaving the page and opening another workflow (`dispose()`, which sends from a copy of the canvas taken before the next workflow overwrites it, after any save still on its way). `hooks/use-workflow-sync.ts` binds it. A second save path brings back lost updates and saves that run against the wrong workflow.
- **A closed engine never reads the canvas.** The store is one object for every workflow; after `dispose()` it belongs to the next one. The loop and the retry timer stop, and the last save goes from the copy.
- **A failed save is tried again** after 1 s, 2 s, … up to 30 s; `phase` says so (`stores/sync-store.ts`, shown by `SaveButton`). Codes no retry mends (`FORBIDDEN`, `NOT_FOUND`, `PAYLOAD_TOO_LARGE`, `UNAUTHORIZED`) stop it. Run waits for `flush()` and does not start on a graph that is not saved.
- **A tab with unsaved changes takes nothing in yet**; a clean one loads what arrived (`receive`). The last graph left out is looked at again once the canvas is clean (after a save, or after typing and undoing), except one that equals what this tab saved lately, which is an old echo. A template, a generated workflow or an import is `importContent`, an edit, never `loadContent`, which clears the unsaved mark; it says it replaced the canvas and offers Undo, and is dropped if another workflow was opened meanwhile (`onSameWorkflow`).
- **Autosave paces itself** (`minIntervalMs`, 4 s; a free account has 20 `projects/update` a minute) and obeys the wait a `TOO_MANY_REQUESTS` names (`limited`). A flush is not paced. Offline nothing is sent (`offline`: a call made then is parked, and the page would say "saving" for ever). Every `FlushResult` failure names its reason, and Run's message must not say "tried again" unless it is.
- **A workflow that is left keeps its unsaved canvas** in `leftSaves`, per project, and retries until it gets there (only an answer no try mends ends it, and says so). Nothing goes out offline. A workflow opened again takes that canvas back (`start`) and waits for a request of it that is already out, so an old copy cannot arrive after newer work.
- **The engine starts from the graph the canvas was loaded from** (`useWorkflow`'s `loaded`), then is told what the query holds now. The browser's close warning is held while anything is unsaved, not in the desktop app (its window would not quit).

## TESTS

- `utils/sync-test-kit.ts`: a fake server and editors in front of it (`freshStore()` for a second copy of the store).
