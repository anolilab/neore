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

tcp_from_net() {
    # Prints REACHED when a container on the closed network can open a TCP connection to the address and port, else blocked.
    docker run --rm --network "$net" "$image" node -e "
        const socket = require('node:net').connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 3000 });
        socket.on('connect', () => { console.log('REACHED'); socket.destroy(); });
        socket.on('error', () => console.log('blocked'));
        socket.on('timeout', () => { console.log('blocked'); socket.destroy(); });
    " "$1" "$2" 2> /dev/null
}

probe_from_net() {
    # Prints the word REACHED or blocked, from a container on the closed network, for one URL.
    docker run --rm --network "$net" --add-host host.docker.internal:host-gateway "$image" node -e "
        fetch(process.argv[1], { signal: AbortSignal.timeout(8000) }).then(() => console.log('REACHED'), () => console.log('blocked'));
    " "$1" 2> /dev/null
}

case "$command" in
    up)
        port="${2:?the proxy port}"
        # `isolated`: the bridge gets no address on the host side where a service of the VM could be reached; where this Docker does not know the option, the plain internal
        # network is made, and `probe` is what says whether the gateway is closed.
        # An existing network is kept only when it has the isolated gateway too; otherwise it is made again.
        if docker network inspect "$net" > /dev/null 2>&1 \
            && ! docker network inspect -f '{{json .Options}}' "$net" | grep -q '"com.docker.network.bridge.gateway_mode_ipv4":"isolated"'; then
            docker rm -f "$forwarder" > /dev/null 2>&1 || true
            docker network rm "$net" > /dev/null
        fi
        docker network inspect "$net" > /dev/null 2>&1 \
            || docker network create --internal --label h2h=1 -o com.docker.network.bridge.gateway_mode_ipv4=isolated -o com.docker.network.bridge.gateway_mode_ipv6=isolated "$net" > /dev/null 2>&1 \
            || docker network create --internal --label h2h=1 "$net" > /dev/null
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
        # Fail closed: an inspect that fails, a gateway that is not an address, or a network without the isolated mode AND without a gateway to probe is a failed probe.
        if inspected="$(docker network inspect -f '{{range .IPAM.Config}}{{println .Gateway}}{{end}}|{{json .Options}}' "$net" 2> /dev/null)"; then
            # A network made without a gateway prints Go's name for the empty address, `invalid IP`: that is no address to probe.
            gateways="$(printf '%s' "${inspected%%|*}" | sed 's/invalid IP//g')"
            options="${inspected#*|}"
        else
            gateways=""
            options=""
            ok=1
        fi
        gate="none"
        for gateway in $gateways; do
            case "$gateway" in
                *[!0-9.]*) gate="UNREADABLE:$gateway"; ok=1; continue ;;
            esac
            # The gateway of the network is an address on the VM: nothing that listens there (ssh, the docker daemon, a web server, the proxy's own port) may answer.
            [ "$gate" = none ] && gate="blocked"
            for gateport in 22 80 443 2375 2376 "$port"; do
                [ "$(tcp_from_net "$gateway" "$gateport")" = blocked ] || gate="REACHED:$gateway:$gateport"
            done
        done
        if [ "$gate" = none ]; then
            # No gateway to probe is closed only when the network says it was made without one.
            case "$options" in
                *'"com.docker.network.bridge.gateway_mode_ipv4":"isolated"'*) ;;
                *) gate="NO-GATEWAY-BUT-NOT-ISOLATED"; ok=1 ;;
            esac
        fi
        echo "proxy by name: $proxy (wanted REACHED); a public name: $public, a public address: $publicip, the host's address: $hostgw, the network's gateway: $gate (wanted blocked, or none on an isolated network)"
        [ "$proxy" = REACHED ] && [ "$public" = blocked ] && [ "$publicip" = blocked ] && [ "$hostgw" = blocked ] && { [ "$gate" = blocked ] || [ "$gate" = none ]; } || ok=1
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
