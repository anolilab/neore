#!/bin/sh
# The closed network of the task containers (plan 050, decision 6): a Docker network with no route out (`--internal`), and one forwarder container that is on it and on the
# default bridge and passes to the metering proxy on this machine. An agent container on the network reaches the proxy by the name `h2h-proxy` and nothing else.
#
#   net.sh up <proxy port>     create the network and the forwarder (idempotent)
#   net.sh probe <proxy port>  show that the proxy answers from the network and that a public address and the host's own address do not; exit 1 when that is not so
#   net.sh down                remove the forwarder and the network
#
# colima's docker, like launch.sh. The forwarder's image is the node image of the agent images, so nothing new is pulled.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
export DOCKER_HOST="${DOCKER_HOST:-unix://${HOME}/.colima/default/docker.sock}"
net="${H2H_NET:-h2h-task}"
forwarder="h2h-fwd"
image="${H2H_NET_IMAGE:-node:24-bookworm-slim}"

command="${1:?up, probe or down}"

probe_from_net() {
    # Prints the word REACHED or blocked, from a container on the closed network, for one URL.
    docker run --rm --network "$net" --add-host host.docker.internal:host-gateway "$image" node -e "
        fetch(process.argv[1], { signal: AbortSignal.timeout(8000) }).then(() => console.log('REACHED'), () => console.log('blocked'));
    " "$1" 2> /dev/null
}

case "$command" in
    up)
        port="${2:?the proxy port}"
        docker network inspect "$net" > /dev/null 2>&1 || docker network create --internal --label h2h=1 "$net" > /dev/null
        docker rm -f "$forwarder" > /dev/null 2>&1 || true
        docker run -d --rm --name "$forwarder" --label h2h=1 --network bridge --add-host host.docker.internal:host-gateway \
            --read-only --cap-drop ALL --security-opt no-new-privileges --memory 128m \
            -v "$here/forward.mjs:/forward.mjs:ro" "$image" node /forward.mjs "$port" host.docker.internal "$port" > /dev/null
        docker network connect --alias h2h-proxy "$net" "$forwarder"
        echo "the task network $net is up: the proxy is reachable as h2h-proxy:$port and nothing else is"
        ;;
    probe)
        port="${2:?the proxy port}"
        ok=0
        proxy="$(probe_from_net "http://h2h-proxy:$port/__h2h/stats")"
        public="$(probe_from_net "https://example.com")"
        publicip="$(probe_from_net "http://1.1.1.1")"
        hostgw="$(probe_from_net "http://host.docker.internal:$port/__h2h/stats")"
        echo "proxy by name: $proxy (wanted REACHED); a public name: $public, a public address: $publicip, the host's address: $hostgw (wanted blocked)"
        [ "$proxy" = REACHED ] && [ "$public" = blocked ] && [ "$publicip" = blocked ] && [ "$hostgw" = blocked ] || ok=1
        exit "$ok"
        ;;
    down)
        docker rm -f "$forwarder" > /dev/null 2>&1 || true
        docker network rm "$net" > /dev/null 2>&1 || true
        ;;
    *)
        echo "net.sh: unknown command $command" >&2
        exit 2
        ;;
esac
