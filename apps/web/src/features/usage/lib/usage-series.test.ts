import { describe, expect, it } from "vitest";

import type { UsageDayModel } from "./usage-series";
import { bucketsOf, buildSeries, makerKeyOf, niceCeiling } from "./usage-series";

const row = (overrides: Partial<UsageDayModel> = {}): UsageDayModel => {
    return { completionTokens: 10, costMicrodollars: 1000, date: "2026-12-10", modelId: "anthropic/claude-a", promptTokens: 90, requestCount: 1, ...overrides };
};

const resolve = (id: string) => (id === "x/known" ? { maker: "Google", name: "Known" } : {});

describe("makerKeyOf", () => {
    it("takes the catalogue's maker first, then the id's own prefix, and groups the rest", () => {
        expect(makerKeyOf("x/known", { maker: "Google" })).toBe("google");
        expect(makerKeyOf("openai/gpt-5", {})).toBe("openai");
        expect(makerKeyOf("moonshotai/kimi", {})).toBe("other");
        expect(makerKeyOf("no-slash", {})).toBe("other");
    });

    it("matches the maker's name however it is written", () => {
        expect(makerKeyOf("a/b", { maker: "xAI" })).toBe("xai");
        expect(makerKeyOf("a/b", { maker: "Open AI" })).toBe("openai");
    });
});

describe("a missing price", () => {
    it("marks the day, the maker, the model and the total it is part of, and nothing else", () => {
        const rows = [row({ costMissing: true, date: "2026-12-09" }), row({ date: "2026-12-10", modelId: "openai/gpt-5" })];
        const series = buildSeries(rows, { days: 7, metric: "cost", resolve, today: "2026-12-11" });
        const missing = (entries: { costMissing: boolean }[]) => entries.map((entry) => entry.costMissing);

        expect(series.costMissing).toBe(true);
        expect(series.makers.filter((maker) => maker.costMissing).map((maker) => maker.key)).toEqual(["anthropic"]);
        expect(series.models.filter((model) => model.costMissing).map((model) => model.id)).toEqual(["anthropic/claude-a"]);
        expect(missing(bucketsOf(series, 1))).toEqual([false, false, false, false, true, false, false]);
        expect(missing(bucketsOf(series, 7))).toEqual([true]);
    });
});

describe("buildSeries", () => {
    const rows = [
        row({ costMicrodollars: 3000, date: "2026-12-09" }),
        row({ costMicrodollars: 1000, date: "2026-12-10", modelId: "openai/gpt-5", requestCount: 2 }),
        row({ costMicrodollars: 500, date: "2026-12-10", modelId: "moonshotai/kimi" }),
        row({ costMicrodollars: 250, date: "2026-12-11", modelId: "x/known" }),
    ];

    it("counts every row once: the total is the sum of the rows, whatever the window", () => {
        for (const days of [7, 30, 90]) {
            const series = buildSeries(rows, { days, metric: "cost", resolve, today: "2026-12-11" });

            expect(series.total).toBe(4750);
            expect(series.totals.reduce((sum, value) => sum + value, 0)).toBe(4750);
            expect(series.requests).toBe(5);
            expect(series.makers.reduce((sum, maker) => sum + maker.value, 0)).toBe(4750);
            expect(series.models.reduce((sum, model) => sum + model.value, 0)).toBe(4750);
        }
    });

    it("keeps each maker's colour whatever the window and the metric", () => {
        const tokenOf = (days: number, metric: "cost" | "tokens") =>
            Object.fromEntries(buildSeries(rows, { days, metric, resolve, today: "2026-12-11" }).makers.map((maker) => [maker.key, maker.token]));

        expect(tokenOf(7, "cost")).toEqual(tokenOf(90, "tokens"));
        expect(tokenOf(7, "cost")).toMatchObject({ anthropic: "--chart-2", google: "--chart-3", openai: "--chart-1" });
    });

    it("draws every day of the window, with the empty ones at zero", () => {
        const series = buildSeries(rows, { days: 7, metric: "cost", resolve, today: "2026-12-11" });

        expect(series.days).toEqual(["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]);
        expect(series.totals).toEqual([0, 0, 0, 0, 3000, 1500, 250]);
    });

    it("widens the axis for a row outside the window instead of dropping it", () => {
        const series = buildSeries([row({ date: "2026-12-12" }), row({ date: "2026-11-01" })], { days: 7, metric: "cost", resolve, today: "2026-12-11" });

        expect(series.total).toBe(2000);
        expect(series.days[0]).toBe("2026-11-01");
        expect(series.days.at(-1)).toBe("2026-12-12");
    });

    it("stacks the makers in a fixed order and lists them by size", () => {
        const series = buildSeries(rows, { days: 7, metric: "cost", resolve, today: "2026-12-11" });

        expect(series.stack.map((band) => band.key)).toEqual(["anthropic", "openai", "google", "other"]);
        expect(series.makers.map((maker) => maker.key)).toEqual(["anthropic", "openai", "other", "google"]);
    });

    it("measures tokens as input plus output, and names the models", () => {
        const series = buildSeries(rows, { days: 7, metric: "tokens", resolve, today: "2026-12-11" });

        expect(series.total).toBe(400);
        expect(series.models.find((model) => model.id === "x/known")).toMatchObject({ cost: 250, name: "Known", tokens: 100 });
    });

    it("is empty and zero without rows", () => {
        expect(buildSeries([], { days: 30, metric: "cost", resolve, today: "2026-12-11" })).toMatchObject({ empty: true, makers: [], total: 0 });
    });
});

describe("bucketsOf", () => {
    const rows = [
        row({ costMicrodollars: 3000, date: "2026-12-04" }),
        row({ costMicrodollars: 1000, date: "2026-12-05", modelId: "openai/gpt-5" }),
        row({ costMicrodollars: 500, date: "2026-12-11" }),
    ];
    const series = buildSeries(rows, { days: 7, metric: "cost", resolve, today: "2026-12-11" });

    it("makes a column per day", () => {
        const buckets = bucketsOf(series, 1);

        expect(buckets.map((bucket) => bucket.start)).toEqual(series.days);
        expect(buckets.map((bucket) => bucket.total)).toEqual(series.totals);
    });

    it("counts weeks back from the last day, so only the oldest one is short, and loses nothing", () => {
        const buckets = bucketsOf(series, 7);

        expect(buckets.map(({ end, start, total }) => [start, end, total])).toEqual([
            ["2026-12-04", "2026-12-04", 3000],
            ["2026-12-05", "2026-12-11", 1500],
        ]);
        expect(buckets[1]?.parts.map(({ key, value }) => [key, value])).toEqual([
            ["anthropic", 500],
            ["openai", 1000],
        ]);
    });
});

describe("niceCeiling", () => {
    it.each([
        [0, 1],
        [0.7, 0.8],
        [1.1, 2],
        [4, 4],
        [5.1, 6],
        [6.1, 8],
        [230, 400],
        [1000, 1000],
    ])("rounds %d up to %d", (value, expected) => {
        expect(niceCeiling(value)).toBe(expected);
    });
});
