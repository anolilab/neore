import { describe, expect, it } from "vitest";

import { MAX_IMPORT_PER_REQUEST, pairOutcomes, reviewRows, rowsToSend, toRequestBody } from "./import-rows";

// Credential-shaped strings are assembled here, never written whole.
const TOKEN = ["Canary", "Token", "0123456789", "abcdef"].join("");
// The plain-http address of an otherwise public host: split so a formatter does not "fix" it to https.
const PLAIN_HTTP = ["http", "://docs.example.com/mcp"].join("");
const row = (name: string, url: string, protocol: "http" | "sse" = "http") => {
    return { name, protocol, url };
};

describe("reviewRows", () => {
    it("keeps a public https address ready and normalises it", () => {
        const [first] = reviewRows([row("docs", "https://Docs.Example.com/mcp")], []);

        expect(first).toMatchObject({ name: "docs", shownUrl: "https://docs.example.com/mcp", verdict: "ready" });
    });

    it("never offers a private, loopback, bare-host or plain http address for sending", () => {
        const rows = reviewRows(
            [
                row("a", "http://localhost:3000/mcp"),
                row("b", "https://127.0.0.1/mcp"),
                row("c", "https://intranet/mcp"),
                row("d", PLAIN_HTTP),
                row("e", "https://192.168.1.4/mcp"),
            ],
            [],
        );

        expect(rows.map((entry) => entry.verdict)).toStrictEqual(["needs_computer", "needs_computer", "needs_computer", "needs_computer", "needs_computer"]);
        expect(rowsToSend(rows)).toStrictEqual([]);
    });

    it("skips an address that may carry a key and does not show it", () => {
        const rows = reviewRows(
            [
                row("path", `https://h.example/mcp/${TOKEN}`),
                row("label", `https://${TOKEN}.example.com/`),
                row("query", `https://h.example/mcp?key=${TOKEN}`),
                row("login", `https://user:${TOKEN}@h.example/mcp`),
            ],
            [],
        );

        expect(rows.map((entry) => entry.verdict)).toStrictEqual(["may_carry_key", "may_carry_key", "may_carry_key", "may_carry_key"]);
        expect(JSON.stringify(rows)).not.toContain(TOKEN);
        expect(rows.every((entry) => entry.shownUrl === undefined)).toBe(true);
    });

    it("marks what is saved already, by address and by name as a run spells it, and what an earlier row takes", () => {
        const saved = [{ name: "My Docs", url: "https://docs.example.com/mcp" }];
        const rows = reviewRows(
            [
                row("renamed", "https://docs.example.com/mcp"),
                row("my_docs", "https://other.example.com/mcp"),
                row("fresh", "https://fresh.example.com/mcp"),
                row("FRESH", "https://second.example.com/mcp"),
                row("copy", "https://fresh.example.com/mcp"),
            ],
            saved,
        );

        expect(rows.map((entry) => entry.verdict)).toStrictEqual(["already_added", "name_taken", "ready", "name_taken", "already_added"]);
    });

    it("refuses an empty, hidden-character or reserved name", () => {
        const rows = reviewRows(
            [row("\u{202E} ", "https://a.example.com/mcp"), row("p_plugin", "https://b.example.com/mcp"), row("constructor", "https://c.example.com/mcp")],
            [],
        );

        expect(rows.map((entry) => entry.verdict)).toStrictEqual(["invalid_name", "reserved_name", "reserved_name"]);
    });
});

describe("what a request carries", () => {
    const many = Array.from({ length: MAX_IMPORT_PER_REQUEST + 5 }, (_, index) =>
        row(`server ${String(index)}`, `https://s${String(index)}.example.com/mcp`, "sse"),
    );

    it("is only ready rows, each as exactly a name, a protocol and an address", () => {
        const reviewed = [...reviewRows([row("local", "http://localhost/mcp")], []), ...reviewRows(many.slice(0, 3), [])];
        const body = toRequestBody(rowsToSend(reviewed));

        expect(body).toHaveLength(3);
        expect(body.map((entry) => Object.keys(entry))).toStrictEqual(body.map(() => ["name", "protocol", "url"]));
        expect(body.some((entry) => entry.url.includes("localhost"))).toBe(false);
    });

    it("holds the rows past one request's worth back, and says so instead of promising them", () => {
        const reviewed = reviewRows(many, []);

        expect(rowsToSend(reviewed)).toHaveLength(MAX_IMPORT_PER_REQUEST);
        expect(reviewed.slice(MAX_IMPORT_PER_REQUEST).map((entry) => entry.verdict)).toStrictEqual([
            "over_limit",
            "over_limit",
            "over_limit",
            "over_limit",
            "over_limit",
        ]);
    });
});

describe("pairOutcomes", () => {
    const sent = reviewRows([row("a", "https://a.example.com/mcp"), row("b", "https://b.example.com/mcp")], []);

    it("pairs the answers with the rows sent, by position", () => {
        expect(pairOutcomes(sent, [{ status: "written" }, { code: "needs_computer", status: "refused" }])).toStrictEqual([
            { code: undefined, name: "a", status: "written" },
            { code: "needs_computer", name: "b", status: "refused" },
        ]);
    });

    it("says nothing about any row when the counts differ", () => {
        expect(pairOutcomes(sent, [{ status: "written" }])).toBeUndefined();
    });
});
