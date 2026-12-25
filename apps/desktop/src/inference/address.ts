/**
 * Where a registered inference server may be: this computer or a private network, never the internet. A name is checked again
 * when it is connected to ({@link lanLookup}), on the addresses it resolves to at that moment, so a name that later points at a
 * public address is refused then, not trusted from the day it was added.
 */
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup } from "node:dns";
import { BlockList, isIP } from "node:net";

/* eslint-disable sonarjs/no-hardcoded-ip -- the reserved private ranges themselves (RFC 1918, 4193, 4291, 6598) */
/** Network, prefix length and family. The fourth IPv4 range is what Tailscale and other overlay networks address machines from. */
const PRIVATE_NETWORKS = [
    ["10.0.0.0", 8, "ipv4"],
    ["127.0.0.0", 8, "ipv4"],
    ["172.16.0.0", 12, "ipv4"],
    ["192.168.0.0", 16, "ipv4"],
    ["100.64.0.0", 10, "ipv4"],
    ["::1", 128, "ipv6"],
    ["fc00::", 7, "ipv6"],
    ["fe80::", 10, "ipv6"],
] as const;
/* eslint-enable sonarjs/no-hardcoded-ip */

const privateList = (): BlockList => {
    const list = new BlockList();

    for (const [network, prefix, family] of PRIVATE_NETWORKS) {
        list.addSubnet(network, prefix, family);
    }

    return list;
};

const PRIVATE = privateList();

const MAPPED_IPV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu;
const BRACKETS = /^\[|\]$/gu;

/**
 * Whether an address is on this computer or a private network. IPv4 link-local (169.254.0.0/16) is not: no server is reached
 * there on purpose, and it is where cloud machines keep their metadata service.
 */
export const isPrivateAddress = (address: string): boolean => {
    // A link-local IPv6 address carries its interface after `%`.
    const bare = address.split("%", 1)[0] ?? "";
    const plain = MAPPED_IPV4.exec(bare)?.[1] ?? bare;
    const family = isIP(plain);

    return family !== 0 && PRIVATE.check(plain, family === 4 ? "ipv4" : "ipv6");
};

/** Whether a URL's host is an address, not a name, and not a private one. */
export const isLiteralOutsideLan = (hostname: string): boolean => {
    const host = hostname.replaceAll(BRACKETS, "");

    return isIP(host) !== 0 && !isPrivateAddress(host);
};

/** The code of a refusal by {@link lanLookup}. */
export const NOT_LAN = "ENOTLAN";

export const NOT_LAN_MESSAGE = "that address is not on this computer or a private network";

type LookupCallback = (error: NodeJS.ErrnoException | null, address: LookupAddress[] | string, family?: number) => void;

/** `dns.lookup` for a connection to a registered server: every address the name has must be private, or none is used. */
export const lanLookup = (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) {
            callback(error, []);

            return;
        }

        const [first] = addresses;

        if (first === undefined || addresses.some(({ address }) => !isPrivateAddress(address))) {
            callback(Object.assign(new Error(NOT_LAN_MESSAGE), { code: NOT_LAN }), []);

            return;
        }

        if (options.all) {
            callback(null, addresses);
        } else {
            callback(null, first.address, first.family);
        }
    });
};

/**
 * The base URL of an OpenAI-compatible server from what a person typed: `192.168.1.20:11434`, `https://gpu-box.local:8000/v1`.
 * No scheme reads as `http`, no path as `/v1`. Throws a sentence for the window.
 */
export const parseServerAddress = (typed: string): string => {
    const text = typed.trim();
    let url: URL;

    try {
        url = new URL(text.includes("://") ? text : `http://${text}`);
    } catch {
        throw new Error("enter an address such as 192.168.1.20:11434");
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("the address must start with http:// or https://");
    }

    if (url.username !== "" || url.password !== "") {
        throw new Error("put the key in its own field, not in the address");
    }

    if (isLiteralOutsideLan(url.hostname)) {
        throw new Error(NOT_LAN_MESSAGE);
    }

    let path = url.pathname;

    while (path.endsWith("/")) {
        path = path.slice(0, -1);
    }

    return `${url.origin}${path === "" ? "/v1" : path}`;
};
