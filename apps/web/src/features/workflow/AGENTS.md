# WORKFLOW EDITOR — AGENT NOTES

How the editor saves and takes in a workflow. The server's side is `backend/lunora/workflow/AGENTS.md` ("Saving the graph").

## SAVING

- **One path.** `utils/sync-engine.ts` (`SyncEngine`, no React) is the only writer: autosave, the Save button, Ctrl+S, Run (`flush()`, which says whether everything got there), leaving the page and opening another workflow (`dispose()`, which sends from a copy of the canvas taken before it is overwritten). `hooks/use-workflow-sync.ts` binds it. A second save path, or a `loadContent` of what came from the server, brings back lost updates.
- **The base is what the server has; unsaved work is `diffGraphs(base, canvas)`.** Nothing is tracked per edit, so a drag costs nothing. `getContent()` hands back the same objects for steps that did not change and `sameStep` remembers each pair, so a save reads only the steps that changed. Keep both, and never deep-compare the whole graph on a pointer move.
- **Steps on the canvas carry no `rev`.** The base does (`useWorkflow` strips them on load), so a duplicate or a paste never names its original's.
- **An arrival is merged three ways** (`reconcile`, pure, `utils/graph-sync.ts`), never loaded: a step is changed remotely when its `rev` is newer than the base's (links are signed anew on every read, so content cannot say). It is written with `applyRemote`, which touches only the steps named and is not an edit (`isDirty` stays as it was). While a save is on its way, arrivals wait for its answer.
- **A step changed on both sides is a `Conflict`**, held out of every save until `resolve(id, "mine" | "theirs")`; the canvas keeps the person's version (a step they removed is shown again as theirs). A refusal in the save's answer takes the same road. Wires the server kept are not deleted.
- **A failed save is tried again** after 1 s, 2 s, … up to 30 s; `phase` says so. Codes no retry mends (`FORBIDDEN`, `NOT_FOUND`, `PAYLOAD_TOO_LARGE`, `UNAUTHORIZED`) stop it. A save is at most 1000 changes of a kind and 600,000 characters, so an import or "delete all" goes as several.
- **`workflowPatchSave`** (PostHog) picks patches for a tab when it opens a workflow; off, the tab saves whole graphs through the same engine (`mode: "whole"`), which also gets the retry. Tabs before this change always do; what they do to a new tab is what two such tabs always did. Patches carry no viewport, so the view is saved only by whole-graph tabs.

## TESTS

- `utils/sync-test-kit.ts`: a fake server running the real `mergePatch`/`replaceGraph` and editors in front of it (`freshStore()` for a second one). `sync-engine.random.test.ts` is the seeded two-editor run: it must end with equal graphs and no missing edit without a shown conflict.
