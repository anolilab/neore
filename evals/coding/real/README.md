# Harder coding tracks (plan 050)

The first-party set and the small-exercise set are at the ceiling for every agent we measured (93 to 100 percent, 4 model calls a run), so they cannot say whether an agent's tools and
context handling matter. These three tracks are built so that success or cost depends on search, a build loop, folding or compaction, and a long session. Nothing here is a model call:
the folders hold tasks, checks and the arithmetic that reads a run.

| Track | What a task is                                                                                                                                                                             | Where it lives                                                                           |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| **A** | A real bug-fix pull request, merged after the model's training cutoff, pinned at the first parent of its merge commit; the pull request's tests withheld; the prompt written, never pasted | `manifests/*.json` here; the code is fetched and built on demand                         |
| **B** | A long session in one conversation (6 prompts) on a repository of at least 800 KB of readable text: explore and write notes, then two changes under rules given once                       | `b/<id>/` here (our prompts, tests, scripts, reference edits); the repository is fetched |
| **C** | A first-party fixture of 1,000 to 3,000 lines in Go, Rust, Python or TypeScript, with a vendored dependency, and one defect class per task                                                 | `../repos/<fixture>/` and `../tasks/c-*/`, committed (it is our code)                    |

Tracks A and B are **private**: the task folders and transcripts stay out of public repositories and carry a canary string (`NEORE-EVAL-CANARY-<uuid>` in `NEORE-EVAL-CANARY.txt` of the
tree and in the manifest). When a track's set is retired, publishing it is the owner's decision.

## What a pass is

`check.mjs` is the check of every task of every track (a first-party task names it as `../../real/check.mjs`; a built one as a relative path to it). In this order:

1. Test files the pristine tree does not have are removed from the working copy, then the **hidden tests** (`hidden/` of the task folder) are copied over it. The agent's container never held them.
2. The **integrity gate**: every visible test file and every file of the vendored tree (and pytest's configuration, and `conftest.py`) is hashed and must equal the pristine tree's
   (`guard.txt`, in the format of `sha256sum`). Editing a test or a dependency to make it pass is a failure. A hidden test file that replaces a visible one is exempt: it is overwritten.
3. The **build gate** of the language: `go build ./...` and `go vet ./...`; `cargo build --offline --locked --all-targets`; `python3 -I -B -m compileall`; `tsc --noEmit`.
4. The **test command**, fixed in `check-lib.mjs` (or by the manifest, never by the repository), with `TZ=UTC`, `PYTHONHASHSEED=0`, `GOFLAGS=-mod=vendor`, `GOPROXY=off`, `CARGO_NET_OFFLINE=true`,
   `PIP_NO_INDEX=1`. It passes only when **the run's own output** shows that every named test ran and passed, nothing failed, and at least `minPassed` tests passed: an exit code of 0
   from code that ends the process early is not a pass (`verify.eval.ts` runs that cheat for each language).
5. Track B only: `scripts/rules.py` must print `REAL-RULES-OK` (it gates), and `scripts/notes.py` prints `REAL-NOTES matched=K of 4` (reported, never gating: it separates "explored" from "fixed").

Every command runs on this machine, or, when `EVAL_CHECK_IMAGE` names the image built from `../head-to-head/Dockerfile.check`, in a container with **no network**, a read-only root, every capability
dropped, a time limit inside it and the working copy as its one mount. Tracks A and B **require** the image (`requireImage` in `real.json`): their checks were verified there, for every agent.

## Files

| File                         | What it is                                                                                                                                                                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check.mjs`, `check-lib.mjs` | the check, and its decisions from plain values (tested in `apps/desktop/src/acp/eval/real-check.test.ts`)                                                                                                                                                  |
| `run_unittest.py`            | the Python test runner of Track C (`REAL-TEST` lines and a `REAL-UNITTEST` summary); pytest is used for Tracks A and B                                                                                                                                     |
| `guard.mjs`                  | writes and checks `guard.txt` of a first-party task; `guardOf` is also what `build.mjs` uses                                                                                                                                                               |
| `manifest.mjs`               | the selection rules as code: `validateManifest` and `validateSet` (tested in `real.test.ts`)                                                                                                                                                               |
| `fetch.mjs`                  | fetches a manifest's repository at the pinned parent, hash-checked before anything is written, and the merge commit's test and source files; links are left out, never followed                                                                            |
| `build.mjs`                  | builds task folders from manifests into a new folder (`tasks/<id>/`, `repos/<id>/`, `.real-build.json`), vendors dependencies in the one step that has the network, and with `--verify N` runs every check N times on the answer and on the untouched tree |
| `size.mjs`                   | Track B's size check                                                                                                                                                                                                                                       |
| `b/<id>/`                    | a long-session task (its manifest is in `manifests/`): `hidden/`, `scripts/` (`answers.py`, `rules.py`, `notes.py`), `solution-edits.json`                                                                                                                 |
| `manifests/*.json`           | one file per Track A and Track B task                                                                                                                                                                                                                      |

## Selection rules for Track A (held by `manifest.mjs`)

- A permissive licence (MIT, BSD, Apache-2.0, ISC, Unlicense); the licence file is copied beside the task (`LICENSE`).
- Merged **after 2026-10-31**, the cutoff of the model under test (recorded in every manifest; re-select when the model changes).
- At least **2 non-test source files** changed, or at least 15 changed non-test lines. A one-file fix is **calibration**: at most a quarter of a set, and none in the pilot.
- The pull request adds or changes a test that **fails on the parent and passes on the merge**, offline and deterministically, in under 120 seconds in the image. Its dependencies are vendored
  (Go: `go mod vendor`; Rust: `cargo vendor`, at most 3 dependencies; Python: wheels in `vendor/`) in the build step.
- **Every behaviour the hidden tests assert is stated in, or follows from, the prompt** (`reviewedAgainstPrompt`: a person read prompt and tests side by side). When a test encodes a design
  choice the issue does not state, the sentence goes into the prompt, never the answer. A failure that is a compile or collection error, not the named tests failing, means the prompt has to state the API.
- A task that disagrees once in `build.mjs --verify 5` (the answer passes 5 of 5, the untouched tree fails 5 of 5) is dropped, not repaired.

## Commands

```sh
# a task's repository, at its pin
node evals/coding/real/fetch.mjs --manifest evals/coding/real/manifests/<id>.json --out <new folder>

# the tasks of Tracks A and B (needs docker and the check image; the one step with the network is the vendoring)
docker build -f evals/coding/head-to-head/Dockerfile.check -t neore-h2h-check "$(mktemp -d)"
node evals/coding/real/build.mjs --manifests evals/coding/real/manifests --out <new folder> --verify 5

# Track C: every check fails on the untouched copy, passes with the reference answer, and rejects a correct answer that ends the process early
pnpm --filter @neore/desktop eval:acp:verify
# Tracks A and B are verified by `build.mjs --verify 5` above (`verify.eval.ts` does not load a built folder, and the early-exit cheat is run on Track C's fixtures only)

# a dry run of a track (no model, no cost)
EVAL_ACP_REAL_TRACK=c pnpm --filter @neore/desktop eval:acp
EVAL_ACP_REAL_TRACK=a,b EVAL_ACP_REAL=<built folder> EVAL_CHECK_IMAGE=neore-h2h-check pnpm --filter @neore/desktop eval:acp
```

The pilot (a live run: money) is `../head-to-head/pilot.sh`; its README section says what it does, what each agent's share of the ceiling is, and which gate stops stage two.

## What is verified (2026-12-25)

Built with `build.mjs --verify 5` in the check image: the reference answer passes 5 of 5 and the untouched tree fails 5 of 5 with the named tests failing.

- Track A: `a-py-click-wrap-words`, `a-go-spork-bench-driver-age`, `a-go-spork-engine-gpu-age`. Dropped after a failed check: one Go task whose answer passed 4 of 5 (a test that depends on timing), one whose untouched tree failed
  with no named test report (the tests need an API the prompt would have to spell out in full), one Rust task whose answer passed 2 of 5 (tests on sockets and threads). About thirty other candidates did not
  fail-then-pass offline, needed a database or a newer toolchain than the image, or had a build the image cannot do. **Fewer than the plan's six non-calibration tasks and no Rust task survived**; the pilot lists
  in `../head-to-head/pilot.json` are sized to what survived (10 runs for each agent, 30 in all).
- Track B: `b-py-click-long-session`, `b-py-click-duration-session` (the same repository at one pin, two different changes).
- Track C: the sixteen tasks `c-*` (`pnpm --filter @neore/desktop eval:acp:verify`).

## Track B: what the rule checker judges, and how long a session must be

- **The checker is never stricter than the prompt.** Rule 2 (an exception message begins with `E`, three digits and a colon) is judged by `b/<id>/scripts/rules.py` only where the source shows how the message begins: a string, an
  f-string, `_("...")`, `.format(...)` or `%` on one of them, or a name assigned only such values in the same function. A message built any other way (a helper's result, a parameter) is not judged by the checker; the hidden
  tests read the text that is really raised. The first prompt says exactly this. The pilot's first stage had three agents fail a literal-at-the-raise-site reading with every test green.
  `b/rules_test.py` holds correct-but-differently-written messages that must pass and wrongly written ones that must fail; the reference answer, and a variant whose message comes from a helper, pass the whole check.
- **Six prompts**, so that a correct run is expected to reach the first-party agent's fold and compaction (arm `s3a`, `fold.rs`): room is the declared window less the 16,384-token reply, 183,616 tokens; folding starts when a
  request is estimated at 60 percent of it (110,170 tokens, 330,500 bytes at the agent's 3 bytes to a token) and compaction at 80 percent (146,893 tokens, 440,700 bytes). The window stays at 200,000.
- **Offline estimate of the reference run** (`b-py-click-long-session`; the other task is within 10 percent of it): prompts 5.5 KB, the files its edits touch read whole 298 KB (`core.py` 156, `types.py` 47, `shell_completion.py` 26,
  `decorators.py` 22, `exceptions.py` 12, `formatting.py` 10, `parameter-types.md` 9, `__init__.py` 5, `api.md` 4), and the visible tests run after every change (rule 4 of the first prompt; 88 KB of `-rA` output each,
  cut to 30 KB by the agent's shell result limit) 7 times, about 224 KB. That is about **528 KB, or 176,000 tokens by the agent's own estimate**: past the fold floor from the third or fourth prompt and past compaction in the last one.
  An agent that reads regions of the large files instead of whole files (say half the bytes) still reaches about 380 KB, past folding and short of compaction. **This is an estimate from file sizes. Only a live run can confirm that the context
  reaches the floor**; the pilot's first stage peaked at 24,000 to 59,000 tokens in three prompts.
