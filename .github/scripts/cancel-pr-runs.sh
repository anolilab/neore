#!/usr/bin/env bash
# Cancels the queued and running workflow runs of closed pull requests, so they stop
# holding runner slots. `cache-clear.yml` runs it on every close, but that job waits in
# the same queue as the runs it cancels; run it yourself right after a merge to free the
# slots at once (it needs no runner):
#
#   .github/scripts/cancel-pr-runs.sh 1906 1908     # these pull requests
#   .github/scripts/cancel-pr-runs.sh --recent 50   # the 50 most recently closed ones
#
# A run is cancelled only when it belongs to the pull request's head branch and
# repository, was started by `pull_request` or `pull_request_target` before the pull
# request closed, and names this pull request or none. So the runs the close itself
# starts (Preview tearing its stage down, this cleanup) are left alone, as is every
# `deploy*`, `preview*` and `release*` workflow. An open pull request, or one from a
# fork, is skipped. Runs still going two minutes after the cancel are force-cancelled.
#
# Needs `gh` and `jq`, and a token that may write Actions (`GH_TOKEN` or `gh auth`).
# `GH_REPO` picks the repository (default anolilab/neore); `SELF`, a run id never to
# cancel (the workflow passes its own). `DRY_RUN=1` only lists what it would cancel.
set -euo pipefail

repo="${GH_REPO:-anolilab/neore}"
self="${SELF:-0}"

if [[ "$#" -eq 0 ]]; then
    echo "usage: cancel-pr-runs.sh <pr-number>... | --recent <count>" >&2
    exit 2
fi

if [[ "$1" == "--recent" ]]; then
    count="${2:?--recent needs a count}"
    # No `mapfile`: macOS ships bash 3.2.
    numbers=()
    while IFS= read -r number; do
        numbers+=("${number}")
    done < <(gh api -X GET "repos/${repo}/pulls" -f state=closed -f sort=updated -f direction=desc -F per_page="${count}" --jq '.[].number')
else
    numbers=("$@")
fi

# bash 3.2 calls an empty array unbound under `set -u`.
if [[ "${#numbers[@]}" -eq 0 ]]; then
    echo "No closed pull request found."
    exit 0
fi

ids=""

for number in "${numbers[@]}"; do
    [[ "${number}" =~ ^[0-9]+$ ]] || { echo "not a pull request number: ${number}" >&2; exit 2; }
    pr="$(gh api "repos/${repo}/pulls/${number}")"
    state="$(jq -r '.state' <<< "${pr}")"
    head_repo="$(jq -r '.head.repo.full_name // ""' <<< "${pr}")"

    if [[ "${state}" != "closed" ]]; then
        echo "#${number}: still open, skipped"
        continue
    fi

    if [[ "${head_repo}" != "${repo}" ]]; then
        echo "#${number}: from a fork, skipped"
        continue
    fi

    branch="$(jq -r '.head.ref' <<< "${pr}")"
    closed_at="$(jq -r '.closed_at' <<< "${pr}")"
    # Every status a run has before it completes.
    found="$(
        for status in requested queued pending waiting in_progress; do
            gh api -X GET "repos/${repo}/actions/runs" -f branch="${branch}" -f status="${status}" -F per_page=100 --paginate
        done | jq -r --arg repo "${repo}" --arg closed "${closed_at}" --arg self "${self}" --argjson pr "${number}" '
            .workflow_runs[]
            | select((.id | tostring) != $self)
            | select(.head_repository.full_name == $repo)
            | select(.event == "pull_request" or .event == "pull_request_target")
            | select(.created_at < $closed)
            | select((.pull_requests | length) == 0 or any(.pull_requests[]; .number == $pr))
            | select(.path | test("^\\.github/workflows/(deploy|preview|release)[^/]*$") | not)
            | .id' | sort -u
    )"

    for id in ${found}; do
        echo "#${number}: cancelling run ${id}"
        [[ "${DRY_RUN:-0}" == "1" ]] && continue
        gh api -X POST "repos/${repo}/actions/runs/${id}/cancel" --silent || echo "::warning::Could not cancel run ${id}"
    done

    ids="${ids} ${found}"
done

if [[ -z "${ids// /}" ]]; then
    echo "No run of these pull requests is still going."
    exit 0
fi

if [[ "${DRY_RUN:-0}" == "1" ]]; then
    exit 0
fi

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
