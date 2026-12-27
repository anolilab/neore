#!/bin/sh
# Runs the coding eval live for the agents of agents.template.json named in H2H_AGENT_IDS, with the metering proxy in front of every model call.
#
#   H2H_KEY_FILE=<file holding the API key>  H2H_OUT=<new folder>  H2H_AGENT_IDS="claude-code opencode"  EVAL_ACP_RUNS=2  EVAL_ACP_TASKS=ts-01-tag-case  run.sh
#
# The key is read here, in the one command that starts the proxy, and lives only in the proxy's environment: the eval, the agents and the
# containers get a placeholder. Any other EVAL_ACP_* variable (tasks, runs, EVAL_ACP_POLYGLOT, ...) passes through to the eval.
#
# The harder tracks (plan 050, `EVAL_ACP_REAL_TRACK` set) also need H2H_CLOSED_NET=1: the task containers run on a network on which only the proxy is reachable (net.sh), which
# this script builds and probes before the first run, and refuses to go on without. Each run then has a tag of its own at the proxy (EVAL_ACP_TAG_RUNS), the checks run in the check image
# (EVAL_CHECK_IMAGE), and a timed-out run's cost is read from the proxy's log (EVAL_ACP_PROXY_LOG). H2H_WINDOW_TOKENS declares the context window the proxy marks requests against.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
keyfile="${H2H_KEY_FILE:?H2H_KEY_FILE is the file that holds the API key}"
out="${H2H_OUT:?H2H_OUT is a folder for this run}"
ids="${H2H_AGENT_IDS:?H2H_AGENT_IDS lists agent ids of agents.template.json}"
port="${H2H_PORT:-8799}"
# With H2H_OBSERVE_LOG set, the agents are pointed at a shape observer (observe.mjs) on the next port, which forwards to the proxy: it records the shape of each
# request and answer (no text), and the proxy still holds the key and counts the money.
front="$port"
[ -z "${H2H_OBSERVE_LOG:-}" ] || front=$((port + 1))
mkdir -p "$out/logs" "$out/tmp" "$out/state" "$out/transcripts" "$out/results"
out="$(cd "$out" && pwd -P)"

# A string of the shape of an API key must be nowhere in what this script reads or writes: the key is read once, below, into the proxy's environment. The pattern is split here
# so that this file does not match it. The shape is the prefix and at least 20 key characters after it: the bare prefix is in help texts that a bundled program carries (`launch.test.mjs`
# proves both ways), and a scan that stops a pilot on a help string protects nothing.
leak_scan() {
    pattern="sk-""ant-[A-Za-z0-9_-]{20,}"
    # The matches and grep's own status are judged apart: a match fails, and so does a grep that could not read something (status above 1). Binary files are read too.
    status=0
    found="$(grep -rlaE -e "$pattern" "$out" "$here" 2> /dev/null)" || status=$?
    if [ "$status" -gt 1 ]; then
        echo "run.sh: the scan for key-shaped text could not read everything ($1)" >&2
        exit 5
    fi
    if [ -n "$found" ]; then
        echo "run.sh: something that looks like an API key is in $out or $here ($1):" >&2
        echo "$found" >&2
        exit 5
    fi
}

tracks="${EVAL_ACP_REAL_TRACK:-}"
if [ -n "$tracks" ]; then
    case "${H2H_CLOSED_NET:-}" in
        1) ;;
        *) echo "run.sh: the harder tracks run only with the task network closed: set H2H_CLOSED_NET=1 (net.sh builds it and probes it first)" >&2; exit 4 ;;
    esac
    export EVAL_ACP_TAG_RUNS=1
    export EVAL_CHECK_IMAGE="${EVAL_CHECK_IMAGE:-neore-h2h-check}"
    export EVAL_ACP_PROXY_LOG="$out/proxy.jsonl"
fi

# A stand-in `rm` that a person's coding assistant puts first on PATH refuses inside the first-party agent's shell sandbox; the pilot's clean rerun took it off.
PATH="$(printf %s "$PATH" | tr ':' '\n' | grep -v '/rm-guard/' | paste -sd: -)"
export PATH

node -e '
const fs = require("node:fs");
const [template, ids, launcher, local, file] = process.argv.slice(1);
const want = ids.split(" ").filter(Boolean);
const doc = JSON.parse(fs.readFileSync(template, "utf8").replaceAll("__LAUNCHER__", launcher).replaceAll("__PROXY_LOCAL__", local));
doc.agents = doc.agents.filter((a) => want.includes(a.id));
if (doc.agents.length !== want.length) { throw new Error("an agent id is not in the template"); }
fs.writeFileSync(file, JSON.stringify(doc, null, 4));
' "$here/agents.template.json" "$ids" "$here/launch.sh" "http://127.0.0.1:$front" "$out/agents.json"

