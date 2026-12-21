# Coding eval set

A runner-neutral set of coding tasks: three small fixture repositories (TypeScript, Python, Rust), 20 shared tasks on them
and 16 tagged ones, 36 in all. A task is a folder; any runner that can copy a folder and run a script can use it. The runner
for the desktop's host channel is `apps/desktop/src/acp/eval/`.

```text
evals/coding/
├── lib.mjs              # helpers the Node checks import (`load()`, `pass()`)
├── rust.mjs             # `rustCheck()`: what the ten Rust checks share
├── repos/<repo>/        # the fixture repositories: no dependencies, no network, nothing installed
│   ├── ts-tasks/        #   Node strips the types: `node --test`
│   ├── py-inventory/    #   standard library only: `python3 -m unittest discover -s tests`
│   └── rs-textkit/      #   no crates: `cargo test --offline`
└── tasks/<id>/
    ├── task.json        # id, repo, prompts (all sent in ONE session, in order), tags, check, timeoutMs
    ├── check.{mjs,py}   # decides success; offline and deterministic; run by Node or Python, never a shell
    ├── hidden.rs        # a Rust task: the hidden tests the check copies to tests/hidden.rs (never in the agent's copy)
    ├── setup/           # optional: copied over the repository before the agent starts
    └── solution/        # the reference answer: copied over the working copy to prove the check can pass
```

The agent's working copy holds the repository and `setup/` only: the check and the reference answer stay in the task folder.
A check reads the working copy from `EVAL_WORKDIR`. The Rust checks (`rustCheck()` in `rust.mjs`) copy the task's `hidden.rs` to `tests/hidden.rs` of
the working copy and run `cargo test --offline`.

**Platforms.** The runner starts a check with the `node` that runs it, or with Python (`python3`, and `python` on Windows); no check needs
a shell, so every check runs on Linux, macOS and Windows (`eval:acp:verify`). **Agent runs do not:** the desktop starts no coding agent on
Windows yet, so `eval:acp` refuses there until the first-party agent's Windows start is wired into the runner (a later step, the S1 eval).
A baseline file records the `platform` it was made on. A Rust check is `rustCheck(import.meta.url)` (`rust.mjs`) over the task's `hidden.rs`.
Fixture files keep LF line endings on every platform (`.gitattributes`), so a Windows checkout changes nothing a check depends on.

## What makes a check pass

A check passes when it exits 0 AND its last line is `EVAL-CHECK-PASSED <nonce>`. The runner makes the nonce for each run and gives
it to the check alone; the check reads it and takes it out of its environment before it loads any code of the agent's. So code that
ends its process with exit 0 (`process.exit(0)`, `os._exit(0)`, `std::process::exit(0)`) does not pass, and the Rust checks also
need the test run's summary line (`test result: ok. N passed`), which a test binary that exits early never prints.
`pnpm --filter @neore/desktop eval:acp:verify` proves it for one cheat in each language.

A check that cannot run at all (exit 127, a missing interpreter, the macOS developer-tools stub) is not the agent's failure: the
run is recorded with a `checkError`, left out of every statistic, counted in `unstartedRuns`, and the file is not complete. The
eval asks each toolchain (`python3 --version`, or `python` on Windows, and `cargo --version`) for the selected tasks before the first run, and refuses to
start when one does not run.

Residual cheats, left open on purpose: code that runs inside the check's own interpreter can still reach the check's state (a
Python module can read `__main__`), and a Rust program can print the summary line itself and then exit. Both take deliberate
effort, not a stray `exit(0)`; closing them needs the agent's code to run in a process of its own.

The two long-running tasks (`s4b-ts-slow-generate`, `s4b-rs-background-test`) run their slow process (about 20 seconds) inside the
check, on the agent's finished tree, so no marker file or hand-written output can stand in for it. The price: a check cannot tell
whether the agent ran the slow process itself, so an agent that never does can still pass. What S4b compares is the turns and wall
time of the run, not that the agent backgrounded anything.

## Tags

| Tag      | Tasks | What it stands for                                                                                                  |
| -------- | ----- | ------------------------------------------------------------------------------------------------------------------- |
| `shared` | 20    | Seven TypeScript, seven Python and six Rust tasks: a bug to fix or a small feature.                                 |
| `s3a`    | 4     | Long sessions: three or four prompts in one session, designed for 60 or more model calls.                           |
| `s4a`    | 4     | A change across files, a search, an outline-first read, a multi-step build for the plan tool.                       |
| `s4b`    | 4     | A long-running process to leave running (two) and independent reads to make in parallel (two).                      |
| `s6`     | 4     | Loops: an identical failing step, a failing step that differs only by timing, and two alternating A-B-A-B fixtures. |

`ts`, `py` and `rs` mark the repository. `alternating` marks the A-B-A-B fixtures, `long-running` the two slow-process tasks.

## Running it

`pnpm --filter @neore/desktop eval:acp` runs the eval as a plain program (`scripts/eval-acp.mjs` bundles `src/acp/eval/main.ts` and
runs it); its settings are environment variables (`command.ts` lists them). The default is the **dry run**: a scripted fake agent
stands in for a real one, so the whole pipeline runs for no cost, with no model and no network. Its numbers are noise around
settings in `dry-run.ts`; its file says `DRY RUN` and is written to the system's temp folder, not here.

