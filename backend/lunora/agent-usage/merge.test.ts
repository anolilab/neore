/** The rows of several computers added up: the same answers count once, everything else adds up. */
import { describe, expect, it } from "vitest";

import { type ComputerRow, mergeComputers } from "./merge";

const row = (checkCode: string, extra: Partial<ComputerRow> = {}): ComputerRow => {
    return {
        agent: "claude",
        answers: 2,
        cacheRead: 100,
        cacheWrite1h: 20,
        cacheWrite5m: 10,
        checkCode,
        costMicrodollars: 500,
        date: "2026-12-30",
        input: 30,
        model: "claude-opus-5",
        origin: "outside",
        output: 40,
        reasoning: 5,
        ...extra,
    };
};

describe("mergeComputers", () => {
    it("counts the same answers on two of three computers once, and adds the third", () => {
        const { conflicts, rows } = mergeComputers([row("a"), row("a"), row("b", { answers: 1, input: 1000 })]);

        expect(conflicts).toBe(0);
        expect(rows).toStrictEqual([
            {
                agent: "claude",
                answers: 3,
                cacheRead: 200,
                cacheWrite1h: 40,
                cacheWrite5m: 20,
                costMicrodollars: 1000,
                costMissing: false,
                date: "2026-12-30",
                input: 1030,
                model: "claude-opus-5",
                origin: "outside",
                output: 80,
                reasoning: 10,
            },
        ]);
    });

    it.each([
        ["first", [row("a", { input: 99 }), row("a")]],
        ["last", [row("a"), row("a", { input: 99 })]],
    ])("keeps the higher of two rows with one code and other counts, and tells of it, when it comes %s", (_place, rows) => {
        const merged = mergeComputers(rows);

        expect(merged.conflicts).toBe(1);
        expect(merged.rows).toMatchObject([{ answers: 2, input: 99, output: 40 }]);
    });

    it("takes the known cost of the same answers, which is no conflict: the computers had different price lists", () => {
        const merged = mergeComputers([row("a"), row("a", { costMicrodollars: undefined })]);

        expect(merged.conflicts).toBe(0);
        expect(merged.rows).toMatchObject([{ costMicrodollars: 500, costMissing: false }]);
    });

    it("says that a sum is a floor when one computer's price is missing", () => {
        expect(mergeComputers([row("a"), row("b", { costMicrodollars: undefined })]).rows).toMatchObject([{ costMicrodollars: 500, costMissing: true }]);
    });

    it.each([
        ["first", [row("a", { origin: "neore" }), row("a")]],
        ["last", [row("a"), row("a", { origin: "neore" })]],
        ["with the lower counts", [row("a", { input: 99 }), row("a", { origin: "neore" })]],
    ])("counts the same answers once when only one computer knows them as Neore's, which comes %s", (_place, rows) => {
        const merged = mergeComputers([...rows, row("b", { answers: 1 })]);

        expect(merged.rows).toMatchObject([
            { answers: 2, origin: "neore" },
            { answers: 1, origin: "outside" },
        ]);
    });

    it("keeps days, agents and models apart whatever their codes, and origins by their codes, newest day first", () => {
        const { rows } = mergeComputers([
            row("a", { date: "2026-12-29" }),
            row("a"),
            row("b", { origin: "neore" }),
            row("a", { model: "claude-haiku-5" }),
            row("a", { agent: "codex", model: "gpt-5.4" }),
        ]);

        expect(rows.map(({ agent, date, model, origin }) => [date, agent, model, origin].join(" "))).toStrictEqual([
            "2026-12-30 claude claude-haiku-5 outside",
            "2026-12-30 claude claude-opus-5 neore",
            "2026-12-30 claude claude-opus-5 outside",
            "2026-12-30 codex gpt-5.4 outside",
            "2026-12-29 claude claude-opus-5 outside",
        ]);
    });
});