if [ -n "$tracks" ]; then
    # Judged on the file just written, the very one the eval is handed: every container agent of this invocation must be started on the network that is probed below, and no other.
    node -e '
const doc = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const net = process.argv[2];
const bad = doc.agents.filter((agent) => agent.command !== undefined && !(Array.isArray(agent.args) && agent.args.some((arg, at) => arg === "--net" && agent.args[at + 1] === net)));
if (bad.length > 0) { console.error("run.sh: these agents are not started on the closed network " + net + ": " + bad.map((agent) => agent.id).join(", ")); process.exit(1); }
' "$out/agents.json" "${H2H_NET:-h2h-task}" || exit 4
fi

# Neore's own agent carries one proxy tag for the whole invocation, so the proxy's per-run cap would stop the invocation at that amount (it did, at 3 dollars,
# in one polyglot run). Its per-run cap is the harness's (EVAL_ACP_RUN_MAX_COST_USD): lift the proxy's, and run it apart from the third-party agents.
case "$ids" in
    *neore*claude-code* | *neore*opencode* | *claude-code*neore* | *opencode*neore*) echo "run.sh: run Neore's own agent apart from the third-party agents (its proxy cap is lifted)" >&2; exit 2 ;;
esac
case "$ids" in
    *neore*) [ -n "${EVAL_ACP_TAG_RUNS:-}" ] || export H2H_RUN_MAX_USD="${H2H_RUN_MAX_USD:-${H2H_TOTAL_MAX_USD:-45}}" ;;
esac

leak_scan "before the key is read"

H2H_UPSTREAM_KEY="$(cat "$keyfile")" H2H_LOG="$out/proxy.jsonl" H2H_PORT="$port" \
    H2H_RUN_MAX_USD="${H2H_RUN_MAX_USD:-3}" H2H_TOTAL_MAX_USD="${H2H_TOTAL_MAX_USD:-45}" \
    node "$here/proxy.mjs" 2> "$out/logs/proxy.err" &
proxy=$!
observer=""
cleanup() {
    kill "$proxy" $observer 2> /dev/null || true
    [ -z "$tracks" ] || "$here/net.sh" down || true
}
trap cleanup EXIT INT TERM

for _ in 1 2 3 4 5 6 7 8 9 10; do
    curl -sf "http://127.0.0.1:$port/__h2h/stats" > /dev/null && break
    sleep 1
done
curl -sf "http://127.0.0.1:$port/__h2h/stats" > /dev/null || { echo "run.sh: the proxy did not start" >&2; exit 3; }

if [ -n "$tracks" ]; then
    # The one place the egress is made and shown closed; a failed probe ends the invocation before any agent starts.
    if ! "$here/net.sh" up "$front" > "$out/logs/net.txt" 2>&1 || ! "$here/net.sh" probe "$front" >> "$out/logs/net.txt" 2>&1; then
        cat "$out/logs/net.txt" >&2
        echo "run.sh: the task network is not closed to everything but the proxy: no agent was started" >&2
        "$here/net.sh" down || true
        exit 4
    fi
fi

if [ "$front" != "$port" ]; then
    H2H_OBSERVE_LOG="$H2H_OBSERVE_LOG" H2H_OBSERVE_PORT="$front" H2H_PORT="$port" node "$here/observe.mjs" 2> "$out/logs/observe.err" &
    observer=$!
    sleep 1
fi

uptime > "$out/logs/load-start.txt"
# Which proxy produced the numbers: the file's hash and the commit it was run from.
shasum -a 256 "$here/proxy.mjs" | cut -d" " -f1 > "$out/logs/proxy-sha256.txt"
git -C "$repo" rev-parse HEAD > "$out/logs/git-head.txt" 2>/dev/null || true

cd "$repo"
set +e
env TMPDIR="$out/tmp" EVAL_ACP_MODE=live EVAL_ACP_AGENTS="$out/agents.json" EVAL_ACP_OUT="$out/results" EVAL_ACP_TRANSCRIPTS="$out/transcripts" \
    EVAL_ACP_RUN_MAX_COST_USD="${EVAL_ACP_RUN_MAX_COST_USD:-3}" H2H_PLACEHOLDER_KEY=placeholder-not-a-key \
    H2H_PROXY="http://host.docker.internal:$front" H2H_STATE="$out/state" H2H_TMPROOT="$out/tmp" \
    pnpm --filter @neore/desktop eval:acp > "$out/logs/eval.log" 2>&1
status=$?
set -e

uptime > "$out/logs/load-end.txt"
curl -s "http://127.0.0.1:$port/__h2h/stats" > "$out/logs/proxy-stats.json" || true
curl -s "http://127.0.0.1:$port/__h2h/runs" > "$out/logs/proxy-runs.json" || true
leak_scan "after the run"
echo "eval exit $status" >> "$out/logs/eval.log"
exit "$status"
