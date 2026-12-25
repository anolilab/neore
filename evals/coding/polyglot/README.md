# Polyglot adapter

Runs the public **polyglot** coding-exercise benchmark (225 small exercises, six languages, each with its own tests; collected by the aider project
as [Aider-AI/polyglot-benchmark](https://github.com/Aider-AI/polyglot-benchmark) from Exercism's language tracks) through this eval's own runner, so a run
gives the same result record, the same statistics and the same arms as the first-party set. It is the cheap smoke test of a set of outside benchmarks.
Nothing of the dataset is in this repository: a pinned fetch script downloads it on request, and the loader converts each exercise into one task when a run starts.

**Licence.** Exercises from Exercism language tracks, collected in Aider-AI/polyglot-benchmark: copyright Exercism, MIT licence (upstream tracks; the repository
itself states no licence of its own, and its README says the content is used under Exercism's open-source licences). The pinned archive holds an MIT `LICENSE`
("Copyright (c) 2021 Exercism") in each of its 49 JavaScript exercises; the upstream python, go and rust tracks are MIT on GitHub.

## Fetch

```sh
node evals/coding/polyglot/fetch.mjs --out ~/.t3/scratch/polyglot-data/dataset   # a new or empty folder; nothing runs at install time
```

It downloads `Aider-AI/polyglot-benchmark` at ONE commit (`7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f`), unpacks it itself (regular files and folders only: no link,
no `..`, no absolute or odd name, bounded sizes), hashes the content in memory (sha256 over the sorted `path NUL sha256(file) LF` lines: not the archive's bytes, since
GitHub's gzip output is not promised stable) and writes nothing unless the hash is the pinned `fab773a91b3e9d136b075af591ce27b7f2438bea9e694fed57a72318afd74bc8` (the downloaded
.tar.gz itself was `331eb06fddbbc145e4a800b34c5afc2209b3664ce9a3267604fd9550b60bc68f` when the pin was made, 2357 files; that is not what is checked). It never runs anything it unpacked. The loader refuses a folder
that has no `.polyglot-fetch.json` for the same commit and hash. `--print-pin` prints the pin; `--hash-of <archive>` prints an archive's hash; `--archive <file> --expect-hash <sha256>`
reads a local archive instead of downloading (tests and offline use).

## Select and run

The eval is driven by environment variables (`apps/desktop/src/acp/eval/command.ts`); the default is the **dry run**, which costs nothing.

```sh
export EVAL_ACP_POLYGLOT=~/.t3/scratch/polyglot-data/dataset
EVAL_ACP_POLYGLOT_LIMIT=20 EVAL_ACP_RUNS=1 pnpm --filter @neore/desktop eval:acp          # a stratified 20-exercise slice, dry run
EVAL_ACP_POLYGLOT_LANGUAGES=python,go EVAL_ACP_POLYGLOT_SEED=7 EVAL_ACP_POLYGLOT_LIMIT=20 …   # languages, and which exercises the slice draws
EVAL_ACP_TASKS=polyglot-py-pig-latin,polyglot-rs-word-count …                              # by task id; tags: polyglot, py, go, rs
pnpm --filter @neore/desktop eval:acp:verify                                              # with EVAL_ACP_POLYGLOT set: every converted exercise must fail on its starter and pass with its example answer
```

`EVAL_ACP_POLYGLOT_LIMIT` takes that many exercises, spread over the languages in proportion to how many each has (the largest remainders get the rest), drawn in the
order of a hash of the seed and the id, so the same seed always draws the same slice. A live run names an agents file, a run budget and a cost budget as for any live run.
Its file goes to `evals/coding/baselines/polyglot/` (a dry one to the temp folder) and names the benchmark (`benchmark`); the plan's 36-task count does not apply to it.

## What it converts

| Language   | In the dataset | Converted | Left out and why                                                                                                                                                            |
| ---------- | -------------: | --------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Python     |             34 |        34 |                                                                                                                                                                             |
| Go         |             39 |        36 | `counter` (its test file is a placeholder), `ledger` and `markdown` (refactoring exercises: the starter already passes)                                                     |
| Rust       |             30 |        22 | `gigasecond`, `grep`, `simple-cipher` (manifest needs crates); `alphametics`, `decimal`, `pig-latin`, `poker`, `robot-name` (their own example answer uses unlisted crates) |
| Java       |             47 |         0 | the benchmark's test command is `./gradlew test`: it downloads Gradle and the test libraries and needs a JDK                                                                |
| JavaScript |             49 |         0 | `npm install` then jest: needs the network and packages the dataset does not ship                                                                                           |
| C++        |             26 |         0 | cmake and make: no check or toolchain probe for it here (the exercises bundle their Catch header, so it could be added)                                                     |

**92 of 225.** The three supported languages are exactly those whose test command runs offline with a toolchain the eval already probes (`python3`, `cargo`) or that one probe
(`go`) adds. Every one of the 92 was run through the check on the pinned dataset: it fails on the starter and passes with the example answer (`eval:acp:verify`).

## The benchmark's rules, and where this differs

Read from the benchmark's published harness (`benchmark/benchmark.py`, `prompts.py` of the aider project):

- **Prompt**: `.docs/introduction.md` (if any), `.docs/instructions.md`, `.docs/instructions.append.md` (if any), then the harness's fixed addendum naming the files to edit: the
  `files.solution` of `.meta/config.json` without `Cargo.toml`, `CMakeLists.txt`, test and example files, as file names (the harness prints names, not paths).
- **The tests are hidden**: the harness never gives the model its test files (they are copied in before each test run). Here they are not in the agent's working copy;
  they sit in the task folder and the check copies them over the working copy just before it runs, so a test file the agent made or changed is replaced, and any other test
  file it left is removed first (Go: every `*_test.go`; Rust: the whole `tests/` folder). The example answer (`.meta/example.*`) and the notes are never in the working copy either.
  The agent can read the rest of the exercise folder (the stubs, `go.mod`, `Cargo.toml`, helper files), which an agent with file tools needs.
- **The test command is the benchmark's, fixed in the check, never read from the dataset**: `pytest` (here the standard library's unittest on the test modules, because the
  exercises' tests are unittest classes and the check then needs nothing installed), `go test ./...` (with `-v -count=1`, so the run shows tests ran), `cargo test -- --include-ignored`
  (with `--offline`). The check passes only when the command exits 0 AND its own output shows the hidden tests ran and passed (Python: its own summary line; Go: a `--- PASS` and an `ok`;
  Rust: each hidden `tests/<name>.rs` binary reports passed tests): code that ends the process with exit 0 does not pass. One test run may take 180 seconds, the benchmark's own limit
  (the check stops itself there and kills the process group; a task's whole check may take 200).
- **Pass = the first attempt.** The benchmark's own pass rate is after the first reply (`pass_rate_1`) and after a second one that is given the test errors (`pass_rate_2`). **The second
  attempt is NOT used here**: a run is one session with one prompt, and `benchmarkPass` is whether its check passes. Because an agent works in a loop with tools and may run
  its own code, a score here is not comparable with the benchmark's published leaderboard (a single edit-format reply per attempt); it is comparable between agents and arms run through this adapter.

## What the check does not stop, and how it runs

- **The checks run on the host, not in an OS sandbox.** `runCheck` hands them a minimal environment, a working copy of their own and no network need, but the exercise's code (the agent's) is run by `python3`, `go test` or
  `cargo test` as the first-party set's own checks run theirs. So a language is converted when its test command runs OFFLINE with a toolchain the eval probes, not because it is confined. Run live agents on a disposable machine.
- **Residual cheats, left open on purpose** (as for the first-party checks): code that prints the summary the check reads and then exits, a Go `init` or Rust code that forges the test framework's own output, and
  code that reaches the Python standard library through a module the agent shadowed (the runner imports `unittest` before the working copy is on the path; the check removes anything named like a hidden test module).
- **The tests are Python's unittest, not pytest.** The 34 Python exercises' tests are unittest classes and every one passes with its example answer under unittest; a pytest-only difference would show as a failing example answer.
- **A timeout under load is a failure of the agent's run**, as for any check (`timedOut`): on a machine busy enough to be slow, a cold `cargo` or `go` build can pass its limit. Run a slice on a quiet machine, or raise
  `EVAL_ACP_PROMPT_TIMEOUT_MS` for the agent's own turn (the check's limit is the benchmark's and is not an environment setting).

## The result record

The runner's own `RunRecord` is unchanged (success, turns, tokens, cost, wall time), so `stats.ts` and the paired comparison of arms work as they do for the first-party set. A run of a polyglot task adds
`benchmarkPass` (the benchmark's first-attempt pass; absent when the run never started or its check could not run), the file adds `benchmark: { name, pass }`, and the run's log prints
the pass counts per agent and language. Small slices have wide intervals: read the detectable-difference numbers the file prints before judging an arm on 20 tasks.

## Cost of a live run

```text
cost of one run  =  (input tokens × $2 + output tokens × $10) / 1,000,000          claude-sonnet-5-6: $2 / $10 per MTok, cache reads $0.10 per MTok
cost of a slice  =  cost of one run × exercises × runs per exercise
```

The eval records `tokens` (the sum of the context size over the model calls, about the input tokens) and the agent's own dollar cost per run, and a live run stops at `EVAL_ACP_MAX_COST_USD`.
An **estimate before any run** (assumptions, not measurements: about 15 model calls per exercise, a mean context of 8k tokens, so 120k input tokens, and 8k output tokens): $0.32 a run with no
caching, about $0.14 with four fifths of the input read from the cache. One run of each of the 92 exercises is then roughly $13 to $30, and a 20-exercise slice $3 to $6; five runs each, as the
eval's default, is five times that. The first live run measures the real figure.
