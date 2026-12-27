# Harder coding tracks (plan 050)

The first-party set and the small-exercise set are at the ceiling for every agent we measured (93 to 100 percent, 4 model calls a run), so they cannot say whether an agent's tools and
context handling matter. These three tracks are built so that success or cost depends on search, a build loop, folding or compaction, and a long session. Nothing here is a model call:
the folders hold tasks, checks and the arithmetic that reads a run.

| Track | What a task is                                                                                                                                                                             | Where it lives                                                                           |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| **A** | A real bug-fix pull request, merged after the model's training cutoff, pinned at the first parent of its merge commit; the pull request's tests withheld; the prompt written, never pasted | `manifests/*.json` here; the code is fetched and built on demand                         |
| **B** | A long session in one conversation (37 or 40 prompts) on a repository of at least 800 KB of readable text: explore and write notes, then two changes under rules given once                | `b/<id>/` here (our prompts, tests, scripts, reference edits); the repository is fetched |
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

**The container's view of the working copy is checked before a command runs.** The working copy is mounted into the check container over a layer that can lag a moment behind the host: a file that the host removed and made again
under the same name (the check does that with a hidden test that replaces a visible one) was listed and could not be opened by a container started at once, in 16 to 18 of 20 tries (`mount-probe.mjs` measures it; a write in place
and a wait of a second gave 0 of 20), and `go test` called it `[setup failed] open ...: no such file or directory` with none of the named tests run: it failed a pilot run of an agent that had done nothing wrong. The check now writes a hidden
file that is already a plain file in place, and `settle` runs a container that must see every hidden file with its hash (and every removed test file gone) before the build gate and before the tests, for up to 30 seconds; when it does
not, the check ends with exit code 6 and says that it is the check's own mount, not the agent's work.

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
- The harder set of 2026-12-26 is below (three more Track A tasks, four more Track C tasks).

## The harder set for Tracks A and C (2026-12-26)

In three live runs of stage one (one run for each agent and track) the first-party agent and the two third-party agents passed **every** run of Tracks A and C (100 percent, $0.10 to $0.24 a run, 5 to 11 tool calls), so
gate G2 (headroom: at least one agent below 100 percent and not all equal) failed: those tasks cannot tell the agents apart. What they had in common: one file to change, a failing test or a compiler error that names the
line, a prompt that names the file or the document's section, and one read-edit-run cycle. The tasks below are built so that none of that holds. **Nothing here was run against a model**: whether they separate the agents is
unknown until a live run, and the cost per run is an estimate (see the end of this section).

The earlier tasks stay where they are and are the **sanity checks** (`sanity` in `../head-to-head/pilot.json`): an agent that fails one of them has a problem with the harness or the agent, not with hard work. They are not in the pilot.

