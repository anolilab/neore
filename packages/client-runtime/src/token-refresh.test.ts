import { describe, expect, it } from "vitest";

import { tokenRefreshDelayMs, tokenSessionId, tokenStillValid } from "./token-refresh";

const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

const jwt = (claims: Record<string, unknown>) => `${encode({ alg: "EdDSA" })}.${encode(claims)}.signature`;

// A fixed "now" in seconds, so the arithmetic below reads directly.
const NOW_S = 1_800_000_000;
const at = (seconds: number) => seconds * 1000;

describe("tokenSessionId", () => {
    it("reads the web session a bearer names, and nothing from an app's grant or another string", () => {
        expect(tokenSessionId(jwt({ sid: "session-1" }))).toBe("session-1");
        expect(tokenSessionId(jwt({ gsid: "grant-1" }))).toBeUndefined();
        expect(tokenSessionId("not-a-jwt")).toBeUndefined();
    });
});

describe("tokenRefreshDelayMs", () => {
    it("renews at 80% of the token's own lifetime when it was just issued", () => {
        // A 15-minute token issued now: renew after 12 minutes.
        expect(tokenRefreshDelayMs(jwt({ exp: NOW_S + 900, iat: NOW_S }), at(NOW_S))).toBe(720_000);
    });

    it("renews sooner for a token that was already aged when this page received it", () => {
        // Issued 10 minutes ago, 5 minutes left: renew within 4 minutes, not 12.
        expect(tokenRefreshDelayMs(jwt({ exp: NOW_S + 300, iat: NOW_S - 600 }), at(NOW_S))).toBe(240_000);
    });

    it("never renews sooner than 30 seconds, even for an expired or nearly expired token", () => {
        expect(tokenRefreshDelayMs(jwt({ exp: NOW_S - 60, iat: NOW_S - 960 }), at(NOW_S))).toBe(30_000);
        expect(tokenRefreshDelayMs(jwt({ exp: NOW_S + 10, iat: NOW_S }), at(NOW_S))).toBe(30_000);
    });

    it("gives up when the claims cannot say when the token expires", () => {
        expect(tokenRefreshDelayMs("not-a-jwt", at(NOW_S))).toBeUndefined();
        expect(tokenRefreshDelayMs(jwt({ exp: NOW_S, iat: NOW_S + 900 }), at(NOW_S))).toBeUndefined();
        expect(tokenRefreshDelayMs(jwt({ sub: "user" }), at(NOW_S))).toBeUndefined();
    });
});

describe(tokenStillValid, () => {
    it("holds while more than a minute is left", () => {
        expect(tokenStillValid(jwt({ exp: NOW_S + 61, iat: NOW_S - 600 }), at(NOW_S), at(NOW_S))).toBe(true);
    });

    it("fails for an expired or nearly expired token, and for one whose claims can't say", () => {
        expect(tokenStillValid(jwt({ exp: NOW_S + 60, iat: NOW_S - 600 }), at(NOW_S), at(NOW_S))).toBe(false);
        expect(tokenStillValid(jwt({ exp: NOW_S - 1, iat: NOW_S - 900 }), at(NOW_S), at(NOW_S))).toBe(false);
        expect(tokenStillValid("not-a-jwt", at(NOW_S), at(NOW_S))).toBe(false);
        expect(tokenStillValid(jwt({ sub: "user" }), at(NOW_S), at(NOW_S))).toBe(false);
    });

    it("counts the time since the read against the token's lifetime, so a device clock behind the server's keeps no expired token", () => {
        // A 15-minute token minted for a read 14.5 minutes ago, on a device whose clock is 10 minutes behind:
        // by that clock it has 10.5 minutes left, by its lifetime 30 seconds.
        const minted = NOW_S - 870 + 600;

        expect(tokenStillValid(jwt({ exp: minted + 900, iat: minted }), at(NOW_S - 870), at(NOW_S))).toBe(false);
    });
});
