# Head-to-head: Neore's agent against two third-party agents

Runs the coding eval (`apps/desktop/src/acp/eval`, see `../README.md`) with the same tasks, the same model (`claude-sonnet-5-6`) and the same prompt text for
Neore's own agent, opencode and Claude Code. The third-party agents are not confined by Neore's sandbox, so each run starts one in a Linux container on
this Mac (docker through colima) that sees only the run's task folder.

| File                                | What it is                                                                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Dockerfile`                        | One image per agent (`--target claude`, `--target opencode`): the registry's linux-aarch64 binary, sha256-checked, plus node, python3, cargo, go, git                                       |
| `launch.sh`                         | The agents-file command: `docker run` with the flags below, ACP over stdin and stdout, the agent's stream copied to `$H2H_STATE/acp/`                                                       |
| `proxy.mjs`                         | Metering proxy (127.0.0.1 only): forwards to the API, writes the usage numbers of every request, never a header or a body                                                                   |
| `agents.template.json`              | The agents file: `claude-code`, `opencode` and `neore` (first-party, through the same proxy)                                                                                                |
| `run.sh`                            | Starts the proxy with the key, builds the agents file, runs `eval:acp` live with `TMPDIR` under the output folder                                                                           |
| `summarize.py`                      | Tables from the harness files and the proxy logs: success with intervals, turns, tokens by type, cost, wall time, paired differences by task                                                |
| `proxy.test.mjs`, `launch.test.mjs` | `node --test evals/coding/head-to-head/proxy.test.mjs evals/coding/head-to-head/launch.test.mjs`: pricing, caps, nothing secret in the log; the real key never in the container's arguments |

## Versions

- Claude Code is the registry's `claude-acp` 0.119.2 (`@agentclientprotocol/claude-agent-acp`), whose release archive carries Claude Code 2.1.355.
- opencode is the registry's `opencode` 2.6.7.
- Both are read from `cdn.agentclientprotocol.com/registry/v1/latest/registry.json`; the Dockerfile refuses an archive whose sha256 differs.

## Container flags

`--rm -i --init --label h2h=1 --user <host uid>:<host gid> --cap-drop ALL --security-opt no-new-privileges --memory 4g --memory-swap 4g --cpus 2 --pids-limit 512
--read-only`, tmpfs for the empty `/home/agent` (1 GB) and `/tmp` (2 GB, both `exec`), the default bridge network, and one bind mount: the task folder at its own
absolute path. The home starts empty each run: nothing of the host's home, `~/.claude`, `~/.config`, `~/.ssh` or `~/.aws` is mounted.

colima mounts only `$HOME` into its VM, so the eval's working copies must be under `$HOME`: `run.sh` sets `TMPDIR` to `<out>/tmp`, and `launch.sh` refuses a folder
that is not a `neore-eval-*` or `neore-polyglot-*` folder under that root.

## Key and cost

The real key is read by `run.sh` into the proxy's environment and nowhere else. The agents get a placeholder key and a base address on the proxy
(`http://host.docker.internal:<port>/r/<agent>__<working copy name>`), so the proxy's log has one line per request with the tokens by type, tagged by run.
Prices come from an explicit table in `proxy.mjs`, the vendor's list prices ($2 / $10 per MTok for Sonnet 5.6 with cache read $0.10, 5-minute write $2.50, 1-hour write $4;
Haiku 5.5 $0.10 / $0.50 with read $0.01 and writes $0.125 and $0.20, and $0.50 / $2.50 for a request whose prompt is over 100,000 tokens). A message call that names any other model is
refused (403) before it leaves, and the proxy refuses (403) a run past `H2H_RUN_MAX_USD` and everything past `H2H_TOTAL_MAX_USD`. It never retries and never works around a limit: a 429 or a 5xx goes back to the agent as it came.

Over ACP both agents also report their own dollar cost, which the harness records; in the smoke the Claude Code figure equals the proxy's to four places.

## Run

