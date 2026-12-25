import { isOnServer, serverHostOf } from "@neore/backend/source-control/repo-address";

import type { HostInfo } from "../components/host-info";

/** One host Develop can read for the account, as `getDevelopHost` lists it. */
export interface DevelopHost {
    /** What the names of the repositories on it start with; `null` for the connector's host, whose names start with their owner. */
    address: string | null;
    connected: boolean;
    host: HostInfo;
}

/** The hosts of an answer. One from a backend that knows a single host names only that one. */
export const hostsOf = (data: { connected: boolean; host: HostInfo; hosts?: DevelopHost[] }): DevelopHost[] =>
    data.hosts ?? [{ address: null, connected: data.connected, host: data.host }];

/**
 * The host a page is about: the one its repository is on, else the one picked, else the first that is connected. A server the account
 * has not connected (any more) has none: `undefined`, and the page says so instead of asking another host.
 */
export const hostFor = (hosts: ReadonlyArray<DevelopHost>, repo: string | undefined, picked: string | undefined): DevelopHost | undefined => {
    if (repo !== undefined) {
        return (
            hosts
                .filter((host) => host.address !== null && isOnServer(repo, host.address))
                // A server can be mounted under another's address: the longer one is the closer one.
                .toSorted((left, right) => (right.address?.length ?? 0) - (left.address?.length ?? 0))
                .at(0) ?? (serverHostOf(repo) === null ? hosts.find((host) => host.address === null) : undefined)
        );
    }

    return picked === undefined ? (hosts.find((host) => host.connected) ?? hosts[0]) : hosts.find((host) => host.address === picked);
};

/** What to call a host among several: two servers can run the same thing, so a server is named with its address. */
export const hostNameOf = ({ address, host }: DevelopHost): string => (address === null ? host.label : `${host.label} · ${address}`);
