#!/usr/bin/env bash
# Summarises a pull request's merge gate in one screen: head and mergeability, merge-queue position, check states (failing and
# pending ones named), and unresolved review threads.
#
# Usage: scripts/pr-gate.sh <pr-number> [owner/repo]   (defaults to anolilab/neore)
set -euo pipefail

if [ "$#" -lt 1 ]; then
    echo "usage: scripts/pr-gate.sh <pr-number> [owner/repo]" >&2
    exit 2
fi

number="$1"
repo="${2:-anolilab/neore}"
owner="${repo%%/*}"
name="${repo##*/}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

gh api "repos/$repo/pulls/$number" >"$work/pr.json" 2>/dev/null
gh api graphql -F owner="$owner" -F name="$name" -F number="$number" -f query='
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    isInMergeQueue mergeQueueEntry{ position }
    reviewThreads(first:100){ nodes{ isResolved path } }
  } } }' >"$work/graph.json"
gh pr checks "$number" --repo "$repo" >"$work/checks.tsv" 2>/dev/null || true

python3 -I - "$work/pr.json" "$work/graph.json" "$work/checks.tsv" <<'PY'
import json, sys

pr_path, graph_path, checks_path = sys.argv[1:4]
pr = json.load(open(pr_path))
graph = json.load(open(graph_path))["data"]["repository"]["pullRequest"]
checks = [line.split("\t") for line in open(checks_path).read().splitlines() if "\t" in line]
head = pr["head"]["sha"]

print(f"PR #{pr['number']}  {pr['title'][:80]}")
print(f"  head {head[:10]}  base {pr['base']['ref']}  state {pr['state']}  merged {pr['merged']}")
queue = graph.get("mergeQueueEntry")
print(f"  merge queue: {'position ' + str(queue['position']) if queue else 'not queued'}")

states = {}
for row in checks:
    states.setdefault(row[1], []).append(row[0])
print("  checks: " + (", ".join(f"{k} {len(v)}" for k, v in sorted(states.items())) or "none reported"))
for label in ("fail", "pending"):
    names = states.get(label, [])
    if names:
        print(f"    {label}: " + "; ".join(names[:8]) + (" ..." if len(names) > 8 else ""))

open_threads = [t for t in graph["reviewThreads"]["nodes"] if not t["isResolved"]]
print(f"  unresolved review threads: {len(open_threads)}")
PY