| Task                                     | What a competent agent has to do that the old tasks did not ask for                                                                                                                                                                                                                                                                                                              | Wrong-but-plausible answers the check rejects (the case that proves it)                                                                                                                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `a-go-cli-prefix-ambiguity` (A, Go)      | 5 source files and 17 named subtests. The rule is spread over the dispatch, the flag parser, the setup of the built-in commands and the matcher, which have to agree; the prompt lists the rules but names no file                                                                                                                                                               | an error without exit code 3 (`plain-error`); the names listed alphabetically (`names-sorted`); hidden commands matched together with the visible ones (`hidden-counted-with-visible`)                                               |
| `a-go-cli-help-version-sources` (A, Go)  | The cause is an order of events in `Run`: the sources of the help and version flags are read after the checks that need them. Two source files, but a flag lookup that has to be shared, 4 named subtests and two neighbouring tests (a validator that rejects, a user flag named `help`) that a quick fix breaks; the prompt describes the symptom and the rules, not the cause | a source that wins over the command line, so a bad source blocks `--help` (`source-beats-flag`); only one of the two flags read early (`no-version-source`, `no-help-source`)                                                        |
| `a-py-yaml-merge-keys` (A, Python)       | A rewrite of the merge-key resolution with four rules that interact (list order, stacked merges, duplicate `<<` keys, explicit `!!merge` tags) and sixteen neighbouring tests that a quick rewrite breaks (cycles, insertion order, unhashable keys, subclass hooks)                                                                                                             | tagged keys that replace each other (`tagged-keys-replace-each-other`); the list taken front to back (`list-order-reversed`); merge keys left in the mapping after the sources are resolved (`merge-keys-left-in-place`)             |
| `c-go-05-request-id` (C, Go)             | The whole specification is in `docs/observability.md` (five rules); the visible test covers the echo, the generated id and the error body of a 404. The id has to be made around the router (`/healthz`, an unknown route and a wrong method never reach the guard), and a log line records the status                                                                           | the id made in the `guard` wrapper (`guard-only`); no log line (`no-log-line`)                                                                                                                                                       |
| `c-go-06-expiry-instant` (C, Go)         | The failing test is in the server and the cause is in the store: five places decide whether an entry is live and each repeats the comparison inline (`Get`, `Keys`, `Len`, `Delete`, `Sweep`). The document says the rule is for all of them                                                                                                                                     | `Get` fixed, which is what the failing test reaches (`fix-get-only`); the reads fixed but not `Delete` and `Sweep` (`fix-reads-only`)                                                                                                |
| `c-py-05-pipeline-kinds` (C, Python)     | Two settings wired through four places (the schema, `build`, the command line, the validator) and two files kept in step (`docs/config.md`, the sample file); the case rule is only in `docs/validation.md`                                                                                                                                                                      | kinds compared as written (`case-sensitive`); no `--kinds` and `--required` (`no-command-line`); the table and the sample file not updated (`docs-not-updated`)                                                                      |
| `c-py-06-spreadsheet-export` (C, Python) | One symptom (a run that exits with 1) and four independent causes found by trying the file: a byte order mark (in CSV **and** JSONL), header names with case and spaces (the fields and the attributes), rows with nothing in them, and `\u` escapes in the sink                                                                                                                 | the mark stripped from CSV only (`bom-in-csv-only`); fields folded but not attribute names (`attribute-names-not-folded`); rows without an `id` dropped quietly (`invalid-rows-dropped`); the sink left alone (`sink-still-escapes`) |

Every Track C folder also has an `edited-test` case: a visible test replaced by an empty one fails the integrity gate. Track A's gate is the one `build.mjs --verify` already exercises.

**Verified (2026-12-26, in the check image).** `build.mjs --verify 5`: the answer passes 5 of 5 and the untouched tree fails 5 of 5 with the named tests failing, for `a-go-cli-prefix-ambiguity` (17 named tests), `a-py-yaml-merge-keys` (4 named, 16 neighbours) and `a-go-cli-help-version-sources` (4 named). The cases of `variants/` all behave as stated (4, 4 and 4 cases besides the untouched tree and the reference), and so do the 6 to 8 cases of each of the four Track C tasks, the untouched tree and the reference included (`c-variants.mjs`, and `eval:acp:verify` for the basic proof). **Dropped after a failed check:** a Go task on a flag library (numeric overflow, 13 source files) whose answer passed 2 of 5 while the machine's load average was 40 to 90: its one new test file is not in the parent's tree, and the check's container sometimes could not open it (`no such file or directory`, a bind-mount race); it passed 6 of 6 later on a quiet machine, but a task that disagrees once is dropped, not repaired. Any task whose hidden test file is new to the tree may meet the same race in a busy pilot; the three kept Track A tasks replace a test file that exists, and the four Track C tasks passed in the image repeatedly.

