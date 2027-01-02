# WORKFLOW — AGENT NOTES

A person's graph of steps, run durably: media and model steps, agent, code, question, wait and branch steps, typed inputs and
results. Not to be confused with `lunora/workflows.ts`, the three internal platform workflows (export, deletion, import).

## WHERE

- `graph.ts` (pure): what a graph may be, what a step sees, the steps that need no worker. `engine.ts`: the rows and their
  transitions. `run-step.ts`: the job of one step. `executor.ts`: what each worker step does. `launch.ts`: every check before a run.
- Shapes shared with the editor, the API and the CLI are pure files exported from `backend/package.json`: `predicates.ts`,
  `value-schema.ts`, `agent-step-shape.ts`, `wait-shape.ts`, `limits.ts`, `group-shape.ts`. They import nothing that reads a database.

## GROUPS

- A step's `parentId` and a group's size (`style`, `width`, `height`) are canvas fields, kept on a save (`vWorkflowNode`) and cleaned, never trusted, wherever a graph enters
  the editor (`group-shape.ts`: a parent before its members, none that names no group or leads back to itself). A run never reads them (`runGraphOf`).
- The columns (`projects.workflowContent`, `workflowVersions.content`) stay as declared: the drift gate counts a new optional key in an object column as breaking, and
  `defineMigration` does not reach `.global()`. Both keep an undeclared key (`groups.test.ts` pins it).

## SAVING THE GRAPH

- **One writer: `write-graph.ts#writeGraph`** (`saveWorkflowPatch` sends what changed and the revision it started from; `updateWorkflowContent` sends a whole graph, for tabs opened before patches). `write-graph.guard.test.ts` names the files that may name the column. A new one goes through `writeGraph`, or moves `workflowRevision` itself (an erasure does).
- **Merge by `rev`** (`graph-patch.ts`, pure): a step's `rev` is the revision at which its content last changed, stamped by the server (a move keeps it; a copy, a version and a run's graph carry none). A step put or removed against a newer `rev` is refused for that step, with the step as it stands; the rest of the save is taken. A step put just as it is stored is done, so a resend changes nothing; a step named twice counts once, and a save names at most `MAX_PATCH_ITEMS` of a kind. A step's `rev` above the save's `baseRevision` is refused as a whole (BAD_REQUEST). A client more than `MAX_PATCH_LAG` revisions back, or ahead, gets `behind`. A put with a `rev` of a step that is gone is `removed`; one with none adds a step, so send `rev: 0` for a step loaded with none. Limit: an add sent again after another tab removed the step brings it back, since no history tells the resend from a new step.
- **Where a step is** is not its content: a put keeps the stored place unless it names another `parentId` (then its place, relative to the new group); only `moveNodes` moves, each with the `parentId` it was made under (a mismatch is refused). Groups are settled first, each after the group it goes into: a put into a group that is gone, is none, or is inside the step (a loop) is refused (`group`); a group still there as stored takes it, whatever became of the put of the group itself (its place is relative to the group, which is right). A removed group, or one put as another kind of step, leaves its members where they are drawn (absolute place, a new `rev`; the whole-graph save does the same). A refused step is answered as it is in the saved graph. Groups are put in order once per save, after every put: never per step.
- **What a tab reads:** `getWorkflow` leaves `rev` and `workflowRevision` out unless asked (`withRevisions`), so a tab that sends whole graphs gets back what it sent (`use-workflow-sync.test.ts`), and the public view and a run's graph have none.
- **`projects` is `.global()`: no transaction from the read to the write.** `patchProjectGraphIf` writes only while `workflowRevision` is the one read (`maxAttempts: 1`); a miss reads and merges again, `MAX_SAVE_ROUNDS` times, then `CONFLICT`; a commit inside `patchIf` itself throws `occ` with `maxAttempts: 1`, which the write turns into a miss. The row is read and written past the policy (`systemDb`) after the owner is proved on the primary row. Files are counted on the open database (`systemDb`) and read a batch at a time, so ten swapped pictures cost 47 statements, not 85. Every change of a file's count is conditional on the count it read (`changeRefcount`, read again and tried `REFCOUNT_ATTEMPTS` times): one that cannot be added fails the save, one that cannot be released leaves the count too high. A file the save newly names is counted before the write and one it drops released after it, and a lost round gives its count back: a failure leaves a file counted too long, never one in use uncounted. `rev` is declared in `vWorkflowNode`, not on the column (the drift gate counts a key there as breaking); the column keeps it.
- **Files a graph names** are counted before the row that names them is written and released after it is gone or changed (`createProject`, a gallery copy, a save, `deleteProject`, the erasure step). **The row remembers what it counted** (`projects.workflowCountedFiles`, at most `MAX_COUNTED_FILES`, written in the same guarded write as the graph; a save that would count more is refused): a save counts what the graph names, the owner may use and the list lacks, and releases only what the list holds and the graph no longer names, reading no grant to release. A row from before the list reads as empty: it releases nothing, and its saves count the files it names, `CARRIED_FILES_PER_SAVE` of the already named ones at a time (too high, never too low). A copy counts for its own owner and takes no list; `forViewer` hides it from members. A delete or an erasure empties the graph and the list in a write guarded on its revision and releases what that write found, so a step run twice releases once. Versions and a run's graph are not counted. Reasoning and limits: `docs/agents/backend-lunora.md#file-counts-are-never-too-low`.

