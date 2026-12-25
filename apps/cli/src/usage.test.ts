import { describe, expect, it } from "vitest";

import { run } from "./cli";
import { EXIT } from "./client";
import type { Context } from "./commands";

const totals = (costMicrodollars: number) => {
    return { costMicrodollars, replies: 2, tokens: 300 };
};

const ANSWER = {
    breakdown: null as null | { by: string; items: object[]; truncated: boolean },
    days: [{ ...totals(1500), date: "2026-12-23" }],
    from: "2026-11-25",
    limits: [
        { kind: "messages", limit: 20, remaining: 17, resetsAt: Date.parse("2026-12-25T00:00:00Z") },
        { kind: "images", limit: 5, remaining: 5, resetsAt: null },
    ],
    to: "2026-12-24",
    total: totals(1_234_567),
};

const usage = async (argv: string[], answer: object = ANSWER) => {
    const urls: URL[] = [];
    const written = { stderr: "", stdout: "" };
    const writerTo = (stream: "stderr" | "stdout") => {
        return {
            write: (text: string) => {
                written[stream] += text;
            },
        };
    };
    const context = {
        fetch: async (url: string) => {
            urls.push(new URL(url));

            return Response.json(answer);
        },
        io: {
            env: { NO_COLOR: "1" },
            stderr: writerTo("stderr"),
            stdout: writerTo("stdout"),
        },
    } as unknown as Context;
    const code = await run(["usage", "--api-key", "nk_1", "--api-url", "https://x", ...argv], context);

    return { ...written, code, urls };
};

/** The printed lines, each table row as its cells joined by one space. */
const rowsOf = (stdout: string): string[] => stdout.split("\n").map((line) => line.split(" ").filter(Boolean).join(" "));

describe("neore usage", () => {
    it("prints the period, its total and what is left of the limits", async () => {
        const { code, stdout, urls } = await usage([]);

        expect(code).toBe(EXIT.ok);
        expect(`${urls[0]?.pathname}${urls[0]?.search}`).toBe("/api/v1/usage");
        expect(stdout).toContain("2026-11-25 to 2026-12-24: 2 replies, 300 tokens, $1.23\n");
        expect(rowsOf(stdout)).toEqual(expect.arrayContaining(["messages 17 20 2026-12-25 00:00", "images 5 5 -"]));
    });

    it("lists the days without asking the server for a breakdown", async () => {
        const { stdout, urls } = await usage(["--by", "day", "--days", "7"]);

        expect(urls[0]?.searchParams.get("by")).toBeNull();
        expect(urls[0]?.searchParams.get("days")).toBe("7");
        expect(rowsOf(stdout)).toContain("2026-12-23 2 300 $0.0015");
    });

    it("prints a breakdown, with a title that cannot restyle the terminal, and says when it was cut", async () => {
        const items = [
            { ...totals(20_000), id: "p1", name: "Site\u{1B}[31m" },
            { ...totals(0), id: "p2", name: null },
        ];
        const { stderr, stdout, urls } = await usage(["--by", "project"], { ...ANSWER, breakdown: { by: "project", items, truncated: true } });

        expect(urls[0]?.searchParams.get("by")).toBe("project");
        expect(stdout).toContain("PROJECT");
        expect(stdout).not.toContain("\u{1B}");
        expect(rowsOf(stdout)).toContain("p2 2 300 $0.00");
        expect(stderr).toContain("oldest days are left out");
    });

    it("counts requests, not replies, by model", async () => {
        const items = [{ costMicrodollars: 10_000, id: "small", name: "small", requests: 9, tokens: 40 }];
        const { stdout } = await usage(["--by", "model"], { ...ANSWER, breakdown: { by: "model", items, truncated: false } });

        expect(rowsOf(stdout)).toEqual(expect.arrayContaining(["MODEL REQUESTS TOKENS COST", "small 9 40 $0.01"]));
    });

    it("leaves the limits out for an account that has none, and prints the answer as it came with --json", async () => {
        const answer = { ...ANSWER, limits: null };

        const table = await usage([], answer);
        const json = await usage(["--json"], answer);

        expect(table.stdout).not.toContain("DAILY LIMIT");
        expect(JSON.parse(json.stdout)).toEqual(answer);
    });

    it.each([["--by", "chat"], ["--days", "0"], ["--days", "1.5"], ["extra"]])("refuses %s %s before any request", async (...argv) => {
        const { code, urls } = await usage(argv.filter((word): word is string => typeof word === "string"));

        expect(code).toBe(EXIT.usage);
        expect(urls).toHaveLength(0);
    });
});