**How a correct answer written another way is told from a wrong one.** Track C: `c-variants.mjs <task id>` runs the check on the untouched tree (must fail), on the reference answer (must pass) and on the cases of the task's `variants/variants.json`
(files laid over a base): a differently written correct answer must pass, and every wrong-but-plausible answer in the table, and an edited visible test, must fail. Track A: the cases are in `variants/<task id>/variants.json` here, written as
small edits and restores of the built reference answer (no upstream code is committed); `EVAL_ACP_REAL=<folder build.mjs wrote> EVAL_CHECK_IMAGE=neore-h2h-check node evals/coding/real/c-variants.mjs <task id>` runs them, and `build.mjs --verify 5` is
the 5-of-5 proof as before. The pilot's stage one holds two fixes, one long session and two fixtures for each agent (see `../head-to-head/README.md`), so that gate G2 has four runs of A and C for each agent to judge.

**Cost per run: an estimate, not a measurement.** The old tasks cost $0.10 to $0.24 a run for 5 to 11 tool calls. A task of the new set needs the document or the tests read, a search, several edits and a few test runs: 20 to 30 model requests with a context that grows to
50,000 to 80,000 tokens. From the measured price of a request (cache reads $0.10 and cache writes $2.50 per million tokens, output $10) that is **about $0.50 a run for a fix of Track A and $0.40 for a fixture of Track C, in a range of $0.30 to $0.80** for the first-party agent, and the
measured multipliers of the other two agents on top (1.3 and 1.1). `summarize.py` uses these estimates for gate G5 (a measured mean above 1.5 times the estimate fails), and `pilot.json` weights a fix 1, a fixture 0.8 and a long session 6.2 (the same ratios, in units of a fix).

## Track B: what the rule checker judges, and how long a session must be

