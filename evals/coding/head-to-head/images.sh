#!/bin/sh
# The images of the harder tracks, and the check that every agent can run what the task's check runs (plan 050).
#
#   images.sh build   [claude] [opencode]     builds the check image and the agent images (the build may use the network; a run may not)
#   images.sh probe   [image ...]             runs the tool versions inside each image, with no network, and refuses unless each equals the check image's
#
# `probe` with no image names probes the two agent images. It is the same kind of check as the check image's own (`docker image inspect` plus a run of the tools with
# `--network none`, a read-only root and every capability dropped), and it compares versions, not only presence: an agent with another pytest than the check's would pass or fail
# a test the check judges the other way. The first-party agent runs on the host, not in an image; what it can run is the host's (README, "What each agent can run"), and
# `pilot.sh` refuses to start unless the host's `python3 -m pytest` has the pinned version too.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
check_image="${EVAL_CHECK_IMAGE:-neore-h2h-check}"

# The tools a task's check or an agent's own test run may need, by command; the probe prints one line for each.
tools='printf "python3 %s\n" "$(python3 --version 2>&1)"; printf "pytest %s\n" "$(python3 -m pytest --version 2>&1)"; printf "go %s\n" "$(go version 2>&1)"; printf "cargo %s\n" "$(cargo --version 2>&1)"; printf "tsc %s\n" "$(tsc --version 2>&1)"; printf "node %s\n" "$(node --version 2>&1)"; printf "git %s\n" "$(git --version 2>&1)"'

report() {
    # $1 image, $2 extra docker arguments
    # shellcheck disable=SC2086
    docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp --entrypoint sh $2 "$1" -c "$tools"
}

case "${1:?build or probe}" in
    build)
        shift
        docker build -f "$here/Dockerfile.check" -t "$check_image" "$(mktemp -d)"
        for target in ${@:-claude opencode}; do
            docker build -f "$here/Dockerfile" --target "$target" -t "neore-h2h-$target" "$(mktemp -d)"
        done
        ;;
    probe)
        shift
        [ "$#" -gt 0 ] || set -- neore-h2h-claude neore-h2h-opencode
        expected="$(report "$check_image" "-e PYTHONPATH=/opt/pytest")"
        printf 'check image %s:\n%s\n' "$check_image" "$expected"
        for image in "$@"; do
            found="$(report "$image" "")"
            if [ "$found" != "$expected" ]; then
                echo "images.sh: $image has other tools than the check image:" >&2
                printf '%s\n' "$found" >&2
                exit 1
            fi
            echo "images.sh: $image has the tools of the check image"
        done
        ;;
    *)
        echo "usage: images.sh build [claude] [opencode] | probe [image ...]" >&2
        exit 2
        ;;
esac
