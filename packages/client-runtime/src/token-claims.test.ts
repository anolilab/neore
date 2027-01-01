import { describe, expect, it } from "vitest";

import { namesReplacedSession, tokenExpiry, tokenSessionId, tokenSubject, tokenUserId } from "./token-claims";

const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

const jwt = (claims: unknown) => `${encode({ alg: "EdDSA" })}.${encode(claims)}.signature`;

describe("a token's claims", () => {
    it("are read by their names", () => {
        const token = jwt({ exp: 1_800_000_000, sid: "session-1", sub: "user-1" });

        expect(tokenExpiry(token)).toBe(1_800_000_000);
        expect(tokenSessionId(token)).toBe("session-1");
        expect(tokenUserId(token)).toBe("user-1");
        expect(tokenSubject(token)).toBe("user-1");
    });

    it.each(["not-a-jwt", "x.%%%.y", jwt(null), jwt({ exp: "soon", gsid: "grant-1", sub: 42 })])(
        "are none in %j, whose subject is the token itself",
        (token) => {
            expect(tokenExpiry(token)).toBeUndefined();
            expect(tokenSessionId(token)).toBeUndefined();
            expect(tokenUserId(token)).toBeUndefined();
            expect(tokenSubject(token)).toBe(token);
        },
    );

    it.each([null, undefined, ""])("names no account without a token (%j)", (token) => {
        expect(tokenUserId(token)).toBeUndefined();
    });

    it("has no subject without a token", () => {
        expect(tokenSubject(null)).toBeNull();
    });
});

describe(namesReplacedSession, () => {
    const session = { id: "new", userId: "user" };

    it.each([
        ["the person's earlier session", { sid: "old", sub: "user" }, true],
        ["the open session", { sid: "new", sub: "user" }, false],
        ["another person's session", { sid: "old", sub: "someone-else" }, false],
        ["no session", { sub: "user" }, false],
    ])("tells a bearer that names %s", (_what, claims, expected) => {
        expect(namesReplacedSession(jwt(claims), session)).toBe(expected);
    });
});
