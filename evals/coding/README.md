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
a shell, so every check runs on Linux, macOS and Windows (`eval:acp:verify`). **Agent runs on Windows:** only Neore's own agent starts
there (the desktop's `agentSupported`), so `eval:acp` refuses third-party agents and the fake agent on Windows and runs the first-party
agent only, and that agent has no shell sandbox on Windows until S1w-b is built: its command tool and the tools that change files
refuse every call unless "Require sandbox" is off. So on Windows `eval:acp` stops before the first run and says so, unless
`EVAL_ACP_ALLOW_UNCONFINED=1` is set; the run then goes on with the agent's commands unconfined on that machine, which is what the baseline
file records (see "The first-party agent"). A baseline file records the `platform` it was made on. A Rust check is `rustCheck(import.meta.url)` (`rust.mjs`) over the task's `hidden.rs`.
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
whether the agent ran the slow process itself, so an agent that never does can still pass. S4b is judged like every arm, on `turns` and
`tokens` (`arms.ts`, decided by `baseline.ts`): `turns` counts tool calls plus one answer per prompt, so starting, reading and stopping a
process adds calls, and the model calls that a parallel pair would save are not what it counts. Wall time is not in the statistic.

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
- **A third-party agent starts from a command in the agents file**, not through the desktop's `acp_spawn_plan` (the start path that
  checks an installed agent's hash before every start). That is fine for an eval, which is not the product's start path; it is
  also why the file is the owner's to write. Neore's own agent is different: see the next section.
- **A run needs a cost.** An agent that sends no cost in dollars in its usage updates stops the run on its first task.

## The first-party agent

Neore's own agent (`neore-host agent`) is started the way the app starts it. The runner loads the `device-core` addon in the eval's own
Node process (from this package's `node_modules`), gives it a temporary data folder, registers the agent, approves the run's working copy
as its one folder (and withdraws it after the run), and asks the core for the spawn plan (`acpSpawnPlanAsync`). The core decides the
binary (the host bundle's, checked against its manifest), the launch-policy argument and the first line of standard input (the keys), and
the eval writes none of them. So the sentinel, the policy and the keys line are the ones the app exercises. The eval adds the model and
price variables to the plan's environment before it hands the plan to `spawnAgent`: `NEORE_AGENT_MODEL` and `NEORE_AGENT_PRICE`, settings
the core reserves for itself (a person's variable named `NEORE_*` is refused), so they cannot go through the core.

```json
{
    "agents": [
        { "id": "neore", "kind": "first-party", "route": { "provider": "anthropic", "model": "a-model-id", "keyEnv": "MY_KEY_VARIABLE", "price": [3, 15] } }
    ]
}
```

`route.keyEnv` is the NAME of a variable of the eval's process; the agents file, the baseline file and the log never hold the key, and it is not
in the environment the agent is started with: it reaches the agent on its first line of standard input. `route.baseUrl` is an optional
address (an OpenAI-compatible local server, for one: `provider: "openai"` with no key).

**Where the key rests.** The eval's core keeps the person's variables in its settings file, so the key sits in `device.json` inside a
temporary folder (`neore-eval-core-*` in the system's temp folder) for the length of the eval. The folder is removed when the eval ends, and
by an exit, Ctrl-C, SIGTERM or SIGHUP handler when it is cut short (a folder that will not go, still in use on Windows, is tried again at exit); a SIGKILL or a power loss cannot be handled and leaves it, so delete any
`neore-eval-core-*` folder an eval left behind and treat the key as exposed on a machine others can read.

- **Needs** the addon (`pnpm --filter @neore/device-core-node run build`) and a host bundle for this machine
  (`node apps/desktop/scripts/host-bundle.mjs build <target>` then `manifest --allow-partial`; `EVAL_ACP_HOST_BUNDLE`, else
  `NEORE_HOST_BUNDLE`, else `apps/desktop/host-bundle`). Without them the eval stops before any run and says which.
- **Cost.** The agent reports its own cost (`usage_update.cost`) once it knows a price, and the eval gives it `route.price` in US dollars per
  million tokens (input, output). Nothing is computed in the eval. The model lists of the hosted providers give no price, so a route without
  a price would report none and stop on the first task: the agents file refuses it. A gateway's list may price a model; the route's model
  is started as the agent's typed model, which replaces its entry in the list, so the route's price is always the price that ran, and the
  file records it. The model and price reach the agent in its environment (settings, not secrets), added to the core's plan by the eval:
  the core reserves the `NEORE_*` names for itself, so a person's variable cannot set them, and the app's own start has no way to pin a
  model or a price.
- **Sandbox.** The shell is sandboxed wherever this machine can (macOS, Linux). Where it cannot, `eval:acp` stops before any run, names the
  reason, and runs only when `EVAL_ACP_ALLOW_UNCONFINED=1` ("Require sandbox" off, for the run): the agent's commands then run unconfined on
  this machine, the log says so, and the baseline file's `notes` and `agents[].firstParty.shell` record it. Use a disposable machine. The
  network tier of the shell is `EVAL_ACP_NETWORK` (`off` by default; `dependencies` is the middle tier, `on` everything), recorded from the
  core's own view. A tier this machine cannot enforce is refused before any run (`dependencies` on Linux and Windows: the core says why),
  and for an unconfined run no tier is enforced, which the file records (`networkEnforced: false`) and the log and the note say.
- **Dry run.** `EVAL_ACP_AGENT_KIND=first-party pnpm --filter @neore/desktop eval:acp` runs the real agent against a scripted model on
  127.0.0.1 (`scripted-model.ts`): it lists the folder, runs one command, reads and writes the task's reference answer through the agent's own
  tools, and the task's check decides. No key, no model, no network beyond the loopback. Its numbers are noise, as the fake agent's are.
  `pnpm --filter @neore/desktop eval:acp:first-party` (`first-party.eval.ts`) runs it for real, with no time limit, and skips with the reason
  where the addon or the bundle is not built (`NEORE_REQUIRE_FIRST_PARTY_EVAL=1`, which CI sets, makes that a failure). The tests that
  fake the core are `first-party.test.ts`, in the ordinary suite. Before any run `prepare` also starts the agent once with no folder, so a
  bundle whose manifest lacks this machine's binary, or whose checksum does not match, stops the eval there.

**The baseline file** (schema 2) has `platform`, and `agents`: per agent its `kind` (`fake`, `command` or `first-party`) and, for the
first-party one, `arms` (the arms switched on, `[]` for none), `modelRoute` (`provider:model`), `endpointHost`, `priceUsdPerMillion` and `shell` (`confinement`: `sandboxed` or
`unconfined`, `requireSandbox`, `sandboxUnavailable` with the reason, `networkTier`, `networkEnforced`). `notes` carries what a reader
must not miss, the unconfined run for one. A dry run's `warning` says by agent kind what produced the numbers. A key is in none of it.

## Arms

A feature of the first-party agent's tools is an **arm**: off unless the eval switches it on, and kept only if the eval shows it pays
(rule 6 of the plan: success no lower on the whole set, the reduction in turns or tokens on the arm's tagged set, one arm per slice with all
of its tools on against off). `arms.ts` declares each arm once: its name, the tagged set it is judged on, the metrics and the bar (`policy.ts`).
An arm reaches the agent as `NEORE_AGENT_ARMS` in the plan's environment, added by the eval after the core built the plan (as the model is);
with no arm nothing is added, so the default start is unchanged. An agents-file entry may name `"arms": ["s4a"]`; the baseline file records the
arms of each first-party agent (`firstParty.arms`).

| Arm   | Adds                                                                                                                                                                                                                           | Judged on (turns, tokens) | Bar |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------- | --- |
| `s4a` | `apply_patch` (several files in one call, all or none, with a diff), `search` and `find_files` (bounded, `.gitignore`-aware), `outline` (the declarations of one file) and `plan` (the model's checklist, shown to the person) | the four `s4a-*` tasks    | 10% |
| `s4b` | `process` (a command started in the background, read in parts, stopped, ended with its session's cancel) and the calls of one reply run together (up to four; see below)                                                       | the four `s4b-*` tasks    | 10% |
| `s2`  | notes on tool results (no tool): the check of an edited JSON file, a command's status and the files it changed, a stale-read warning | the whole set (its notes apply to every task) | 10% |

The `s4b` arm is judged like every arm: on turns and tokens. A reply of several calls counts as many turns as it has calls, so the arm cannot
show a saving in turns from calls made in one reply; the wall time of every run is recorded (`wallMs`, summarised per task as `wallMsMedian` in the
baseline file) and can be read beside the decision, but the keep rule does not decide on it (making it a decided metric is a change to rule 6 of the plan).
What the arm's parallel calls really do: reads, scans (`list`, `search`, `find_files`) and the checklist run at the same time; writes to different
files do **not** (each write asks the person, and a call that asks waits until no call holds a file, so they run one after the other, in call order);
calls on one file, a command and every `process` call are in call order with everything else. The scripted model on a task tagged `parallel` makes the
look and the reads in one reply and the writes in one reply (several calls in one reply: the agent then asks about and runs the writes one after the other);
on one tagged `long-running` it starts, reads and stops a background process. Either way they are the same calls as the plain script, so the checks decide as
before and the numbers are the script's, not a measurement.

`s2` has no tagged tasks: the plan judges it on the whole set for the reduction as for success. The scripted model does not branch on it (arms differ
only by the feature), and the script's command already provokes the command note, so a dry run of the pair shows notes only in the arm that has them.

`EVAL_ACP_AGENT_KIND=first-party EVAL_ACP_ARM=s4a pnpm --filter @neore/desktop eval:acp` is the dry run of the pair: the agent as it is
(`first-party`) and with the arm on (`first-party-s4a`), each behind a scripted model, compared by rule 6. When the agent offers the arm's tools
the scripted model finds files by name, sends a checklist on the task tagged `plan`, outlines the first file it changes on the task tagged `outline`,
searches for a line of the first file it changes, and makes the whole reference answer in one patch (no read first), so the tools run for real and the task's own check decides; the numbers are the script's, not a measurement. A live comparison names two entries in the agents file and `EVAL_ACP_COMPARE`.

With the `s4b` arm the scripted model offers the plain script, regrouped on the tasks tagged `parallel` (the look and the reads in one reply, then the command, then the writes in one reply), and on the two `long-running` tasks it starts a background process after its command (a stand-in, `echo neore-eval-background; sleep 60`, not the task's own slow command), reads it and stops it at the end, so the tools run for real and the task's own check decides; on any other `s4b` task it changes nothing. The only `parallel` task a scripted run can pass is `s4b-py-parallel-count` (its look and one read go together; no reply of several writes is ever made), because the other, `s4b-ts-exports`, writes into a folder the working copy lacks.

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
