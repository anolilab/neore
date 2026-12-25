import { describe, expect, it, vi } from "vitest";

import type { ModelUsagePage } from "./thread-cost";
import { MAX_COST_PAGES, readThreadCost } from "./thread-cost";

const usage = (model: string | undefined, costMicrodollars: number, overrides: Partial<ModelUsagePage["models"][number]> = {}) => {
    return { byok: false, costMicrodollars, inputTokens: 10, outputTokens: 1, unpricedSteps: 0, ...(model !== undefined && { model }), ...overrides };
};

const reader = (pages: Record<string, ModelUsagePage>, threads: string[] = []) => {
    return {
        delegated: async () => {
            return { threads, truncated: false, unread: 0 };
        },
        isGone: () => false,
        page: vi.fn(async (threadId: string, cursor: string | undefined) => pages[cursor ?? threadId] as ModelUsagePage),
    };
};

describe("readThreadCost", () => {
    it("adds sub-agents' work to the thread's own, by model, and says how much of it was theirs", async () => {
        const cost = await readThreadCost(
            "lead",
            reader({ child: { models: [usage("small", 30), usage("big", 5, { byok: true })] }, lead: { models: [usage("big", 100)] } }, ["child"]),
        );

        expect(cost.models).toEqual([
            { byok: true, costMicrodollars: 105, delegatedMicrodollars: 5, model: "big", tokens: 22, unpricedSteps: 0 },
            { byok: false, costMicrodollars: 30, delegatedMicrodollars: 30, model: "small", tokens: 11, unpricedSteps: 0 },
        ]);
        expect(cost.total).toEqual({ byok: true, costMicrodollars: 135, delegatedMicrodollars: 35, tokens: 33, unpricedSteps: 0 });
        expect(cost.subAgents).toBe(1);
    });

    it("walks every page of every thread once", async () => {
        const read = reader(
            {
                child: { models: [usage("big", 1)] },
                lead: { cursor: "lead-2", models: [usage("big", 1)] },
                "lead-2": { cursor: "lead-3", models: [] },
                "lead-3": { models: [usage(undefined, 1, { unpricedSteps: 1 })] },
            },
            ["child"],
        );
        const cost = await readThreadCost("lead", read);

        expect(read.page).toHaveBeenCalledTimes(4);
        expect(cost.total).toMatchObject({ costMicrodollars: 3, unpricedSteps: 1 });
        expect(cost.models.map((entry) => entry.model)).toEqual(["big", undefined]);
    });

    it("fails as a whole when a page fails, so a part is never shown as the total", async () => {
        const read = reader({ lead: { models: [usage("big", 1)] } }, ["child"]);

        read.page.mockRejectedValueOnce(new Error("offline"));

        await expect(readThreadCost("lead", read)).rejects.toThrow("offline");
    });

    it("counts a sub-agent's chat that was locked meanwhile as unread, and adds up the rest", async () => {
        const read = reader({ child: { models: [usage("small", 3)] }, lead: { models: [usage("big", 1)] } }, ["child", "locked"]);

        read.page.mockImplementation(async (id) => {
            if (id === "locked") {
                throw new Error("gone");
            }

            return { models: [usage("big", id === "lead" ? 1 : 3)] };
        });

        await expect(readThreadCost("lead", { ...read, isGone: () => true })).resolves.toMatchObject({
            subAgents: 1,
            total: { costMicrodollars: 4 },
            unread: 1,
        });
        // The chat itself is what was asked about: it does not go missing quietly.
        read.page.mockRejectedValue(new Error("gone"));
        await expect(readThreadCost("lead", { ...read, isGone: () => true })).rejects.toThrow("gone");
    });

    it("stops after its limit of pages and says the sum is cut", async () => {
        const read = reader({}, []);

        read.page.mockResolvedValue({ cursor: "more", models: [usage("big", 1)] });

        await expect(readThreadCost("lead", read)).resolves.toMatchObject({ total: { costMicrodollars: MAX_COST_PAGES }, truncated: true });
        expect(read.page).toHaveBeenCalledTimes(MAX_COST_PAGES);
    });
});
