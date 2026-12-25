# Check first (recurring tasks)

The reasoning behind the rules in `backend/lunora/tasks/AGENTS.md`. Code: `backend/lunora/tasks/precheck.ts` (the look and its end),
`check-state.ts` (what the row holds), the shared part in `backend/lunora/lib/check-first.ts`. Read
[triggers-check-first.md](triggers-check-first.md) first: what a look is, the model gate, unreadable sources and thread cursors are the same
code, and every rule there holds here. This file says what is different, and why.

## Where the look happens

- **The sweep only marks a look.** `checkDueTasks` is a mutation, and a page is an outbound call. For a due task that could start it writes
  `precheckLook` (a token and the slot) and queues `lookTaskSlot`. The task's status, `activeCycle` and `updatedAt` do not move: a look that
  dies leaves no `queued` task behind, and the stale-round check never reads a look as a run's sign of life.
- **`finishTaskLook` decides, once.** It takes the look by its token, so a second delivery, a retry whose first try committed and a look that was
  replaced change nothing. In one transaction it either records the skip or queues the cycle with what the look saw (`precheckGiven`).
- **It judges the task again.** The look took time: the task may have been started by hand (`still_running`), paused (`paused`), sent to review,
  blocked by a dependency that started again (`blocked`), edited (`check_edited`: the revision moved) or deleted. An edit of the schedule, or
  removing the check, drops the look without a record: its slot is no longer the task's.
- **One look at a time.** A slot that comes up while a look is under way is skipped as `still_running`. A look that never reported stops counting
  after `PRECHECK_IN_FLIGHT_HORIZON_MS`.
- **The job runs once** (`enqueueJob`'s `once`), because a look may pay for a model call. A job that died ends its slot as `check_failed`
  through `lapseTaskLook`. The cursors stay, so nothing is lost: the next slot sees the same change.
- **A task whose round would be refused is not looked at** (its owner left the organization, or the account may have no tasks). Its round starts, and
  `claimRound` refuses it with the reason, as without a check. Otherwise a quiet page would keep a dead schedule alive for good.

## The cursor

- **The claim of a routine is the task's own state here.** A routine's runs can overlap, so its cursors need a holder and a settlement of their own.
  A task has one cycle at a time, so `precheckGiven` on the row is the hold: there while the work that was given the change goes on, and gone
  with it. `precheckState.inFlight` is not used.
- **It commits in the write that marks the task done** (`committedCheck` in `completeRound`, and in `reviewTask` on an approval). There is no
  settlement to lose and none to retry: either the task is done and its cursor moved, or neither happened. If you add a way to finish a task, spread
  `committedCheck` into its patch.
- **Every other end releases it** (`RELEASED_CHECK`): an error, a refused round, a stale round, a cancel, a rejection, an account being erased.
  `failedTaskPatch` carries it. The next slot finds the same change.
- **A review keeps it.** The work is not over: an approval commits, a retry is given the same change, a rejection releases. An edit of what the task
  asks for, or of its sources, releases it too: the change was read for another task.
- **An edit moves the revision** (`editedCheck`) when the title, instructions, criteria, goal, skill, model, project or sources change, and drops the
  model's verdicts. The verdict is also about the whole purpose (`lookPurpose`: skill, goal, rule files and team notes included), so an edited skill is
  judged afresh without an edit of the task.

## What a run is told

- **Every round is told**, repairs and retries included: a round in a new thread has no other way to know what changed. The text is kept on the
  row for as long as the work goes on, at most three parts of about 2,000 characters.
- **A chat is asked about again before each round** (`givenInput`), as a routine's run does. Text that can no longer be read leaves the row at once with
  its cursor (`dropGivenSources`). If that write fails, the round fails: it must not commit what it never read.
- **It is never sent to a client, exported or logged.** `withoutCheckState` in `tasks/gdpr.ts` drops it, and `finishTaskLook` takes it as a
  `v.sensitive` argument, so the request log keeps none of it. A new reader of a whole task row must drop it too.
- **A quoted chat stays with its owner.** A run that quotes one is not added to a kept chat others can open (`resolveRunPlace`: shared with people or
  an organization, not only by public link). It starts a new chat, `thread_shared`.

## No shell

- A routine runs without tools, or with the bot's computer, and check first is refused with the latter. A task's run has the owner's tools, so the
  rule has two halves: a **coding agent** is refused at save, and `getTaskRunLimits` **withholds** the tools that run commands
  (`WITHHELD_WHEN_CHECKING`: shell, files, `codeExecution`, which shares the shell's sandbox, and the coding-agent tool) from every run of a task that
  checks first. Runs read it by `chainSource`, so sub-agents and resumed children are held to it. A new tool that runs commands joins that list.
- It holds for the task, not only for a run that was given a change: a kept chat holds the text of earlier ones. For the same reason it outlives the
  check: `precheckThreadId` names the kept chat a check's text was written into, and runs that go on in that chat stay without those tools.

## What it does not do

- Only a slot looks. "Run", a retry, a repair round and a start by a finished dependency do not, and none of them moves a cursor by itself.
- A task that waits for its dependencies at its slot is `blocked`, as without a check. It is not looked at, and it runs when they finish.
- A skip is not progress: tasks that depend on this one stay as they are, and `stuckCheckAt` is not touched.
- **The assistant's follow-ups cannot set a check** (`scheduleFollowUp`). Its approval card shows a prompt and a schedule. A check would add addresses that
  are fetched at every slot, picked by a model from what it read, and the card would have to show them. The person adds one in the form.
- Suggested tasks and the phone app create no task with a check: the first carries only a prompt and a schedule, and the phone app has no task screens.
- The task cannot check the chat its own runs are added to: its own reply would be the change at every slot. Refused at save.