## THE ENGINE

- **A run is rows, never a loop.** `workflowExecutions` is the run over the graph as it was at its start; `nodeExecutions` is one row a
  step. `advanceRun` settles what needs no job in one pass in graph order and is safe to call again.
- **A step's row is claimed once** (`claimStep`: `ready` to `running`, a fresh `claimId`), and only that claim finishes it. That is
  what makes a paid step safe under redelivery. **Never put a step back to `ready` after its claim**: it may have paid. The sweep
  fails a `running` step past `STEP_DEADLINE_MS`; only a `ready` one is sent again.
- **Charge in the claim's transaction**, key a media charge on the run and the step (`mediaRequestId`, `videoRequestId`), and give a
  charge back only through `finishStep`'s `refund`, which the finishing transition makes once.
- **An enqueue may fail; the write before it must not.** `sendStep` swallows a failed send and the sweep covers it.
- Wakes: a new `dueAt` calls `noteShardDue`. `sweepRuns` runs on the shard's minute tick and in housekeeping, and answers the next `dueAt`.
- A failed step ends the run; running steps finish and keep their results. A cancel stays `cancelling` until they have.
- A pause holds steps `ready` (`claimStep`); its end sends them (`releaseHeldSteps`, a stage of `chat/pause-release.ts`).
- **The time a step waits does not count against the run's 7 days** (`beginWait` moves `deadlineAt`).
- Bounds that hold a transaction and an answer together: `MAX_RUN_NODES` steps, `MAX_OUTPUT_BYTES` a step's result, `MAX_RESULT_BYTES` the
  run's, `LISTED_OUTPUT_BYTES` one list of steps (a result past it is read with `getStepOutput`). Raise none without the others.

## WHAT A STEP SEES

- `contextOf`: the results of the steps before it, the wired ones last, so `getLastOutput` never depends on which step finished first.
- Results are stored with `storage:` references and signed again on every read. A step that hands on a URL puts it under a URL field name
  (`{ imageUrl }`), never as a bare string, or the next step reads an expired link.

## NO TEXT IS RUN AS CODE IN THE WORKER

- A branch is a rule (`evaluatePredicate`), a placeholder is looked up (`fillPlaceholders`), and a code step runs in its own sandbox
  (`code-step.ts`). `code-step.test.ts` fails on a `new Function` or `eval` anywhere in this folder.

## UNATTENDED STEPS

- An agent step gets reading tools only (`readOnlyTools`), narrowed by its own list, decided before any text is read. A new entry in
  `AGENT_STEP_TOOLS` must also be in `BUILTIN_TOOLS_SAFE_TO_REPEAT`, or the run never offers it.
- Results of earlier steps, and the inputs of a webhook or event run (`untrustedInputs`, which a run repeated from one keeps), are wrapped
  as `<step_result>` data.
- Membership of the run's organization is read again at every claim; its models, permission cap and thread mode apply through
  `runHeadlessAgent`, and the cap decides a code step (`organizationAllowsUnattendedRuns`).

## QUESTIONS

- Answered by the run's owner alone, never through an impersonated session, first answer wins (`answerStep`). The notice names neither the
  question nor the workflow.

## PUBLISHED WORKFLOWS

- A gallery card and the publish dialog name a published workflow by its id (`getPublishedWorkflow`, page `/workflow/published/<id>`), so no share
  token is in a public list and the address survives an unpublish. `getPublicWorkflow` and `/workflow/shared/<token>` stay for old links: a new
  publish makes a new token, and the old one reads nothing. Both reads share `publishedOwnerOf` and `publishedWorkflowView`, the one gate and projection.

## STARTING A RUN

- Every way in goes through `launchRun` (or `repeatRun`): the web, the API and the CLI with a session's account, a trigger with
  `resolveAccountWithoutSession`. A run with no person at it tells its owner how it ended (`tellOwner`),
  and the end counts toward its trigger's failure streak (`settleWorkflowRun`).
- `MAX_ACTIVE_RUNS` open runs a person, waiting ones included; a further one is `pending` and starts when one ends (`startNextRun`).
  `isLimitFull` holds an agent step or one with a full shared limit (`workflowPools`), before it is charged.
- A repeated run is a NEW run seeded with kept steps; a finished run is never changed.

## GALLERY

- `browseGallery` reads one page through the database's own order and cursor, never the whole gallery. An unset count sorts as zero:
  the rows above zero come first, the rest follow in tie order (cursor prefix `0:`); a cursor it did not hand out gives an empty page.
  `gallery.test.ts` compares every sort and category with sorting everything in memory and fails on a plan that sorts the whole
  gallery; `by_public*` on `projects` exist for that. The counted sorts still sort one run of equal counts at a time.

## DATA

- Erased and exported by `gdpr.ts` and `export.ts`. `nodeExecutions` has no client policy: a procedure checks the run's owner, then reads
  the steps with `systemDb`.