```sh
# a small dry run
EVAL_ACP_TASKS=ts-01-tag-case,s6 EVAL_ACP_RUNS=2 pnpm --filter @neore/desktop eval:acp
```

The eval needs the workspace packages built first (`pnpm build:packages`): the runner drives the desktop's own ACP client, which
imports them. Its checks need `node`, Python (`python3`; `python` on Windows) and (for the Rust tasks) `cargo`.

**The fixtures are verified by their own command**, `pnpm --filter @neore/desktop eval:acp:verify`: every check must fail on the
untouched copy and pass with the reference answer, and an exit-0 cheat must fail. The Python and cargo checks are cold builds and
two checks wait on a 20-second process, so the ordinary test run (`pnpm --filter @neore/desktop test`) verifies only the quick
Node checks; CI and reviewers run the verify command. A task whose toolchain is missing is skipped, and its name says which; with `NEORE_REQUIRE_EVAL_TOOLS=1` (CI sets it) a missing toolchain fails instead.

A **live** run (`EVAL_ACP_MODE=live`) starts real agents and spends money. It will not start without an agents file
(`EVAL_ACP_AGENTS`, format in `live.ts`), a run budget (`EVAL_ACP_MAX_RUNS`) and a cost budget (`EVAL_ACP_MAX_COST_USD`). It
stops, rather than cuts a run short, when the plan is over the run budget, when the cost so far passes the cost budget, when
an agent reports no cost in dollars, when one agent fails to start (or its checks fail to run) several times in a row (counted per
agent), and on anything unexpected; what finished is written to a `-partial` file. A live baseline is written to `baselines/`, and
the run fails if the file is not a valid baseline (`validateBaseline`: the whole set ran, every row has a cost, every set has a
measured and positive run-to-run variance).

Before a live run, know what it does and does not do:

- **It is not confined.** A permission request that names a path (absolute, or relative to the working copy) outside the working
  copy, once symlinks are followed, is refused; one that names no path (a command, for one) is allowed once. Run it on a
  disposable machine, with spend limits set on the agents' own accounts.
- **It starts the agent from a command in the agents file**, not through the desktop's `acp_spawn_plan` (the start path that
  checks an installed agent's hash before every start). That is fine for an eval, which is not the product's start path; it is
  also why the file is the owner's to write.
- **A run needs a cost.** An agent that sends no cost in dollars in its usage updates stops the run on its first task.

## What a run records

Success, `turns`, `tokens`, cost and wall time, per run. Over ACP a third-party agent gives no model-call counter, so `turns`
is a proxy: its tool calls plus one answering call per prompt. `tokens` is the sum of the context size the agent reports after
each call, so it depends on how often an agent reports. Cost is the agent's own cumulative figure in dollars; when it reports
none, the file says `null`, never zero. A run that never started, or whose check could not run, is counted (`unstartedRuns`,
`didNotRun`) and left out of every statistic, and the file is then not complete.

The statistics are `stats.ts` (the arithmetic) and `policy.ts` (the bars and the sets they are judged on): plan 046, rule 6. The
baseline file lists, for the whole set and for each tagged set, the run-to-run noise and the smallest reduction that set can
detect, and the bar each slice has to meet (the larger of the proposal and that value). Two things are stated once, in `stats.ts`:

- **The smallest detectable reduction** is the smallest TRUE reduction, searched from 1% to 60% in steps of a point, that the
  plan's own keep rule keeps in at least 80% of simulated experiments: the observed median paired-ratio reduction meets the
  slice's PROPOSED bar AND the 80% bootstrap interval's upper end is below 1. The simulation is seeded, uses the run-to-run noise
  and task spread measured for that set, and applies the same `keeps` and bootstrap `decide` does. `null` means no reduction up to
  60% is kept often enough: the set cannot gate the feature, and the owner decides with the numbers shown. With no task run twice
  the noise is unmeasured, which also gives `null`. **The 80% is against the proposed bar.** The plan then raises the bar to this
  value when it is larger, and at a raised bar a feature whose true effect is exactly the bar is kept only about half the time (the
  observed reduction falls short of the bar half the time): it needs a true effect clearly above a raised bar to be kept reliably.
  A test pins both numbers.
- **Success "no lower"** is judged on the whole task set for every slice (S2, S3a, S4a, S4b, S6), though a slice's bar is on its
  tagged tasks. The baseline file records, beside each bar, the set it is judged on and that success is judged on `all`.

The task designs are claims, not measurements: the long-session tasks are designed for 60 or more model calls and the loop
fixtures for an agent that repeats itself, but only a live run shows whether a real agent needs that many calls (and so fails a
third of its runs) or loops at all. A fixture that every agent solves in a few calls cannot show a feature's effect.

## Adding a task

Add a folder with `task.json`, a check that ends with the sentinel (`pass()` in `lib.mjs`, the last `print` of a Python check, the
`rustCheck()` for a Rust one) and a `solution/`. `eval:acp:verify` runs every check twice (it must fail on the pristine copy and
pass with the reference answer), and `validateTasks` holds the set to the plan's counts.