```sh
docker build -f evals/coding/head-to-head/Dockerfile --target claude   -t neore-h2h-claude   "$(mktemp -d)"   # an empty folder is the build context
docker build -f evals/coding/head-to-head/Dockerfile --target opencode -t neore-h2h-opencode "$(mktemp -d)"
H2H_KEY_FILE=<file holding the key> H2H_OUT=<new folder> H2H_AGENT_IDS="claude-code opencode" \
  EVAL_ACP_RUNS=2 EVAL_ACP_TASKS=ts-01-tag-case EVAL_ACP_MAX_RUNS=4 EVAL_ACP_MAX_COST_USD=3 evals/coding/head-to-head/run.sh
```

The eval needs the workspace packages and, for the first-party agent, the `device-core-node` addon and a host bundle (`../README.md`).

## Second comparison: what changed (2026-12-24)

- **Proxy.** It prices from an explicit table (`claude-sonnet-5-6`, `claude-haiku-5-5` with its long-prompt tier) and refuses any other model, and a body over 16 MB. A request that ends early or without usage is counted once, at the usage seen or at an estimate of its input tokens (a quarter of the body's bytes, a lower bound; a 200 answer to a `count_tokens` call, which no run made, would also be counted at that estimate), and says `partial` or `estimated` in the log. `run.sh` records the proxy file's sha256 and the commit in `logs/`. Versions: the first comparison ran the first proxy (the version committed as `ec460597bb`, before the commit was amended to `79b0f1a601` with the hardening; it priced every model as Sonnet, forwarded any path of a tagged request, and counted a request only when its answer ended); the second ran sha256 `d49aff2c...` (commit `5ddde6bf0c`). The hardening of `79b0f1a601` (path allow-list, tagged paths only, one count per request) was first used against the live API by the second comparison, inside the version above.
- **Neore with cache marks.** The agents file has `neore-s3a`: the agent's own `s3a` arm (`"arms": ["s3a"]`, `NEORE_AGENT_ARMS=s3a`). That arm is the only switch for the prompt-cache marks and it also turns on folding and compaction of a long conversation, a cap on tool results kept whole, and the model's window and prices from the catalog. No default was changed, and the other arms stay off.
- **Neore's cap.** Its agent has one proxy tag per invocation; `run.sh` lifts the proxy's per-tag cap when `neore` is among the agents (the harness's per-run cap still applies) and `run.sh` refuses to run Neore's agent in the same invocation as a third-party one, and that automatic lift has not been exercised by a run (the rerun set the variable by hand).
- **`summarize.py second`** prices every log line from the table and builds the second comparison's tables (20 pilot tasks, polyglot by language and by task). Neore's polyglot runs may come from several invocations (comma-separated folders): a task is taken whole from the first folder that ran every repeat of it, which is how the finish path below is summarised.
- **Limit, and the third pass.** The second comparison was cut short by the API account's own usage limit ("You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC."). After the owner raised it, the unfinished sets ran (Neore's 14 Rust exercises, all of opencode's polyglot set; same proxy, sha256 `d49aff2c...`), and `summarize.py third` builds the three-agent polyglot table over all 91 exercises.
- **A run that times out stops an invocation.** A run that reaches the 10-minute prompt limit reports no cost, and the harness stops on a missing cost (`STOPPED (missing-cost)`), as it did once for opencode on `polyglot-rs-book-store`. To go on, run the tasks after it in a new invocation and the stopped task alone last; `summarize.py third` takes a run from the latest invocation that has it (a timed-out run that was rerun is left out of the tables, and the summary says so).
- **`summarize.py third <neore folders> <claude folder> <opencode folders> <runs.json>`** (comma-separated folders per agent) pairs the agents by task over the exercises all three finished in both repeats.

## Effort experiment (2026-12-24)

- **`effort` in the agents file.** A first-party entry may name `"effort": "low" | "medium" | "high"` (`neore-s3a-medium` and `neore-s3a-high` are in the template). The eval sets it once through the agent's session option right after the session starts, and a run fails when the agent does not offer it. Without it the agent's default is used: its request then carries no `thinking` and no `output_config`. At medium or high it carries `thinking: {type: adaptive, display: summarized}` and `output_config.effort`. No product default was changed.
- **What the default means.** An earlier line of this README and of the summary said Neore runs "with no thinking". That is wrong: Neore's request asks for none, but its answers still carry thinking blocks (Sonnet 5.6 thinks by default), empty unless a summary is asked for. The summary's fourth pass has the observation.
- **`observe.mjs`.** With `H2H_OBSERVE_LOG` set, `run.sh` puts a shape observer between the agents and the proxy: it records, per request, the field names and the values of `thinking`, `output_config` and `max_tokens`, and per answer the number and length of content blocks by type, never any text. The proxy behind it is unchanged and still holds the key.
- **`summarize.py effort`** compares Neore at an effort with the default, opencode and Claude Code over the exercises all finished; **`summarize.py targeted`** gives per-exercise pass rates for the differing exercises (10 repeats of Neore beside the 2-repeat rows of the others).
- **Result:** effort did not change success on the 8 differing exercises over 10 repeats (66%, 68%, 63% for default, medium, high); high costs about 55% more per run. See the summary.

## Agent-improvements measurement (2026-12-24)

- **Settings.** The agents file has `neore-s3a-s7` (arms `s3a` and `s7`, the closing-check paragraph), beside `neore-s3a` and `neore` (no arms). Run each on the 8 differing exercises with 10 repeats, one setting at a time, and give each its own invocation (an invocation has one proxy cap and a budget: a run that stops at its budget is continued on its own for the exercises it did not finish).
- **The new build.** The eval runs the host bundle and addon in the worktree, so after merging the agent's source rebuild them (`pnpm build:packages`, `node apps/desktop/scripts/host-bundle.mjs build aarch64-apple-darwin` then `manifest --allow-partial`, `pnpm --filter @neore/device-core-node run build`), and check the binary holds the new strings.
- **`summarize.py arms`** gives per-exercise and overall pass rates with Wilson intervals, paired differences by exercise, requests and tool calls per run, and counts of tool results containing `Operation not permitted`, `not read whole` and `unable to access` (read from the run transcripts; the agent's own words are not counted). Comma-separated folders for one setting are merged: a task is taken from the first folder that has all its repeats.
- **Result:** the fixes removed most `Operation not permitted` results (31 of 80 runs to 2) and all `unable to access` ones, with fewer calls and no change in success; `s7` raised cost 24% and one exercise (`rs-acronym`) from 1 of 10 to 10 of 10 with an aggregate gain whose interval contains 0; an arm that asked the model once per turn to list its assumptions lost 15 points on the 8 exercises (go-forth 0 of 10 against 9 of 10, rs-forth 1 of 10 against 9 of 10) and cost 55% more per run, so it was removed. See the summary.

## The s7 confirm run (2026-12-24)

- **How to rerun it.** `summarize.py confirm <repeats> <s3a folders> <s3a+s7 folders> <runs.json out>` takes one folder per language per setting (comma-separated) and pairs the settings by exercise over the exercises both finished in every repeat. Run each language as its own invocation (one setting at a time): a Go, Python or Rust invocation of 5 repeats took 30 to 60 minutes and $3 to $5, so none reaches its own budget or the two-hour limit of a background command. Count the exercises of a language with a method that does not drop the last line (a miscount makes the harness refuse the plan before any run).
- **Judging it.** The summary applies two criteria: the aggregate gain's bootstrap interval excludes 0, and no exercise loses significantly by an exact two-sided test at 0.05 divided by the number of exercises.
- **Result:** on all 91 exercises, 5 repeats, `s3a` 94.3% and `s3a+s7` 93.8% (paired difference −0.4 points, interval −2.2 to +2.0) at 21% more cost per run; `rs-acronym` is the one replicated gain (14 of 15 against 1 of 15 over both blocks). `s7` stays an arm that is off.

## Recall and instruction-file re-read (arms `s3a` with `recall`, and `s10`)

- **Settings.** `neore-s3a` is the agent with the cache arm, which now also hands out a handle (`T7`) for each folded or compacted tool result and offers a read-only `recall` tool that returns the original; `neore-s3a-s10` adds the arm that reads the project's instruction files again when one changes. Run each on the 8 differing exercises with 10 repeats, one setting per invocation.
- **What it counts.** `summarize.py recall <ids> <runs.json out> <pairs by position> <label|arm|folders>...` prints the arms report (per exercise and overall pass rates, cost, requests, tool calls, paired differences) and, per setting, the runs that called `recall` and how often, the runs whose requests carried a fold note (from the observer log, `H2H_OBSERVE_LOG`, which counts "Call recall with T<n>" in each request's history and marks the start of each run), and the runs that edited `AGENTS.md` or `CLAUDE.md`. A null result with these counts near zero means the exercise set cannot show an effect of the arm, which is not the same as no effect.
- **Result (2026-12-25):** on the 8 differing exercises, 10 repeats, `recall` was called in 0 of 160 runs and no request carried a fold note, and no run edited an instruction file, so neither feature had anything to act on there. `s3a` with `recall` passed 60/80 against 51/80 for the earlier `s3a` (not attributable to `recall`); `s3a+s10` 49/80. Both stay as they are (the cache arm keeps `recall`; `s10` stays an arm that is off); a long-session task set is needed to measure either.

## Harder tracks and the pilot (plan 050)

- **Closed task network.** `net.sh up|probe|down` makes the network `h2h-task` (internal, no gateway) and a one-target forwarder `h2h-proxy`; `launch.sh --net h2h-task` puts a third-party agent on it. `run.sh` with `EVAL_ACP_REAL_TRACK`
  set refuses to start without `H2H_CLOSED_NET=1`, probes the network (it fails closed), tags every run, and scans every log and transcript for the key (the shape of a key: its prefix and at least 20 key characters, so that a help text naming the prefix does not stop a pilot, as the bundled program of the first-party agent did; `run-scan.test.mjs`; the pattern is split in the script so that it does not
  match itself) before and after. The first-party agent runs on the host; only its checks run in the image.
- **Window.** `launch.sh --window N` sets each third-party agent's context window (Claude Code `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, opencode `limit.context` and `compaction`). The proxy only records requests over
  the window (`H2H_WINDOW_TOKENS`: `overWindow`, per-run `peak` and `freshInput` at `/__h2h/runs`); it never refuses one. **`proxy.mjs` changed in this work**: every earlier result was produced with the previous version
  (the hash is in each run folder).
- **Pilot.** `pilot.sh stage1`, `pilot.sh gate`, `pilot.sh stage2` (see its header) run the tasks of `pilot.json`: 10 runs for each of the three agents, 30 runs, shares of 11, 16 and 13 US dollars of a ceiling of
  40; stage one is 5 runs for each agent (two fixes of Track A, one long session, two fixtures of Track C: 15 in all), and the gate projects the cost of the whole from it. The first stage was one run of each track until the
  three live runs of it showed Tracks A and C at 100 percent for every agent (gate G2); it now holds two runs of each of the two tracks so that G2 has four runs for each agent, and the tasks are the harder set
  of `../real/README.md` (the earlier tasks are listed as `sanity` in `pilot.json` and are not run). The shares moved from 10, 18 and 12 because the harder tasks cost more (see below); the ceiling did not. It spends money, so it needs `PILOT_CONFIRM=spend-up-to-40-usd`, a key file named by `H2H_KEY_FILE` (the key is read only for the proxy), and
  `EVAL_ACP_REAL=<folder that build.mjs wrote>` (see `../real/README.md`). The owner's ceiling for all live runs may be lower than 40: set `ceilingUsd` and the shares in `pilot.json` first.
- **`summarize.py pilot <pilot folder> [runs.json out or -] [window]`** reads the invocation folders `<stage>/<agent>/` of a pilot and prints a table per track and agent (runs, success, cost per run from the proxy, requests, peak context, folds and compactions, requests over the window, runs invalid for the compaction question) and the plan's gates G2 to G6 as pass or fail with the numbers (G1 is checked offline). A run is invalid for the compaction question when its fresh input (uncached input and cache writes) before the first file edit is under 0.15 of the window (the first-party agent edited at 0.16 after the exploration prompt, the others later; it was 0.6 before the measured runs showed that figure was out of reach of a correct run) or over the whole run under 1.3 of it; folds and compactions are counted from the agent's own messages in the transcript and from a drop of more than 30 percent in the context of consecutive requests. The edit point comes from the transcript's `usage_update` count, so it is approximate. Tested on a folder the test writes (`python3 -I evals/coding/head-to-head/summarize_pilot_test.py`); there are no earlier pilot logs to run it on.

### What each agent can run

Every agent runs the task's own tests while it works, with no network. The agent images (`Dockerfile`, targets `claude` and `opencode`) and the check image (`Dockerfile.check`) are built from the same pins, and
`images.sh probe` runs the tool versions in each, with no network, a read-only root and every capability dropped, and refuses unless they equal the check image's:

| Tool           | Claude Code and opencode (image)                    | the check image                     | the first-party agent (this computer's shell)                                                                 |
| -------------- | --------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Python         | 3.11 (Debian) with pytest 9.0.3 installed beside it | 3.11, pytest 9.0.3 in `/opt/pytest` | this computer's `python3` (3.15 on the pilot machine); `pilot.sh` refuses unless `python3 -m pytest` is 9.0.3 |
| Go             | 1.27.3                                              | 1.27.3                              | this computer's `go`; `pilot.sh` refuses unless it is 1.27.3                                                  |
| Rust           | the image's stable `cargo`                          | the same                            | this computer's `cargo` (not pinned: 1.99 against the image's 1.100)                                          |
| TypeScript     | `tsc` 6.0.3                                         | `tsc` 6.0.3                         | only through what the sandbox can read                                                                        |
| node, git, gcc | node 24, git 2.39, gcc                              | the same                            | this computer's                                                                                               |

The first-party agent is not run in the image, so its tools are this computer's, which can differ (other Python and Cargo versions, and tools such as `uv` or `ruff` that the images lack). `PILOT_HOST_TOOLS=as-is` skips the host
check; the summary must then say so. The checks of every agent run in the check image whatever the agent could run.
`images.sh build` builds the images (the build may use the network); `pilot.sh` runs `images.sh probe` before any run.

### The first-party agent's tools, read from inside its shell

`host-tools.sh` (called by `pilot.sh`) starts the real `neore-host agent` with the policy a run uses against a scripted model (no key, no model, no cost), makes its one shell command `python3 --version; python3 -m pytest --version; go version`
(`EVAL_ACP_SCRIPTED_COMMAND`) and reads the tool result, so the probe is the agent's own sandboxed shell and not the terminal that starts the pilot. Pytest has to live where that sandbox can read it: in the system Python's own
site-packages, or in a folder **outside the home folder** (the sandbox hides the rest of it), for example a venv at `/opt/neore-eval-tools/venv` with its `bin` first on the PATH of the pilot command. A venv under the home folder is
not readable, which is how the first rerun's preflight passed while the agent had no pytest. On the machine that wrote this, the probe shows Python 3.15.2 with no pytest and Go 1.27.3 (so it refuses), and with a venv under `/tmp` holding pytest
9.0.3 it passes. The script changes nothing on the machine; installing pytest is the owner's step.

### The pilot's cost gate

Stage one holds two fixes, one long session and two fixtures, and a long session costs many times what a fix does, so the gate scales stage one's cost by the weight of the tracks the whole pilot runs against the weight of the tracks stage one ran
(`trackWeights` in `pilot.json`: 1 for a fix, 6.2 for a long session, 0.8 for a fixture, in units of a fix of the harder set, estimated at $0.50; a long session at $3.10 and a fixture at $0.40). The estimates are in `summarize.py` (`TRACK_ESTIMATE_USD`) and are the numbers
gate G5 holds a measured mean to (at most 1.5 times). **The cost of the harder fixes and fixtures is an estimate; no run has measured it.** By that estimate one agent costs: first-party $9.8, Claude Code $12.7, opencode $10.8, together **$33.3 of the
$40 ceiling** (the shares of 11, 16 and 13 leave 12, 26 and 21 percent over each agent's estimate); stage one costs about $4.9, $6.4 and $5.4, together **about $16.7**. The per-run cap is 6 dollars (a long session of 30 prompts costs 3 to 5; see `../real/README.md`).

## Screening candidate tasks with a small model

`neore-haiku-s3a` is the first-party agent with the cache arm on the small model (`claude-haiku-5-5`, priced `[0.1, 0.5]` and `[0.01, 0.125]` in the agents file and in the proxy's table), for finding out how hard a candidate task
is before real agents run it: a few dollars buy a hundred runs. The environment of `pilot.sh`'s `invoke` with repeats and one agent is enough (the tasks, `EVAL_ACP_RUNS`, a total cap in `H2H_TOTAL_MAX_USD` and
`EVAL_ACP_MAX_COST_USD`); the rule and the results of the first screening are in `../real/README.md` ("Screening a candidate set with the small model"). A run's cost is the proxy's, never the agent's own report.

## The live pilot and what came of it (2026-12-27 to 2027-01-02)

The pilot ran six tasks (three of Track A, three of Track C), five runs each, for the three agents on `claude-sonnet-5-6` with a window of 200,000. Stage two (long sessions) stayed off, so gate G4 was not computed. The proxy counted 687 requests for the 90 runs, all answered 200, and no container, network or proxy process was left over. Pass rates after the defect of `c-go-07-namespaces` was repaired (its document did not say whether a refused write of a reserved key counts, which was the only failing test of all 15 runs, 0 of 15 before the repair and 15 of 15 after it): first-party 30/30, Claude Code 28/30, opencode 24/30. The cost of the first 90 runs was $6.31, $8.36 and $7.54 in that order. Only two tasks separated the agents (`a-py-yaml-merge-keys` and `c-ts-05-suppress`), so G3 passed and G2 (headroom for the first-party agent) did not.

Seven harder tasks were then built, screened with the small model and run by the first-party agent (results in `../real/README.md`, "What the second set measured"). The first-party agent passed every judged run (33 of 33). The live eval was closed with about $171 of the owner's $200 spent.

Rules that came out of it, for whoever runs a live eval next:

- **Every live run needs the owner's go and a hard cap on the proxy** (`H2H_TOTAL_MAX_USD`); a run that would reach it stops and reports. A 429 ends the run: no retry loop.
- **A key file lives about a day.** Check that it exists before a run; read it only inside the proxy start; never copy it to another machine or into a container, never print or store it; scan the scratch folders and `evals/coding` for the shape of a key (`sk-ant-` and 20 more key characters) before and after. A 401 means the key is rejected: stop.
- **Read the check output before calling a failure hard.** A task that fails every run on one test that its document does not state is a defect of the task, not difficulty (`c-go-07-namespaces`). Failed checks keep the last 60,000 characters of their output (`CHECK_OUTPUT_KEPT` in `apps/desktop/src/acp/eval/workspace.ts`), enough for a test runner's list of failing tests.
- **A small model cannot place a task.** It passed `c-ts-05-suppress` 5/5 where the other two agents passed 3/5 and 1/5, and it gave no verdict at all on `a-py-constraint-float-rounding` because its replies hit the output cap.
- **Time-outs are not failures of the code.** The 600 s prompt limit ended two first-party runs and three of the other agents' runs on the Go task, mostly in the agent's own commands. A prompt that names the command the judge runs (and says that the rest is slow) keeps agents from running the whole suite.
- **Keep the host tools venv outside the home folder, and not under `/tmp`.** macOS removed pytest from a venv under `/tmp` twice during the pilot, and the first attempt of a run then stopped at the tools probe (no model call, $0).
