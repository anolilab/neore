/** `GET /usage`: the period it covers, what it refuses, and the order and names of a breakdown. */
import type { HttpActionCtx } from "lunorash/server";
import { describe, expect, it, vi } from "vitest";

import { readUsage } from "./usage";

const NOW = Date.parse("2026-12-24T12:00:00Z");

const day = (date: string, replies: number) => {
    return { costMicrodollars: replies * 10, date, replies, tokens: replies * 100 };
};

const contextWith = (answers: { action?: unknown; breakdown?: unknown; limits?: unknown; timezone?: string }) => {
    const runQuery = vi.fn(async (reference: { __lunoraRef: string }, args: Record<string, unknown>) => {
        if (reference.__lunoraRef === "auth_functions:getUserSettings") {
            return answers.timezone === undefined ? null : { timezone: answers.timezone };
        }

        if ("toDate" in args) {
            return { days: [day("2026-11-01", 5), day("2026-12-18", 2), day("2026-12-24", 1)], trackingSince: "2026-10-01" };
        }

        return "fromDate" in args ? answers.breakdown : (answers.limits ?? { exempt: false, limits: [] });
    });
    const runAction = vi.fn(async () => answers.action);

    return { context: { runAction, runQuery } as unknown as HttpActionCtx, runAction, runQuery };
};

describe(readUsage, () => {
    it("sums only the days of the period, both ends included", async () => {
        const usage = await readUsage(contextWith({}).context, { days: "7" }, NOW);

        expect(usage).toMatchObject({ breakdown: null, from: "2026-12-18", to: "2026-12-24", trackingSince: "2026-10-01" });
        expect(usage.days.map(({ date }) => date)).toEqual(["2026-12-18", "2026-12-24"]);
        expect(usage.total).toEqual({ costMicrodollars: 30, replies: 3, tokens: 300 });
    });

    it.each([
        ["a length of zero", { days: "0" }],
        ["a length that is no number", { days: "week" }],
        ["more than a year", { days: "366" }],
        ["more than 90 days by model", { by: "model", days: "91" }],
        ["an unknown breakdown", { by: "chat" }],
    ])("refuses %s", async (_name, query) => {
        await expect(readUsage(contextWith({}).context, query, NOW)).rejects.toMatchObject({ code: "invalid_request" });
    });

    it("ends the period on the day it is in the account's time zone, which its replies are filed under", async () => {
        // 01:00 on the 25th in Tokyo.
        const { context, runQuery } = contextWith({ timezone: "Asia/Tokyo" });
        const usage = await readUsage(context, { days: "1" }, Date.parse("2026-12-24T16:00:00Z"));

        expect(usage).toMatchObject({ from: "2026-12-25", to: "2026-12-25" });
        expect(runQuery).toHaveBeenCalledWith(expect.anything(), { toDate: "2026-12-25" });
    });

    it("lists projects costliest first, with what no project accounts for and no name for one that cannot be opened", async () => {
        const totals = { replies: 1, tokens: 1 };
        const { context } = contextWith({
            breakdown: {
                noProject: { ...totals, costMicrodollars: 50 },
                projects: [
                    { ...totals, costMicrodollars: 10, projectKey: "p1", title: "Site" },
                    { ...totals, costMicrodollars: 90, projectKey: "p2" },
                ],
                total: { ...totals, costMicrodollars: 150 },
                truncated: false,
            },
        });
        const { breakdown } = await readUsage(context, { by: "project" }, NOW);

        expect(breakdown?.items.map(({ id, name }) => [id, name])).toEqual([
            ["p2", null],
            [null, "No project"],
            ["p1", "Site"],
        ]);
    });

    it("asks the gateway for the same period by model", async () => {
        const { context, runAction } = contextWith({
            action: { byModel: { big: { cost: 7, requests: 1, tokens: 2 }, small: { cost: 1, requests: 3, tokens: 9 } } },
        });
        const { breakdown } = await readUsage(context, { by: "model", days: "7" }, NOW);

        expect(runAction).toHaveBeenCalledWith(expect.anything(), { days: 7 });
        expect(breakdown?.items).toEqual([
            { costMicrodollars: 7, id: "big", name: "big", requests: 1, tokens: 2 },
            { costMicrodollars: 1, id: "small", name: "small", requests: 3, tokens: 9 },
        ]);
    });

    it("has no limits for an account that is exempt", async () => {
        const usage = await readUsage(contextWith({ limits: { exempt: true, limits: [] } }).context, {}, NOW);

        expect(usage.limits).toBeNull();
    });
});
