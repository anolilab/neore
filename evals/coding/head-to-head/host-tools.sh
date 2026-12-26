#!/bin/sh
# What the first-party agent's own sandboxed shell can run (plan 050): the same tools as the check image, read from INSIDE the agent's shell.
#
#   host-tools.sh            prints the tool versions the agent's shell sees; exits 5 unless pytest and Go are the check image's
#
# It starts the real `neore-host agent` through the core's spawn plan, with the policy a run uses (the sandbox, the folders, no network), against a scripted model (no key, no
# model, no cost), on one fixture task whose one shell command is replaced by the probe. The output is the tool result the agent got. A probe from the person's own terminal would
# not do: the first stage's host venv lived under the home folder, which the agent's sandbox cannot read, so the terminal saw pytest and the agent had none.
#
# Where pytest has to live for the agent's shell to read it: in the system Python's own site-packages, or in a folder OUTSIDE the home folder (the sandbox hides the rest of the
# home folder), for example a venv at /opt/neore-eval-tools/venv with its `bin` first on the PATH of the pilot command. This script changes nothing on the machine.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
pytest_pin="$(sed -n 's/^ARG PYTEST_VERSION=//p' "$here/Dockerfile.check")"
go_pin="$(sed -n 's/^FROM golang:\([0-9.]*\)-.*/\1/p' "$here/Dockerfile.check" | head -1)"

out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

(cd "$repo/apps/desktop" && EVAL_ACP_MODE=dry EVAL_ACP_AGENT_KIND=first-party EVAL_ACP_REAL_TRACK=c EVAL_ACP_TASKS=c-go-01-store-get-ok EVAL_ACP_RUNS=1 \
    EVAL_ACP_TRANSCRIPTS="$out" EVAL_ACP_OUT="$out" EVAL_ACP_SCRIPTED_COMMAND='python3 --version; python3 -m pytest --version; go version' \
    pnpm eval:acp >"$out/eval.log" 2>&1) || { echo "host-tools.sh: the scripted run of the first-party agent did not finish (see its log):" >&2; tail -5 "$out/eval.log" >&2; exit 5; }

seen="$(python3 -I -c '
import json, sys
for line in open(sys.argv[1]):
    update = json.loads(line).get("params", {}).get("update", {})
    if update.get("sessionUpdate") == "tool_call_update" and update.get("status") == "completed":
        for part in update.get("content") or []:
            text = part.get("content", {}).get("text", "") if isinstance(part, dict) and isinstance(part.get("content"), dict) else ""
            if "ython" in text or "go version" in text:
                print(text)
' "$out"/first-party__*.jsonl)"

printf "the first-party agent's shell sees:\n%s\n" "$seen"
printf '%s\n' "$seen" | grep -q "pytest $pytest_pin" || { echo "host-tools.sh: the agent's shell has no pytest $pytest_pin (the check image's). Put it where the sandbox can read it (see the header of this script)." >&2; exit 5; }
printf '%s\n' "$seen" | grep -q "go$go_pin" || { echo "host-tools.sh: the agent's shell has no Go $go_pin (the check image's)." >&2; exit 5; }
