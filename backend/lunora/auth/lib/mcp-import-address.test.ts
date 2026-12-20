/**
 * The address and name rules of an MCP server import. The address table is the one the computer's reader pins in
 * `packages/device-core/src/mcp_import/address.rs`: the two must agree, so a row changes in both.
 */

/* eslint-disable no-template-curly-in-string -- test data: a variable reference the import must refuse, never expanded */
import { describe, expect, it } from "vitest";

import { classifyImportUrl, cleanImportName, comparableUrl, importNameKey, isReservedImportName, keyLike } from "./mcp-import-address";

/** The scheme the import must refuse, spelt apart so no lint rule rewrites the test data. */
const PLAIN = "http";

/** A secret-looking string, assembled here so no literal in the source looks like one. */
const token = (tag: string): string => `${tag}${"k3J9x".repeat(6)}`;

describe("keyLike", () => {
    const long = token("t");

    it.each([
        [long, true],
        ["123e4567-e89b-12d3-a456-426614174000", true],
        ["a1b2c3d4e5f6a1b2c3d4", true],
        ["a1b2c3d4e5f6a1b2c3d", false],
        ["v1", false],
        ["mcp", false],
        ["sse", false],
        ["streamable-http-endpoint", false],
        ["12345678901234567890", false],
        ["abcdefghijklmnopqrst", false],
        ["a1b2c3d4e5f6a1b2c3d4.", false],
        ["", false],
    ])("%s -> %s", (part, expected) => {
        expect(keyLike(part)).toBe(expected);
    });
});

describe("classifyImportUrl", () => {
    const long = token("t");
    const ok = (url: string) => {
        return { ok: true, url };
    };
    const refused = (code: string) => {
        return { code, ok: false };
    };

    it.each([
        ["https://docs.example.com/mcp", ok("https://docs.example.com/mcp")],
        ["HTTPS://Docs.Example.com:8443/a/b", ok("https://docs.example.com:8443/a/b")],
        ["https://example.com", ok("https://example.com")],
        ["https://example.com.", ok("https://example.com")],
        ["https://example.com/v1/mcp/sse", ok("https://example.com/v1/mcp/sse")],
        ["https://8.8.8.8/mcp", ok("https://8.8.8.8/mcp")],
        ["https://user:pw@example.com/mcp", refused("may_carry_key")],
        ["https://user@example.com/mcp", refused("may_carry_key")],
        ["https://@example.com/mcp", refused("may_carry_key")],
        ["https://example.com/mcp?x=1", refused("may_carry_key")],
        ["https://example.com/mcp?", refused("may_carry_key")],
        ["https://example.com/mcp#frag", refused("may_carry_key")],
        [`${PLAIN}://example.com/mcp`, refused("needs_computer")],
        ["https://localhost/mcp", refused("needs_computer")],
        ["https://intranet/mcp", refused("needs_computer")],
        ["https://box.local/mcp", refused("needs_computer")],
        ["https://a.localhost/mcp", refused("needs_computer")],
        ["https://box.internal/mcp", refused("needs_computer")],
        ["https://nas.home.arpa/mcp", refused("needs_computer")],
        ["https://127.0.0.1/mcp", refused("needs_computer")],
        ["https://10.1.2.3/mcp", refused("needs_computer")],
        ["https://192.168.0.5/mcp", refused("needs_computer")],
        ["https://172.20.0.5/mcp", refused("needs_computer")],
        ["https://169.254.169.254/mcp", refused("needs_computer")],
        ["https://100.64.0.1/mcp", refused("needs_computer")],
        ["https://198.18.0.1/mcp", refused("needs_computer")],
        ["https://224.0.0.1/mcp", refused("needs_computer")],
        ["https://0.0.0.0/mcp", refused("needs_computer")],
        ["https://[::1]/mcp", refused("needs_computer")],
        ["https://[fe80::1]:8443/mcp", refused("needs_computer")],
        ["https://2130706433/mcp", refused("bad_address")],
        ["https://0x7f.1/mcp", refused("bad_address")],
        ["https://127.1/mcp", refused("bad_address")],
        ["https://8.8.8.010/mcp", refused("bad_address")],
        ["https://012.0.0.1/mcp", refused("bad_address")],
        ["https://8.8.0.8/mcp", ok("https://8.8.0.8/mcp")],
        ["https://example.com:99999/mcp", refused("bad_address")],
        ["https://example.com:/mcp", refused("bad_address")],
        ["https://exa mple.com/mcp", refused("bad_address")],
        [String.raw`https://exa\mple.com/mcp`, refused("bad_address")],
        ["https://exämple.com/mcp", refused("bad_address")],
        ["https://a..com/mcp", refused("bad_address")],
        ["https:///mcp", refused("bad_address")],
        ["ftp://example.com/mcp", refused("bad_address")],
        ["file:///etc/passwd", refused("bad_address")],
        ["example.com/mcp", refused("bad_address")],
        ["", refused("bad_address")],
        ["${BASE}/mcp", refused("bad_address")],
        ["https://example.com/${PATH}", refused("bad_address")],
        ["https://example.com/$TENANT/mcp", refused("bad_address")],
        [`https://example.com/mcp/${long}`, refused("may_carry_key")],
        [`https://${long}.example.com/`, refused("may_carry_key")],
        [`https://example.com/mcp?key=${long}`, refused("may_carry_key")],
        [`https://u:${long}@example.com/`, refused("may_carry_key")],
        [`https://example.com/${"a".repeat(2100)}`, refused("bad_address")],
        [`https://example.com/mcp/${["Ab1Cd2Ef3Gh4", "Ij5Kl6Mn7Op8", "Qr9St0Uv1Wx2"].join(".")}`, refused("may_carry_key")],
        [`https://example.com/s/Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8=/mcp`, refused("may_carry_key")],
        [`https://example.com/s/Ab%5FCd2Ef3Gh4Ij5Kl6Mn7Op8%5F/mcp`, refused("may_carry_key")],
        [`https://example.com/mcp;apikey=${["Ab1Cd2Ef3", "Gh4Ij5Kl6"].join("")}`, refused("may_carry_key")],
        [`https://example.com/key:${["Ab1Cd2Ef3", "Gh4Ij5Kl6Mn7"].join("")}`, refused("may_carry_key")],
    ])("%s", (raw, expected) => {
        expect(classifyImportUrl(raw)).toStrictEqual(expected);
    });
});

