import { describe, expect, it } from "vitest";

import { isSafeReturnTo } from "./return-to";

describe("isSafeReturnTo", () => {
    it("accepts a chat path and nothing else", () => {
        expect(isSafeReturnTo("/chat/abc123")).toBe(true);
        expect(isSafeReturnTo("/chat/k57_abc-DEF")).toBe(true);
    });

    it.each([
        ["a protocol-relative address", "//evil.example"],
        ["an absolute address", "https://evil.example/chat/abc"],
        ["another page of the app", "/other"],
        ["the settings page", "/dashboard/settings/connectors"],
        ["a path that climbs out of the chat folder", "/chat/../other"],
        ["a path below the chat", "/chat/abc/def"],
        ["a chat path with a query", "/chat/abc?next=https://evil.example"],
        ["a chat path with a fragment", "/chat/abc#x"],
        ["a chat path with a backslash", String.raw`/chat/abc\evil`],
        ["a chat path with a line break", "/chat/abc\nSet-Cookie: x"],
        ["a chat path with a scheme smuggled in", "/chat/javascript:alert(1)"],
        ["the chat folder itself", "/chat/"],
        ["a chat path of more than 200 characters", `/chat/${"a".repeat(200)}`],
        ["an empty address", ""],
    ])("refuses %s", (_label, value) => {
        expect(isSafeReturnTo(value)).toBe(false);
    });

    it("refuses what is not text", () => {
        expect(isSafeReturnTo(undefined)).toBe(false);
        expect(isSafeReturnTo(null)).toBe(false);
        expect(isSafeReturnTo(42)).toBe(false);
        expect(isSafeReturnTo({})).toBe(false);
    });

    it("accepts a path of exactly 200 characters", () => {
        expect(isSafeReturnTo(`/chat/${"a".repeat(194)}`)).toBe(true);
    });
});
