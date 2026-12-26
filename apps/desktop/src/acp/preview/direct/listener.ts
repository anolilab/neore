/**
 * Where the person's other computers reach a shared preview directly: a listener on each of this computer's private addresses, its local network's and those of
 * Tailscale or NetBird, for as long as the share lasts. Never on an address the internet can reach, and never on all of them at once.
 *
 * Whoever connects is nobody until the handshake shows that it holds the share's key (`secure-link.ts`).
 */
import { once } from "node:events";
import type { AddressInfo, Server, Socket } from "node:net";
import net, { isIPv4, isIPv6 } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { networkInterfaces } from "node:os";

import { MAX_VIEWERS } from "@neore/preview-wire/limits";

import { isPrivateAddress } from "../../../inference/address";
import type { Link } from "../link";
import { acceptDirect } from "./secure-link";
import { guarded } from "../../../guarded";

export interface Place {
    address: string;
    port: number;
}

/** More than a computer has, and few enough to try at once. */
export const MAX_PLACES = 8;
/** Who has not shown the key yet, at once. One more takes the place of another ({@link DirectListener}), so nobody can keep the person's own computer out by waiting. */
const MAX_STRANGERS = 8;

/** The networks of containers and virtual machines on this computer itself: no other computer is there. */
const OWN_NETWORK = /^(?:docker|br-|veth[\da-f]|virbr|vmnet|vboxnet|bridge|vEthernet \((?:WSL|Default Switch))/u;
/** IPv6 only as a unique local address (RFC 4193): written out in full, and not an IPv4 address in disguise. */
const UNIQUE_LOCAL = /^f[cd][\da-f]{2}:[\da-f:]+$/iu;

/** Whether another computer of the person's can be there: a private address, and none of this computer's own. */
export const isPlaceAddress = (address: string): boolean => (isIPv4(address) ? isPrivateAddress(address) && !address.startsWith("127.") : isIPv6(address) && UNIQUE_LOCAL.test(address));

/** The addresses to listen on: private ones of real networks. A link-local address means nothing without the network it is on, which only this computer knows. */
export const placesToListen = (interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): string[] =>
    Object.entries(interfaces)
        .flatMap(([name, list]) => (OWN_NETWORK.test(name) ? [] : (list ?? [])))
        .filter(({ address, internal }) => !internal && isPlaceAddress(address))
        .map(({ address }) => address)
        // IPv4 first: those are the ones that reach across an office or a home.
        .toSorted((a, b) => Number(a.includes(":")) - Number(b.includes(":")))
        .slice(0, MAX_PLACES);

export interface DirectListener {
    close: () => void;
    /** Where it listens now. */
    places: () => Place[];
    /** Looks at the networks again: a computer moves between them. */
    refresh: () => Promise<void>;
}

export interface ListenerOptions {
    addresses?: () => string[];
    key: Uint8Array;
    log: (message: string) => void;
    /** Another computer of the person's is connected. */
    onLink: (link: Link) => void;
    share: string;
}

export const listenDirect = (options: ListenerOptions): DirectListener => {
    const { addresses = placesToListen, key, log, onLink, share } = options;
    const servers = new Map<string, Server>();
    /** With the address each came from, the first one first. */
    const strangers = new Map<Socket, string>();
    const links = new Set<Link>();
    const state = { isClosed: false };

    /** Ends the one that waited longest of those from the address that has the most. */
    const makeRoom = (): void => {
        const counts = new Map<string, number>();

        for (const address of strangers.values()) {
            counts.set(address, (counts.get(address) ?? 0) + 1);
        }

        const most = Math.max(...counts.values());

        for (const [socket, address] of strangers) {
            if (counts.get(address) === most) {
                strangers.delete(socket);
                socket.destroy();

                return;
            }
        }
    };

    const welcome = async (socket: Socket): Promise<void> => {
        const from = socket.remoteAddress ?? "";

        if (!isPrivateAddress(from) || state.isClosed || links.size >= MAX_VIEWERS) {
            socket.destroy();

            return;
        }

        if (strangers.size >= MAX_STRANGERS) {
            makeRoom();
        }

        strangers.set(socket, from);

        try {
            const link = await acceptDirect(socket, { key, share });

            if (state.isClosed || links.size >= MAX_VIEWERS) {
                link.close();

                return;
            }

            links.add(link);
            socket.on("close", () => links.delete(link));
            onLink(link);
        } catch {
            // Somebody else, or somebody who left.
        } finally {
            strangers.delete(socket);
        }
    };

    const listen = async (address: string): Promise<void> => {
        const server = net.createServer({ pauseOnConnect: true }, guarded(welcome, (_error, socket) => {
                socket.destroy();
            }));

        servers.set(address, server);
        server.on("error", () => {
            if (servers.get(address) === server) {
                servers.delete(address);
            }

            server.close();
        });
        server.listen({ exclusive: true, host: address, port: 0 });

        try {
            await once(server, "listening");
        } catch {
            // The address went away again.
        }

        if (state.isClosed) {
            server.close();
        }
    };

    return {
        close: () => {
            state.isClosed = true;

            for (const server of servers.values()) {
                server.close();
            }

            for (const socket of strangers.keys()) {
                socket.destroy();
            }

            for (const link of links) {
                link.close();
            }

            servers.clear();
            links.clear();
        },
        places: () =>

            [...servers].flatMap(([address, server]) => {
                const bound = server.address() as AddressInfo | null;

                return bound === null ? [] : [{ address, port: bound.port }];
            }),
        refresh: async () => {
            if (state.isClosed) {
                return;
            }

            const wanted = new Set(addresses());

            for (const [address, server] of servers) {
                if (wanted.has(address)) {
                    continue;
                }

                servers.delete(address);
                server.close();
            }

            const fresh = [...wanted].filter((address) => !servers.has(address));

            await Promise.all(fresh.map(async (address) => await listen(address)));

            if (fresh.length > 0) {
                log(`[preview] direct connections on ${String(servers.size)} addresses`);
            }
        },
    };
};
