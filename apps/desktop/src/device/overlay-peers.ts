/**
 * The computers on the person's own Tailscale or NetBird network, for the "Other addresses" of a server: names and addresses to pick
 * from, read only when the person asks, from the network client installed here. The list goes to the local device window and nowhere else.
 * An address picked from it proves nothing: a connection to it still has to present the server's pinned key (`ssh_route.rs`).
 */
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { promisify } from "node:util";

export interface OverlayPeer {
    /** What can be typed as an address: the network's name for the computer, then its address there. */
    addresses: string[];
    name: string;
    network: "NetBird" | "Tailscale";
    online: boolean;
}

export interface OverlayResult {
    /** The networks that have a client here, whether or not it answered. */
    found: OverlayPeer["network"][];
    peers: OverlayPeer[];
}

const TIMEOUT_MS = 5000;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_PEERS = 200;
const TRAILING_DOT = /\.$/u;
/** The core's own rule for a server address (`Target::validate`). */
const ADDRESS = /^[\w:][\w.:-]{0,252}$/iu;

/** Absolute paths only: a program of the same name earlier on `PATH` is never run. */
const CLIENTS: Readonly<Record<OverlayPeer["network"], Readonly<Partial<Record<NodeJS.Platform, ReadonlyArray<string>>>>>> = {
    NetBird: {
        darwin: ["/usr/local/bin/netbird", "/opt/homebrew/bin/netbird"],
        linux: ["/usr/bin/netbird", "/usr/local/bin/netbird"],
        win32: [String.raw`C:\Program Files\NetBird\netbird.exe`],
    },
    Tailscale: {
        darwin: ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"],
        linux: ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/usr/sbin/tailscale"],
        win32: [String.raw`C:\Program Files\Tailscale\tailscale.exe`],
    },
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const addressesOf = (...values: unknown[]): string[] => {
    // NetBird writes an address with the network's prefix length (`100.90.1.2/16`).
    const found = values.map((value) => text(value).split("/", 1)[0]?.replace(TRAILING_DOT, "") ?? "");

    return [...new Set(found.filter((address) => ADDRESS.test(address)))];
};

const peerOf = (network: OverlayPeer["network"], name: string, online: boolean, addresses: string[]): OverlayPeer[] =>
    (addresses.length === 0 ? [] : [{ addresses, name: name === "" ? (addresses[0] ?? "") : name.slice(0, 100), network, online }]);

const tailscalePeers = (status: unknown): OverlayPeer[] => {
    const peers = isRecord(status) && isRecord(status.Peer) ? Object.values(status.Peer) : [];

    return peers.filter(isRecord).flatMap((peer) => {
        const ips: unknown[] = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs : [];

        return peerOf("Tailscale", text(peer.HostName), peer.Online === true, addressesOf(peer.DNSName, ...ips));
    });
};

const netbirdPeers = (status: unknown): OverlayPeer[] => {
    const details = isRecord(status) && isRecord(status.peers) && Array.isArray(status.peers.details) ? (status.peers.details as unknown[]) : [];

    return details.filter(isRecord).flatMap((peer) => {
        const fqdn = text(peer.fqdn);

        return peerOf("NetBird", fqdn.split(".", 1)[0] ?? "", peer.status === "Connected", addressesOf(fqdn, peer.netbirdIp));
    });
};

/** The peers in a client's `status --json`; none for output that is not what is expected. */
export const parsePeers = (network: OverlayPeer["network"], output: string): OverlayPeer[] => {
    let status: unknown;

    try {
        status = JSON.parse(output);
    } catch {
        return [];
    }

    const peers = network === "Tailscale" ? tailscalePeers(status) : netbirdPeers(status);

    return peers.toSorted((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)).slice(0, MAX_PEERS);
};

export interface OverlayIo {
    exists: (file: string) => Promise<boolean>;
    platform: NodeJS.Platform;
    /** Runs a client and answers its output. Rejects when it fails or takes too long. */
    run: (file: string, args: string[]) => Promise<string>;
}

const systemIo: OverlayIo = {
    exists: async (file) => {
        try {
            await access(file);

            return true;
        } catch {
            return false;
        }
    },
    platform: process.platform,
    run: async (file, args) => {
        // The Mac app's own binary opens its window unless it is told to be the command line.
        const { stdout } = await promisify(execFile)(file, args, { env: { ...process.env, TAILSCALE_BE_CLI: "1" }, maxBuffer: MAX_OUTPUT, timeout: TIMEOUT_MS, windowsHide: true });

        return stdout;
    },
};

const readNetwork = async (network: OverlayPeer["network"], io: OverlayIo): Promise<OverlayPeer[] | undefined> => {
    const files = CLIENTS[network][io.platform] ?? [];

    for (const file of files) {
        // eslint-disable-next-line no-await-in-loop -- the first one that is there is used
        if (await io.exists(file)) {
            try {
                // eslint-disable-next-line no-await-in-loop -- runs once: the loop ends here
                return parsePeers(network, await io.run(file, ["status", "--json"]));
            } catch {
                // Stopped, signed out or hanging: the client is here and lists nobody.
                return [];
            }
        }
    }

    return undefined;
};

export const readOverlayPeers = async (io: OverlayIo = systemIo): Promise<OverlayResult> => {
    const networks = ["Tailscale", "NetBird"] as const;
    const read = await Promise.all(networks.map(async (network) => await readNetwork(network, io)));

    return { found: networks.filter((_, index) => read[index] !== undefined), peers: read.flatMap((peers) => peers ?? []) };
};
