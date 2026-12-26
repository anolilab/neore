/** The address ranges an organization lets its members in from: how an owner's entry is read, and whether an address lies in one. */
import ipaddr from "ipaddr.js";

import { WORKERS_ADDRESS } from "@neore/client-address";

/** Ranges one organization may keep: offices and VPN exits, not a list of people's homes. */
export const MAX_IP_RANGES = 100;

/** The widest range taken. A shorter prefix is half the internet, which is a mistake and no limit. */
const SHORTEST_PREFIX = { ipv4: 8, ipv6: 16 } as const;

const PREFIX = /^\d{1,3}$/u;

/** An address in the one form it is compared in: IPv4 written as IPv6 is IPv4. `null` for anything a person would not call an address (`127.1`, a zone). */
const addressOf = (text: string): ipaddr.IPv4 | ipaddr.IPv6 | null => {
    if (ipaddr.IPv4.isValidFourPartDecimal(text)) {
        return ipaddr.IPv4.parse(text);
    }

    if (text.includes("%") || !ipaddr.IPv6.isValid(text)) {
        return null;
    }

    const address = ipaddr.IPv6.parse(text);

    return address.isIPv4MappedAddress() ? address.toIPv4Address() : address;
};

const contains = (address: ipaddr.IPv4 | ipaddr.IPv6, range: string): boolean => {
    const [network, bits] = ipaddr.parseCIDR(range);

    return address.kind() === network.kind() && address.match(network as never, bits);
};

/**
 * An entry (`203.0.113.7`, `203.0.113.0/24`, `2001:db8::/48`) as it is stored: the network's own address and its length. `null` when it is no
 * range of public addresses: a private one never reaches Neore, so a rule with it would shut everybody out.
 */
export const canonicalRange = (entry: string): string | null => {
    const [text = "", prefix, ...rest] = entry.trim().split("/");
    const address = addressOf(text);

    if (address === null || rest.length > 0 || (prefix !== undefined && !PREFIX.test(prefix))) {
        return null;
    }

    const family = address.kind();
    const longest = family === "ipv4" ? 32 : 128;
    // The length of an IPv4 network that is written as IPv6 counts the 96 bits in front of it.
    const before = family === "ipv4" && text.includes(":") ? 96 : 0;
    const bits = prefix === undefined ? longest : Number(prefix) - before;

    if (bits < SHORTEST_PREFIX[family] || bits > longest || address.range() !== "unicast") {
        return null;
    }

    const network =
        family === "ipv4"
            ? ipaddr.IPv4.networkAddressFromCIDR(`${address.toString()}/${bits}`)
            : ipaddr.IPv6.networkAddressFromCIDR(`${address.toString()}/${bits}`);
    const range = `${network.toString()}/${bits}`;

    // Every Worker of every customer of Cloudflare calls from this one address.
    return contains(ipaddr.parse(WORKERS_ADDRESS), range) ? null : range;
};

/** Whether `address` lies in one of the stored ranges. What cannot be read lies in none. */
export const isInRanges = (address: string, ranges: ReadonlyArray<string>): boolean => {
    const parsed = addressOf(address);

    return parsed !== null && ranges.some((range) => ipaddr.isValidCIDR(range) && contains(parsed, range));
};

/**
 * Whether every address of the stored range `range` still lies in one of `kept`: a kept range of the same family, no longer in its prefix, that holds the
 * range's network address. So `/25` replaced by `/24` keeps it, and a single address that a kept range covers is kept. What cannot be read is not kept.
 */
export const isRangeKept = (range: string, kept: ReadonlyArray<string>): boolean => {
    if (!ipaddr.isValidCIDR(range)) {
        return false;
    }

    const [network, bits] = ipaddr.parseCIDR(range);

    return kept.some((candidate) => {
        if (!ipaddr.isValidCIDR(candidate)) {
            return false;
        }

        const [candidateNetwork, candidateBits] = ipaddr.parseCIDR(candidate);

        return candidateNetwork.kind() === network.kind() && candidateBits <= bits && network.match(candidateNetwork as never, candidateBits);
    });
};
