/* eslint-disable sonarjs/no-hardcoded-ip -- public addresses are what is judged here, and the ranges kept for examples are refused */
import { describe, expect, it } from "vitest";

import { canonicalRange, isInRanges } from "./ip-ranges";

describe(canonicalRange, () => {
    it.each([
        ["203.0.113.7", null],
        ["198.18.0.1", null],
        ["8.8.8.8", "8.8.8.8/32"],
        [" 8.8.8.8/24 ", "8.8.8.0/24"],
        ["8.0.0.0/8", "8.0.0.0/8"],
        ["::ffff:8.8.8.8", "8.8.8.8/32"],
        ["::ffff:8.8.8.0/120", "8.8.8.0/24"],
        ["2001:4860:4860::8888", "2001:4860:4860::8888/128"],
        ["2001:4860:4860:0:0:0:0:8888/48", "2001:4860:4860::/48"],
    ])("reads %j as %j", (entry, range) => {
        expect(canonicalRange(entry)).toBe(range);
    });

    it.each([
        "",
        "/",
        "acme.com",
        "8.8",
        "010.8.8.8",
        "0x8.8.8.8",
        "8.8.8.8/",
        "8.8.8.8/33",
        "8.8.8.8/-1",
        "8.8.8.8/7",
        "8.8.8.8/24/24",
        "0.0.0.0/0",
        "::/0",
        "2000::/3",
        "::ffff:8.8.8.8/64",
        "fe80::1%eth0",
    ])("refuses %j", (entry) => {
        expect(canonicalRange(entry)).toBeNull();
    });

    it.each(["10.0.0.0/8", "192.168.1.0/24", "172.16.0.1", "127.0.0.1", "169.254.1.1", "100.64.0.1", "224.0.0.1", "fd00::/16", "::1"])(
        "refuses %s, which no request comes from",
        (entry) => {
            expect(canonicalRange(entry)).toBeNull();
        },
    );

    it.each(["2a06:98c0:3600::103", "2a06:98c0::/32"])("refuses %s, where every Worker of Cloudflare calls from", (entry) => {
        expect(canonicalRange(entry)).toBeNull();
    });
});

describe(isInRanges, () => {
    const RANGES = ["8.8.8.0/24", "2001:4860::/32"];

    it.each(["8.8.8.255", "::ffff:8.8.8.1", "2001:4860:1::1"])("holds %s", (address) => {
        expect(isInRanges(address, RANGES)).toBe(true);
    });

    it.each(["8.8.9.0", "2001:4861::1", "", "unknown", "8.8.8.0/24"])("does not hold %j", (address) => {
        expect(isInRanges(address, RANGES)).toBe(false);
    });

    it("passes over an entry it cannot read", () => {
        expect(isInRanges("8.8.8.8", ["anywhere", "0.0.0.0/33"])).toBe(false);
        expect(isInRanges("8.8.8.8", ["anywhere", ...RANGES])).toBe(true);
    });
});