describe("names", () => {
    it("loses hidden characters and is cut to 64", () => {
        expect(cleanImportName("  ok\u{E0049}\u{AD}\u{3164}\u{FE0F}\u{202E}\u{7} ")).toBe("ok");
        expect([...cleanImportName("n".repeat(100))]).toHaveLength(64);
        expect(cleanImportName("\u{200B}  ")).toBe("");
    });

    it("is compared the way a run spells a server, and the reserved names are found on that form", () => {
        expect(importNameKey("My Server")).toBe(importNameKey("my_server"));
        expect(importNameKey("日本")).toBe("__");
        expect([...importNameKey("n".repeat(100))]).toHaveLength(64);

        for (const [name, reserved] of [
            ["p_notes", true],
            ["P_Notes", true],
            ["P-notes", false],
            ["P&L", false],
            ["__proto__", true],
            ["Constructor", true],
            ["prototype", true],
            ["toString", true],
            ["ValueOf", true],
            ["hasOwnProperty", true],
            ["pnotes", false],
            ["notes", false],
        ] as const) {
            expect(isReservedImportName(name), name).toBe(reserved);
        }
    });
});

describe("comparableUrl", () => {
    it("spells a saved address and an imported one alike, and never throws", () => {
        expect(comparableUrl("https://Docs.Example.com:443/mcp")).toBe(comparableUrl("https://docs.example.com/mcp"));
        expect(comparableUrl("https://example.com")).toBe(comparableUrl("https://example.com/"));
        expect(comparableUrl("https://example.com./mcp")).toBe(comparableUrl("https://example.com/mcp"));
        expect(comparableUrl("https://example.com/mcp?x=1")).not.toBe(comparableUrl("https://example.com/mcp"));
        expect(comparableUrl("not a url")).toBe("not a url");
    });
});
