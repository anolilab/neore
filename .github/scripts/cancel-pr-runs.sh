#!/usr/bin/env bash
# Cancels the queued and running workflow runs of closed pull requests, so they stop
# holding runner slots. `cache-clear.yml` runs it on every close, but that job waits in
# the same queue as the runs it cancels; run it yourself right after a merge to free the
# slots at once (it needs no runner):
#
#   .github/scripts/cancel-pr-runs.sh 1906 1908     # these pull requests
#   .github/scripts/cancel-pr-runs.sh --recent 20   # the 20 most recently closed ones (at most 100)
#
# A run is cancelled only when it belongs to the pull request's head branch and
# repository, was started by `pull_request` or `pull_request_target` before the pull
# request closed, and names this pull request or none. So the runs the close itself
# starts (Preview tearing its stage down, this cleanup) are left alone, as is every
# `deploy*`, `preview*` and `release*` workflow. An open pull request, or one from a
# fork, is skipped. Runs still going two minutes after the cancel are force-cancelled.
#
# Needs `gh` and `jq`, and a token that may write Actions (`GH_TOKEN` or `gh auth`).
# `GH_REPO` picks the repository (default anolilab/neore). `DRY_RUN` set to anything
# but empty or 0 only lists what it would cancel. `CANCEL_PR_RUNS_SELF` is a run id
# never to cancel (the workflow passes its own).
set -euo pipefail

repo="${GH_REPO:-anolilab/neore}"
self="${CANCEL_PR_RUNS_SELF:-0}"
dry=0
if [[ -n "${DRY_RUN:-}" && "${DRY_RUN}" != "0" ]]; then
    dry=1
fi

usage() {
    echo "usage: cancel-pr-runs.sh <pr-number>... | --recent <count>" >&2
    exit 2
}

# One line per pull request: number, state, head repository, head branch, closed at.
fields='[.number, .state, (.head.repo.full_name // ""), .head.ref, (.closed_at // "")] | @tsv'

if [[ "$#" -eq 0 ]]; then
    usage
elif [[ "$1" == "--recent" ]]; then
    [[ "$#" -eq 2 && "$2" =~ ^([1-9][0-9]?|100)$ ]] || usage
    # Assigned first, so a failed call stops the script instead of reading as no pull request.
    pulls="$(gh api -X GET "repos/${repo}/pulls" -f state=closed -f sort=updated -f direction=desc -F per_page="$2" --jq ".[] | ${fields}")"
else
    for number in "$@"; do
        [[ "${number}" =~ ^[0-9]+$ ]] || usage
    done
    pulls=""
    for number in "$@"; do
        if line="$(gh api "repos/${repo}/pulls/${number}" --jq "${fields}")"; then
            pulls="${pulls}${line}"$'\n'
        else
            echo "#${number}: could not read the pull request, skipped" >&2
        fi
    done
fi

# Every run that has not completed, listed once for all the pull requests.
runs="$(
    for status in requested queued pending waiting in_progress; do
        gh api -X GET "repos/${repo}/actions/runs" -f status="${status}" -F per_page=100 --paginate --jq '.workflow_runs[]'
    done
)"

ids=""

while IFS=$'\t' read -r number state head_repo branch closed_at; do
    [[ -n "${number}" ]] || continue

    if [[ "${state}" != "closed" ]]; then
        echo "#${number}: still open, skipped"
        continue
    fi

    if [[ "${head_repo}" != "${repo}" ]]; then
        echo "#${number}: from a fork, skipped"
        continue
    fi

    found="$(
        jq -r --arg repo "${repo}" --arg branch "${branch}" --arg closed "${closed_at}" --arg self "${self}" --argjson pr "${number}" '
            select(.head_branch == $branch)
            | select((.id | tostring) != $self)
            | select(.head_repository.full_name == $repo)
            | select(.event == "pull_request" or .event == "pull_request_target")
            | select(.created_at < $closed)
            | select((.pull_requests | length) == 0 or any(.pull_requests[]; .number == $pr))
            | select(.path | test("^\\.github/workflows/(deploy|preview|release)[^/]*$") | not)
            | .id' <<< "${runs}" | sort -u
    )"

    for id in ${found}; do
        echo "#${number}: cancelling run ${id}"
        if [[ "${dry}" == "0" ]]; then
            gh api -X POST "repos/${repo}/actions/runs/${id}/cancel" --silent || echo "Could not cancel run ${id}" >&2
        fi
    done

    ids="${ids} ${found}"
done <<< "${pulls}"

if [[ -z "${ids// /}" ]]; then
    echo "No run of these pull requests is still going."
    exit 0
fi

if [[ "${dry}" == "1" ]]; then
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
    gh api -X POST "repos/${repo}/actions/runs/${id}/force-cancel" --silent || echo "Could not force-cancel run ${id}" >&2
done
