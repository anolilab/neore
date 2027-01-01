import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentQuota } from "../acp/quota";
import { AgentUsageWindow, createAgentUsageWindowHandler } from "./window";

const HOUR = 60 * 60_000;
const NOW = Date.UTC(2026, 11, 30, 12);
const RESET = NOW + 2 * HOUR;

const quotaOf = (agentKey: string, meters: AgentQuota["pools"][number]["meters"], more: Partial<AgentQuota> = {}): AgentQuota => {
    return { agentKey, agentLabel: agentKey, at: NOW, id: `id-${agentKey}`, pools: [{ id: "plan", meters }], ...more };
};

const fiveHours = (resetsAt: number) => {
    return { id: "five_hour", resetsAt, usedPercent: 10, windowMs: 5 * HOUR };
};

const week = (resetsAt: number) => {
    return { id: "seven_day", resetsAt, usedPercent: 10, windowMs: 7 * 24 * HOUR };
};

const used = (more: object = {}) => {
    return { from: RESET - 5 * HOUR, models: [{ costMicrodollars: 5, model: "claude-a", tokens: 7 }], to: RESET, unreadFiles: 0, unreadLines: 0, ...more };
};

const setup = () => {
    const status = { deviceId: "dev1", owed: [], since: 1, sources: { claude_codex: 1, pi: 1 } as { claude_codex?: number; pi?: number } };
    const core = {
        agentUsageStatus: vi.fn(() => JSON.stringify(status)),
        agentUsageWindows: vi.fn(async (_request: string) => JSON.stringify({ claude: used(), codex: null })),
    };
    const options = {
        agents: vi.fn((): { key: string; program: "claude" | "codex" | null }[] => [
            { key: "a", program: "claude" },
            { key: "c", program: "codex" },
            { key: "d", program: null },
        ]),
        core,
        isRemoved: vi.fn(() => false),
        prices: vi.fn(async (): Promise<string | undefined> => "prices"),
        quotas: vi.fn((): AgentQuota[] => [quotaOf("a", [fiveHours(RESET)])]),
    };
    const asked = () => core.agentUsageWindows.mock.calls.map(([request]) => JSON.parse(request) as unknown);

    return { asked, core, options, status, window: new AgentUsageWindow(options) };
};

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("what the agents used in their five hours", () => {
    it("asks nothing while the switch is off, or once the computer was removed", async () => {
        const { core, options, status, window } = setup();

        // Pi has a tick of its own and no plan: these two are not read for it.
        delete status.sources.claude_codex;
        await expect(window.read()).resolves.toEqual([]);

        status.sources.claude_codex = 1;
        options.isRemoved.mockReturnValue(true);
        await expect(window.read()).resolves.toEqual([]);

        expect(options.prices).not.toHaveBeenCalled();
        expect(core.agentUsageWindows).not.toHaveBeenCalled();
    });

    it("names the end an agent of this computer gave, and tells which plan it is", async () => {
        const { asked, options, window } = setup();

        options.quotas.mockReturnValue([
            quotaOf("a", [week(NOW + HOUR), fiveHours(RESET)]),
            quotaOf("c", [fiveHours(NOW + HOUR)], { place: "Build server" }),
            quotaOf("d", [fiveHours(NOW + HOUR)]),
        ]);

        await expect(window.read()).resolves.toEqual([
            { agent: "claude", from: RESET - 5 * HOUR, ids: ["id-a"], isPartial: false, limit: { id: "id-a", meter: "five_hour", pool: "plan" }, models: [{ costMicrodollars: 5, model: "claude-a", tokens: 7 }], to: RESET },
        ]);
        expect(asked()).toEqual([{ claude: { resetsAt: RESET }, codex: {}, prices: "prices" }]);
    });

    it.each([
        ["a single model beside a weekly plan", "a", [{ id: "seven_day_opus", meters: [fiveHours(RESET)] }, { id: "plan", meters: [week(RESET)] }]],
        ["a single model of Codex", "c", [{ id: "codex_other", meters: [fiveHours(RESET)] }]],
        ["a pool without a name", "a", [{ meters: [fiveHours(RESET)] }]],
    ])("does not take the end of %s for the plan's", async (_name, key, pools) => {
        const { asked, options, window } = setup();

        options.quotas.mockReturnValue([quotaOf(key, [], { pools })]);

        const [use] = await window.read();

        expect(asked()).toEqual([{ claude: {}, codex: {}, prices: "prices" }]);
        expect(use).not.toHaveProperty("limit");
    });

    it("takes the end of a ChatGPT plan from its own pool", async () => {
        const { asked, options, window } = setup();

        options.quotas.mockReturnValue([
            quotaOf("c", [], { pools: [{ id: "a_model", meters: [fiveHours(NOW + HOUR)] }, { id: "codex", meters: [fiveHours(RESET)] }] }),
        ]);
        await window.read();

        expect(asked()).toEqual([{ claude: {}, codex: { resetsAt: RESET }, prices: "prices" }]);
    });

    describe("with two registrations of one agent", () => {
        const WEEK = NOW + 90 * HOUR;

        it.each([
            ["one account, a second apart by what each was told", [fiveHours(RESET), week(WEEK)], [fiveHours(RESET + 1000), week(WEEK + 1000)]],
            ["one account, whose five hours are over in both", [week(WEEK)], [week(WEEK)]],
            ["neither has reported", undefined, undefined],
        ])("reads for them: %s", async (_name, first, second) => {
            const { asked, options, window } = setup();

            options.agents.mockReturnValue([{ key: "a", program: "claude" }, { key: "b", program: "claude" }]);
            options.quotas.mockReturnValue([...first ? [quotaOf("a", first)] : [], ...second ? [quotaOf("b", second)] : []]);

            await expect(window.read()).resolves.toMatchObject([{ agent: "claude", ids: first ? ["id-a", "id-b"] : [] }]);
            expect(asked()[0]).toHaveProperty("claude");
        });

        it.each([
            ["other five hours", [fiveHours(RESET)], [fiveHours(RESET + HOUR)]],
            ["the five hours of one are over", [fiveHours(RESET), week(WEEK)], [week(WEEK)]],
            ["one has not reported", undefined, [fiveHours(RESET)]],
            ["other weeks, and no five hours", [week(WEEK)], [week(WEEK + 24 * HOUR)]],
            ["other weeks, and the same five hours", [fiveHours(RESET), week(WEEK)], [fiveHours(RESET), week(WEEK + 24 * HOUR)]],
            ["one names no week", [fiveHours(RESET), week(WEEK)], [fiveHours(RESET)]],
        ])("leaves the agent out, as nobody can tell their logs apart: %s", async (_name, first, second) => {
            const { asked, options, window } = setup();

            options.agents.mockReturnValue([{ key: "a", program: "claude" }, { key: "b", program: "claude" }, { key: "c", program: "codex" }]);
            options.quotas.mockReturnValue([...first ? [quotaOf("a", first)] : [], quotaOf("b", second)]);
            await window.read();

            expect(asked()).toEqual([{ codex: {}, prices: "prices" }]);
        });
    });

    it("says nothing of an agent that used nothing, and says when logs were unread", async () => {
        const { core, window } = setup();

        core.agentUsageWindows.mockResolvedValue(JSON.stringify({ claude: used({ models: [] }), codex: used({ unreadLines: 1 }) }));

        await expect(window.read()).resolves.toMatchObject([{ agent: "codex", ids: [], isPartial: true }]);
    });

    it("keeps an answer for less than the minute after which a page asks again, and not for another switching on", async () => {
        const { core, status, window } = setup();

        await Promise.all([window.read(), window.read()]);
        vi.advanceTimersByTime(49_000);
        await window.read();
        expect(core.agentUsageWindows).toHaveBeenCalledTimes(1);

        // A page's timer that is a little early.
        vi.advanceTimersByTime(10_990);
        await window.read();
        expect(core.agentUsageWindows).toHaveBeenCalledTimes(2);

        status.sources.claude_codex = 2;
        await window.read();
        expect(core.agentUsageWindows).toHaveBeenCalledTimes(3);
    });

    it("does not keep a failure, which the pages that ask together share", async () => {
        const { core, window } = setup();

        core.agentUsageWindows.mockRejectedValueOnce(new Error("busy"));

        const answers = await Promise.allSettled([window.read(), window.read()]);

        expect(answers.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
        expect(core.agentUsageWindows).toHaveBeenCalledTimes(1);
        await expect(window.read()).resolves.toHaveLength(1);
    });

    it("tells nothing that was read before the switch went off", async () => {
        const { core, status, window } = setup();

        core.agentUsageWindows.mockImplementation(async () => {
            delete status.sources.claude_codex;

            return JSON.stringify({ claude: used(), codex: null });
        });

        await expect(window.read()).resolves.toEqual([]);
    });

    it("does not read without a price list", async () => {
        const { core, options, window } = setup();

        options.prices.mockResolvedValue(undefined);

        await expect(window.read()).rejects.toThrow("no_prices");
        expect(core.agentUsageWindows).not.toHaveBeenCalled();
    });

    it("answers the site alone", async () => {
        const read = vi.fn(async () => []);
        const handler = createAgentUsageWindowHandler({ isTrusted: (event: string) => event === "site", read });

        await expect(handler("elsewhere")).rejects.toThrow("untrusted sender");
        expect(read).not.toHaveBeenCalled();
        await expect(handler("site")).resolves.toEqual([]);
    });
});
