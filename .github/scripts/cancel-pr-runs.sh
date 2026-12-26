#!/usr/bin/env bash
# Cancels the runs a closed or merged pull request still has queued or running.
#
#   bash .github/scripts/cancel-pr-runs.sh <pr-number> [--dry-run]
#
# `cache-clear.yml` runs it on `pull_request: closed`. That job waits for a runner like any other, so
# while the queue is full, run it from the machine that merged, right after the merge. It needs `gh`
# with a token that may write Actions.
#
# Only runs of the pull request's head branch and repository, started by a `pull_request` or
# `pull_request_target` event before the pull request closed, are cancelled. The runs the close itself
# starts (Preview tearing the stage down, the merge thanks, the cleanup) begin after it and are left
# alone, and so is every deploy, preview and release workflow. A run still going a while after its
# cancel (one that ignores it, as about one in four did when this was done by hand) is force-cancelled.
set -euo pipefail

number="${1:?usage: cancel-pr-runs.sh <pr-number> [--dry-run]}"
dry_run="${2:-}"
repo="${GH_REPO:-anolilab/neore}"

IFS=$'\t' read -r branch head_repo closed_at < <(
    gh api "repos/${repo}/pulls/${number}" --jq '[.head.ref, .head.repo.full_name // "", .closed_at // "open"] | @tsv'
)

if [[ "${closed_at}" == "open" ]]; then
    echo "Pull request #${number} is still open: its runs are left alone." >&2
    exit 1
fi

# Every status a run has before it completes. A run that names pull requests must name this one:
# another open pull request from the same branch keeps its runs.
ids="$(
    for status in requested queued pending waiting in_progress; do
        gh api -X GET "repos/${repo}/actions/runs" -f branch="${branch}" -f status="${status}" -F per_page=100 --paginate
    done | jq -r --arg repo "${head_repo}" --arg closed "${closed_at}" --arg self "${GITHUB_RUN_ID:-}" --argjson pr "${number}" '
        .workflow_runs[]
        | select((.id | tostring) != $self)
        | select(.head_repository.full_name == $repo)
        | select(.event == "pull_request" or .event == "pull_request_target")
        | select(.created_at < $closed)
        | select((.pull_requests | length) == 0 or any(.pull_requests[]; .number == $pr))
        | select(.path | test("^\\.github/workflows/(deploy|preview|release)[^/]*$") | not)
        | .id' | sort -u
)"

if [[ -z "${ids}" ]]; then
    echo "No run of pull request #${number} is still going."
    exit 0
fi

if [[ "${dry_run}" == "--dry-run" ]]; then
    for id in ${ids}; do
        echo "Would cancel run ${id}"
    done
    exit 0
fi

for id in ${ids}; do
    echo "Cancelling run ${id}"
    gh api -X POST "repos/${repo}/actions/runs/${id}/cancel" --silent || echo "::warning::Could not cancel run ${id}"
done

# Up to two minutes for the cancels to land, then force the runs that did not stop.
for _ in 1 2 3 4 5 6 7 8; do
    sleep 15
    left=""
    for id in ${ids}; do
        status="$(gh api "repos/${repo}/actions/runs/${id}" --jq '.status')" || status="unknown"
        [[ "${status}" == "completed" ]] || left="${left} ${id}"
    done
    ids="${left}"
    [[ -n "${ids}" ]] || break
done

for id in ${ids}; do
    echo "Force-cancelling run ${id}"
    gh api -X POST "repos/${repo}/actions/runs/${id}/force-cancel" --silent || echo "::warning::Could not force-cancel run ${id}"
done
