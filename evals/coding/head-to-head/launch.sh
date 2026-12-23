#!/bin/bash
# The command of a third-party agent in the agents file: starts that agent in a container and speaks ACP over this process's stdin and stdout.
#
#   launch.sh claude|opencode
#
# The agent's side of the ACP stream is also appended to $H2H_STATE/acp/<tag>.jsonl (tool calls and their results: the record of what the agent ran).
# The eval starts it with the task's working copy as the current folder. That folder is mounted at the SAME absolute path inside (the ACP
# `cwd` is a host path and the checks read the folder on the host afterwards); nothing else of the host is mounted. The eval gives it only
# PATH, HOME, USER, LANG, TMPDIR and the names listed as `envNames` in the agents file:
#   H2H_PROXY    http://host.docker.internal:<port>   the metering proxy (proxy.mjs), which alone holds the real key
#   H2H_STATE    a folder for the per-run side log and the container's stderr
#   H2H_TMPROOT  the folder under which the eval makes its working copies (the launcher refuses any other folder)
# The agent gets a PLACEHOLDER key: the real one never enters a container, a command line or an image.
set -eu

agent="${1:?agent: claude or opencode}"
task="$(pwd -P)"
proxy="${H2H_PROXY:?H2H_PROXY is not set}"
state="${H2H_STATE:?H2H_STATE is not set}"
root="$(cd "${H2H_TMPROOT:?H2H_TMPROOT is not set}" && pwd -P)"

case "$task" in
    "$root"/neore-eval-* | "$root"/neore-polyglot-*) ;;
    *) echo "launch.sh: refusing to mount $task: it is not a working copy under $root" >&2; exit 2 ;;
esac

# The tag names the run in the proxy's log: the agent and the working copy's folder name (task id plus a random suffix).
tag="${agent}__$(basename "$task")"
name="h2h-${tag}"
mkdir -p "$state/stderr" "$state/acp"

export DOCKER_HOST="unix://${HOME}/.colima/default/docker.sock"

base_url="${proxy}/r/${tag}"
uid="$(id -u)"
gid="$(id -g)"
placeholder="placeholder-not-a-key"

common="--rm -i --init --name $name --label h2h=1 --user $uid:$gid --cap-drop ALL --security-opt no-new-privileges
  --memory 4g --memory-swap 4g --cpus 2 --pids-limit 512 --read-only
  --tmpfs /home/agent:rw,exec,nosuid,uid=$uid,gid=$gid,mode=700,size=1g
  --tmpfs /tmp:rw,exec,nosuid,mode=1777,size=2g
  --add-host host.docker.internal:host-gateway
  -v $task:$task -w $task -e HOME=/home/agent"

date -u +"{\"agent\":\"$agent\",\"tag\":\"$tag\",\"event\":\"start\",\"t\":\"%Y-%m-%dT%H:%M:%SZ\"}" >> "$state/runs.jsonl"

case "$agent" in
    claude)
        # Telemetry, error reporting and the updater off; the model through Claude Code's own variable. The thinking and effort settings are the agent's defaults.
        # shellcheck disable=SC2086
        exec docker run $common \
            -e ANTHROPIC_BASE_URL="$base_url" -e ANTHROPIC_API_KEY="$placeholder" -e ANTHROPIC_MODEL=claude-sonnet-5-6 \
            -e DISABLE_TELEMETRY=1 -e DISABLE_ERROR_REPORTING=1 -e DISABLE_AUTOUPDATER=1 -e DISABLE_BUG_COMMAND=1 -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
            neore-h2h-claude 2>> "$state/stderr/$tag.log" > >(tee -a "$state/acp/$tag.jsonl")
        ;;
    opencode)
        # opencode takes its provider, base address and model from a config document in its environment. It does not fetch the model list (the model is declared
        # below), does not update itself and does not share a session.
        config="{\"\$schema\":\"https://opencode.ai/config.json\",\"autoupdate\":false,\"share\":\"disabled\",\"model\":\"anthropic/claude-sonnet-5-6\",\"provider\":{\"anthropic\":{\"options\":{\"baseURL\":\"${base_url}/v1\",\"apiKey\":\"${placeholder}\"},\"models\":{\"claude-sonnet-5-6\":{\"name\":\"Claude Sonnet 5.6\"}}}}}"
        # shellcheck disable=SC2086
        exec docker run $common \
            -e OPENCODE_CONFIG_CONTENT="$config" -e ANTHROPIC_API_KEY="$placeholder" \
            -e OPENCODE_DISABLE_AUTOUPDATE=true -e OPENCODE_DISABLE_MODELS_FETCH=true -e OPENCODE_DISABLE_FREE_MODELS=true \
            neore-h2h-opencode 2>> "$state/stderr/$tag.log" > >(tee -a "$state/acp/$tag.jsonl")
        ;;
    *)
        echo "launch.sh: unknown agent $agent" >&2
        exit 2
        ;;
esac
