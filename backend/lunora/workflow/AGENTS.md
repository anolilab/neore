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
