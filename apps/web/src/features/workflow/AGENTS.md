# WORKFLOW EDITOR — AGENT NOTES

How the editor saves and takes in a workflow. The server's side is `backend/lunora/workflow/AGENTS.md` ("Saving the graph").

## SAVING

- **One path.** `utils/sync-engine.ts` (`SyncEngine`, no React) is the only writer: autosave, the Save button, Ctrl+S, Run (`flush()`, which says whether everything got there and why not), leaving the page and opening another workflow (`dispose()`, which keeps a copy of the canvas taken before the next workflow overwrites it). `hooks/use-workflow-sync.ts` binds it. A second save path brings back lost updates and saves that run against the wrong workflow.
- **The base is what the server has; unsaved work is `diffGraphs(base, canvas)`.** Nothing is tracked per edit, so a drag costs nothing. `getContent()` hands back the same objects for steps that did not change and `sameStep` remembers each pair, so a save reads only the steps that changed. Keep both, and never deep-compare the whole graph on a pointer move. Steps on the canvas carry no `rev` (`useWorkflow` strips them), so a duplicate or a paste never names its original's.
- **An arrival is merged three ways** (`reconcile`, pure, `utils/graph-sync.ts`), never loaded: a step is changed remotely when its `rev` is newer than the base's (links are signed anew on every read, so content cannot say; `alike` ignores the signature where two versions are compared). It is written with `applyRemote`, which touches only the steps named and is not an edit. While a save is on its way, arrivals wait for its answer. A member of a group that leaves the canvas keeps the place it is drawn at.
- **A step changed on both sides is a `Conflict`**, held out of every save until `resolve(id, "mine" | "theirs")`; the canvas keeps the person's version (a step they removed is shown again as theirs), with its wires. A refusal in the save's answer takes the same road. What waits for a choice is kept per account and workflow on this device (`utils/held-draft.ts`, dropped at sign-out with the composer drafts) and offered again by `restoreHeld` when the workflow is opened.
- **The view** (position and zoom) goes with a patch that has other changes, when it differs from the server's; it is never taken from an arrival. It alone does not start a save.
- **A failed save is tried again** after 1 s, 2 s, … up to 30 s (`phase` says so; shown by `SaveButton`). Codes no retry mends (`FORBIDDEN`, `NOT_FOUND`, `PAYLOAD_TOO_LARGE`, `UNAUTHORIZED`) stop it. A save is at most 1000 changes of a kind and 600,000 characters, so an import or "delete all" goes as several.
- **Autosave paces itself** (`minIntervalMs`, 4 s; a free account has 20 `projects/update` a minute) and obeys the wait a `TOO_MANY_REQUESTS` names (`limited`). A flush is not paced. Offline nothing is sent (`offline`: a call made then is parked, and the page would say "saving" for ever). Run's message must not say "tried again" unless it is.
- **A workflow that is left goes on saving from its frozen copy** (`utils/left-save.ts`), per project, until it gets there; only an answer no try mends ends it, and says so. Opening the workflow again takes its canvas, base and held steps back (`start`) and the server's graph is merged into them, so an old copy cannot arrive after newer work.
- **The engine starts from the graph the canvas was loaded from** (`useWorkflow`'s `loaded`), then is told what the query holds. The browser's close warning is held while anything is unsaved, not in the desktop app (its window would not quit). A template, a generated workflow or an import is `importContent` (an edit, never `loadContent`), says it replaced the canvas, offers Undo, and is dropped if another workflow was opened meanwhile (`onSameWorkflow`).

## UNDO

- **An undo step is only what the person's own edit changed** (`history-store.ts`: `changes`, each item with its version before and after). The baseline is reset whenever something arrives from elsewhere, so the difference at commit is the person's own. Undo and redo put an item back only where the canvas still has it as the step left it; otherwise it stays, and `useHistoryActions` says how many were left. Never restore a whole earlier graph.

## TESTS

- `utils/sync-test-kit.ts`: a fake server running the real `mergePatch` and editors in front of it (`freshStore()` for a second one). `sync-engine.random.test.ts` is the seeded two-editor run: it must end with equal graphs and no missing edit without a shown conflict.
