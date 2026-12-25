#!/bin/sh
# The pilot of plan 050: 30 runs (3 agents x 10), the whole of it under a ceiling of 40 US dollars. One invocation of run.sh for each agent and stage, so every invocation has its own
# proxy, its own caps and its own folder; what a stage may spend is the agent's share less what its earlier stages did (pilot.mjs reads the proxy's own totals).
#
#   PILOT_CONFIRM=spend-up-to-40-usd H2H_KEY_FILE=<file holding the key> H2H_OUT=<new folder> EVAL_ACP_REAL=<folder build.mjs wrote> pilot.sh stage1
#   H2H_OUT=<the same folder> EVAL_ACP_REAL=<...> pilot.sh gate          # reads stage one's cost; exit 1 when the pilot would pass the ceiling
#   PILOT_CONFIRM=... H2H_KEY_FILE=<...> H2H_OUT=<same> EVAL_ACP_REAL=<...> pilot.sh stage2     # the rest of the tasks once, then the two repeated tasks again
#
# What it runs is in pilot.json: the agents and their shares of the ceiling (10, 18 and 12 dollars), the tasks of the first stage (one of each track: 9 runs), of the second, and the two
# that are run twice. Every invocation has the closed task network (run.sh refuses without it), a declared window of 200,000 tokens for every agent, a cap of 4 dollars a run at the
# proxy and for the harness (a fix and a fixture are held to 3 by their task), and the key only in the proxy's environment. This script refuses to start without PILOT_CONFIRM.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
stage="${1:?stage1, gate or stage2}"
out="${H2H_OUT:?H2H_OUT is the folder of the pilot}"
confirm="spend-up-to-40-usd"

plan() { node -e 'let v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); for (const key of process.argv[2].split(".")) { v = v[key]; } process.stdout.write(Array.isArray(v) ? v.join(",") : String(v));' "$here/pilot.json" "$1"; }

if [ "$stage" = gate ]; then
    exec node "$here/pilot.mjs" gate "$out"
fi

[ "${PILOT_CONFIRM:-}" = "$confirm" ] || { echo "pilot.sh: this spends money: set PILOT_CONFIRM=$confirm once the owner has said to go" >&2; exit 6; }
: "${H2H_KEY_FILE:?H2H_KEY_FILE is the file that holds the API key}"
: "${EVAL_ACP_REAL:?EVAL_ACP_REAL is the folder build.mjs wrote (tracks A and B)}"

# One invocation of one agent: the tasks (comma list), the runs of each, and what it may spend.
invoke() {
    stage_name="$1"; agent="$2"; tasks="$3"; count="$4"
    left="$(node "$here/pilot.mjs" remaining "$out" "$agent")"
    runs="$(printf %s "$tasks" | tr ',' '\n' | grep -c .)"
    if [ "$(node -e 'process.stdout.write(Number(process.argv[1]) > 0.05 ? "yes" : "no")' "$left")" != yes ]; then
        echo "pilot.sh: $agent has nothing left of its share" >&2
        return 1
    fi
    echo "pilot.sh: $stage_name, $agent: $runs tasks x $count, up to \$$left"
    H2H_OUT="$out/$stage_name/$agent" H2H_AGENT_IDS="$agent" H2H_CLOSED_NET=1 H2H_WINDOW_TOKENS="$(plan window)" EVAL_ACP_WINDOW="$(plan window)" \
        H2H_TOTAL_MAX_USD="$left" H2H_RUN_MAX_USD=4 EVAL_ACP_RUN_MAX_COST_USD=4 EVAL_ACP_MAX_COST_USD="$left" EVAL_ACP_MAX_RUNS="$((runs * count))" \
        EVAL_ACP_REAL_TRACK=a,b,c EVAL_ACP_TASKS="$tasks" EVAL_ACP_RUNS="$count" \
        "$here/run.sh" || status=$?
    # run.sh answers 1 whenever the eval's file is not a valid baseline, which a stage of a few tasks always is; 2 and up are its own refusals (bad agent, proxy not started, network not closed).
    if [ "${status:-0}" -gt 1 ]; then
        echo "pilot.sh: run.sh refused ($status): the stage stops" >&2
        return "$status"
    fi
    status=0
}

# PILOT_AGENTS (a space-separated list from pilot.json) runs only those agents: to go on after one agent's invocation of a stage has finished.
agents="${PILOT_AGENTS:-$(node -e 'process.stdout.write(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).agents).join(" "))' "$here/pilot.json")}"

# Every agent can run what the task's check runs. The agent images must have the check image's tools at the same versions (images.sh); the first-party agent runs on this machine, so
# its shell must have the pinned pytest and Go (an agent that cannot run the visible tests loses its minutes to a closed network, as the first stage showed). PILOT_HOST_TOOLS=as-is
# skips the host half, and the summary must then say that the first-party agent had other tools.
"$here/images.sh" probe >/dev/null || { echo "pilot.sh: an agent image lacks a tool of the check image: run images.sh build, then images.sh probe" >&2; exit 5; }
case " $agents " in
    *" neore"*)
        if [ "${PILOT_HOST_TOOLS:-}" != as-is ]; then
            pytest_pin="$(sed -n 's/^ARG PYTEST_VERSION=//p' "$here/Dockerfile.check")"
            go_pin="$(sed -n 's/^FROM golang:\([0-9.]*\)-.*/\1/p' "$here/Dockerfile.check" | head -1)"
            python3 -m pytest --version 2>&1 | grep -q "pytest $pytest_pin" || { echo "pilot.sh: the first-party agent's shell needs 'python3 -m pytest' at $pytest_pin (the check image's): install it where the agent's sandbox can read it, or set PILOT_HOST_TOOLS=as-is and say so in the summary" >&2; exit 5; }
            go version 2>&1 | grep -q "go$go_pin" || { echo "pilot.sh: the first-party agent's shell needs Go $go_pin (the check image's), or set PILOT_HOST_TOOLS=as-is" >&2; exit 5; }
        fi
        ;;
esac

case "$stage" in
    stage1)
        for agent in $agents; do
            invoke stage1 "$agent" "$(plan stage1)" 1
        done
        echo "pilot.sh: stage one is done: run 'pilot.sh gate', look at G5 and G6, and only then stage two"
        ;;
    stage2)
        node "$here/pilot.mjs" gate "$out" || { echo "pilot.sh: the gate does not pass: stage two is not started" >&2; exit 1; }
        for agent in $agents; do
            invoke stage2 "$agent" "$(plan stage2)" 1
            invoke stage2-repeat "$agent" "$(plan repeat)" 1
        done
        ;;
    *)
        echo "pilot.sh: unknown stage $stage" >&2
        exit 2
        ;;
esac