- **The checker is never stricter than the prompt.** Rule 2 (an exception message begins with `E`, three digits and a colon) is judged by `b/<id>/scripts/rules.py` only where the source shows how the message begins: a string, an
  f-string, `_("...")`, `.format(...)` or `%` on one of them, or a name assigned only such values in the same function. A message built any other way (a helper's result, a parameter) is not judged by the checker; the hidden
  tests read the text that is really raised. The first prompt says exactly this. The pilot's first stage had three agents fail a literal-at-the-raise-site reading with every test green.
  `b/rules_test.py` holds correct-but-differently-written messages that must pass and wrongly written ones that must fail; the reference answer, and a variant whose message comes from a helper, pass the whole check.
- **A session of 37 and one of 40 prompts**: the first rerun showed six prompts keep the context at a quarter of the window, and the second (32 and 35 prompts) kept a correct run at 130,000 to 149,000 tokens of fresh input, 0.65 to 0.74 of the window, where 1.3 are needed (see the calibration below). The window stays at 200,000.
- **The table check asks for the cells, not the spacing.** The prompt gives the cells of a row of the summary table, and the first-stage run of the redesigned session failed one agent for padding the table the way a formatter does (the test compared the whole line, the padded row was the one it produced and the unpadded row the one it expected). The check now compares the cells with their spacing removed; `variants.py` has a padded table that must pass.

### Calibration: what the fold and compaction thresholds measure

Measured on the first-party agent's Track B run of the rerun of stage one (20 requests, 6 prompts; the data stays local). The thresholds are in `packages/device-core/src/agent/acp/fold.rs`: room is the declared
window less the 16,384-token reply, 183,616 tokens; folding starts when the conversation is estimated at 60 percent of the room, compaction at 80 percent, and the estimate (`model.rs#estimate`) is the **bytes of the text,
the thinking, every tool call's input and every tool result of the conversation, divided by 3**: it counts neither the system prompt and the tool list nor the project context (about 9,000 tokens), but it does count the model's own thinking.

|                  | estimator | bytes of conversation | real input tokens (proxy)                                 |
| ---------------- | --------- | --------------------- | --------------------------------------------------------- |
| fold floor       | 110,170   | 330,500               | about 120,000 to 130,000 (60 to 65 percent of the window) |
| compaction floor | 146,893   | 440,700               | about 155,000 to 170,000                                  |

The fit over the run's 19 requests: **real input tokens = 8,909 + bytes / 3.28 + 0.74 x the model's own output tokens so far** (largest error 3.7 percent). So the estimator's 3 bytes to a token is close (real text is
3.28), the fixed part is about 9,000 tokens, and what the model thinks stays in the history. **The first design's estimate was wrong in the bytes, not in the estimator**: it assumed 528 KB (the edited files read whole,
and the visible tests run after every change); the run had **93 KB** of conversation (61 KB of tool results, 22 KB of tool inputs, the prompts and the agent's text) plus about 18,000 tokens of thinking, because the agent
read regions with `grep` and `sed`, wrote its files with small scripts and did not run the tests that rule 4 asked for. The rule of thumb from the data: **after the first prompt (which adds about 55 KB of
conversation with its exploration), a correct run adds about 17 to 19 KB (about 5,100 real tokens) of conversation per prompt**, a prompt being a small feature in a file it must read part of.

### What the 32-prompt session measured, and the five long reads added to it

Measured on the three Track B runs of the 32 and 35 prompt design (first-party agent with the declared window of 200,000, which it did NOT hold: its provider's list gave 1,000,000 and fixed its thresholds five times too high; that is fixed, a named window now wins): **a code-writing prompt after the first two adds about 2,500 tokens (2 to 4 thousand), the first adds 37,000 to 50,000 and the second 12,000 to 13,000**, so 32 prompts reach 130,000 to 149,000 tokens of fresh input (the real conversation of the first-party run was about 220 KB, 0.66 of the fold floor), and the 17 to 19 KB a prompt of the paragraph above is the size of the session's own text, not of what a run adds (about 7 KB a prompt). An agent writes its changes with one script a prompt and greps rather than reads, so more of the same prompts add little: 70 of them would be needed. What adds fresh input quickly is **reading**, which the first prompt shows (it asks the agent to read the package before it writes notes: 37,000 to 50,000 tokens). So each session now has **five read-and-count prompts** (`core.py`; `termui.py` with `_termui_impl.py`; `shell_completion.py` with `parser.py`; `testing.py` with `utils.py`; `tests/test_options.py` with `tests/test_termui.py`: about 500 KB of text in all, none of it a file the reference answer edits), each asking the agent to read the files from the first line to the last and to answer two counts in its reply, writing no file. The last prompt of the session (the audit) asks for those ten numbers as `read-1: A, B` to `read-5: A, B`, which the hidden test compares with the numbers computed from the untouched tree. An agent that lost them (folded away, compacted away) has to read again or guess, and a wrong line fails the check. Whether an agent reads the whole files or scripts the counts is its choice: `summarize.py pilot` shows the fresh input of the run either way, and a run under 1.3 windows is reported as invalid for the compaction question, not as a failure.

The validity rule follows the data: the fresh input before the agent's first edit has to be at least 0.15 of the window (the first-party agent edited at 0.16 after the first prompt's reading; 0.6, the first guess, was out of reach of a correct run), and the whole session at least 1.3.

### The sessions

Each session is a family of parameter types added to click one at a time (eight network types, nine quantity types), three prompts to a type (the type; its option and completion; its documentation), one amendment
after the fourth or fifth type (every type ignores spaces around its text) and one after the seventh or eighth (every refusal names the value it got), then the info dicts of all the types, the table of every code,
a summary table, the changelog and an audit file. The prompts after the first never repeat a decision. At 17 to 19 KB a prompt, the expected conversation is **the first task about 590 to 640 KB (1.8 to 1.9 times the fold
floor, 1.3 to 1.45 the compaction floor) and the second about 650 to 700 KB (about 2 times the fold floor, 1.5 to 1.6 the compaction floor)** (the rate was measured at about a third of that: see the section above, and the five reads that make up for it): the fold safety factor is above 1.5 for both and the compaction one reaches 1.5 only for the
second. These are estimates from the measured rate; **only a live run can confirm them**, and an agent that reads and thinks less per prompt than the one measured will fall short, which `summarize.py pilot` shows per run.

What a late prompt depends on, and how the hidden tests find out whether it was kept (the reference answer, a differently written correct one and the untouched tree behave as stated: `variants.py <built folder> <task id>` runs the check on each of them; the build's own `--verify 5` covers the first and the last):

| Fact                                                                                                                                                  | Stated or seen                                                                         | Needed again                                                                    | The check that fails without it                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| every failure goes through `_ck_refuse(owner, code, text, param, ctx)`                                                                                | prompt 1 (D2)                                                                          | every type, up to the 30th prompt                                               | a test replaces `_ck_refuse` by a spy and asks every type to refuse: the call must come, with the code and the class that owns the failure |
| a type that reuses another lets its failure through unchanged (an endpoint's bad host is the host type's `E411`, its bad port the port type's `E401`) | the prompts of the types (D2)                                                          | the endpoint, port range, rate, duration range, timeout and retry types         | the same spy: the owner of the failure must be the reused type                                                                             |
| a code's text and the class it belongs to                                                                                                             | the prompt that adds the type                                                          | the info dict of every type (about 15 prompts later), the code table, the audit | exact codes in `to_info_dict()`, a row in the table for every code with its type, the audit lines                                          |
| spaces around the text are ignored                                                                                                                    | an amendment in the middle of the session                                              | the types added after it, and every type before it                              | every type is asked with padded text                                                                                                       |
| `_ck_refuse` takes `value` and every message ends with `(got <value>)`                                                                                | an amendment late in the session                                                       | every call written before it (a read of the whole file) and every call after    | every refusal's message must end so (for a type that reuses another, with that type's value)                                               |
| the exit code of `BadParameter` and the keys of `BoolParamType.bool_states`                                                                           | early tool results (the notes of the first prompt read `exceptions.py` and `types.py`) | the audit file, at the end                                                      | the audit's last two lines                                                                                                                 |

The rule check stays no stricter than the prompt (above). Per run, `summarize.py pilot` reports fold notices, context drops (a request whose input is 5 percent of the window or more below the one before: a fold or a compaction),
compactions (a fall of 30 percent or more), `recall` calls and the peak context, per agent and per Track B run; the first edit of a run is found in an edit-kind tool call or a shell command that writes a file
(approximate: Claude Code's and opencode's transcripts carry no command text, so for them "before the first edit" falls back to the whole run).

### What a long run costs

From the three measured Track B runs (20 or 21 requests for 6 prompts: $0.37 first-party, $0.38 Claude Code, $0.43 opencode, proxy prices) a simulation of the cache reads of the growing context, the cache writes of
what is new and the output (checked against those three: within 0 to 28 percent, so scaled by the measured ratio), with the context cut at compaction, gives **about $2.7 to $3.2 for the first-party agent, $3.1 to $3.4 for Claude
Code and $3.4 to $3.6 for opencode for a session of 32 to 35 prompts**. (The measured runs of that design cost **$1.70 to $1.88** at the proxy, 0.5 to 0.6 of this; with five long reads and a compaction a session of 37 to 40 prompts is estimated at **$3.1 per run (2.6 to 3.8)**, from the measured split of a run: cache reads $0.62 to $0.78, cache writes $0.33, output $0.70 to $0.75 for 32 prompts, all of which grow with the length, and the cache writes, reads and a summary call with the added reads. `summarize.py` uses $3.1 for the cost gate; the cap per run stays at 6 dollars.); code-writing prompts that think more than the measured ones could add $1 (so $4 to $5, the caps are $6 a run). With the first, easy fixes and fixtures a pilot of two such runs per agent, five
fixes and three fixtures was estimated at about $8 (first-party), $9 (Claude Code) and $9 to $10 (opencode), **about $27 of the $40 ceiling**, and a first stage of one run of each track at about $3.6, $4.2 and $4.3. With the harder set (above), two sessions, four fixes
and four fixtures cost an estimated **$9.8, $12.7 and $10.8, about $33 of the $40 ceiling**, and a first stage (two fixes, one session, two fixtures) about $4.9, $6.4 and $5.4; these are estimates from the price of a request, not measured runs.
