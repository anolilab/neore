import type { NativeAgentQuota } from "@/lib/native/agent-quotas";
import type { NativeAgentWindowUse } from "@/lib/native/agent-usage-window";
import { ago, DAY, HOUR, MINUTE } from "@/storybook/clock";

/** The plans of two coding agents' own accounts, one of them on a server. */
export const AGENT_QUOTAS: NativeAgentQuota[] = [
    {
        agentKey: "claude",
        agentLabel: "Claude Code",
        at: ago(12 * MINUTE),
        id: "claude",
        pools: [
            {
                id: "plan",
                label: "Plan usage",
                meters: [
                    { id: "five_hour", label: "5-hour limit", resetsAt: ago(-2 * HOUR), status: "warning", usedPercent: 86, windowMs: 5 * HOUR },
                    { id: "seven_day", label: "Weekly limit", resetsAt: ago(-4 * DAY), status: "ok", usedPercent: 31, windowMs: 7 * DAY },
                ],
            },
        ],
    },
    {
        agentKey: "codex",
        agentLabel: "Codex",
        at: ago(DAY),
        id: "codex",
        place: "Build server",
        pools: [{ meters: [{ label: "Weekly limit", resetsAt: ago(-2 * DAY), status: "exceeded" }] }],
    },
];

/** What the two used here in the five hours that go on: Claude Code in those its plan names, Codex in those its own log names. */
export const AGENT_WINDOW_USE: NativeAgentWindowUse[] = [
    {
        agent: "claude",
        from: ago(3 * HOUR),
        ids: ["claude"],
        isPartial: false,
        limit: { id: "claude", meter: "five_hour", pool: "plan" },
        models: [
            { costMicrodollars: 11_840_000, model: "claude-opus-5-6", tokens: 10_900_000 },
            { costMicrodollars: 1_920_000, model: "claude-sonnet-5-6", tokens: 1_380_000 },
        ],
        to: ago(-2 * HOUR),
    },
    {
        agent: "codex",
        from: ago(100 * MINUTE),
        ids: [],
        isPartial: true,
        models: [
            { costMicrodollars: 3_460_000, model: "gpt-6.2-sol", tokens: 2_140_000 },
            { model: "other", tokens: 310_000 },
        ],
        to: ago(-200 * MINUTE),
    },
];

interface MoreOfTheShell {
    /** The resets of a plan. */
    resets?: { list: () => Promise<unknown>; spend: (id: string) => Promise<unknown> };
    /** What was used in the five hours that go on. */
    usageWindow?: () => Promise<unknown>;
}

/** A `beforeEach` that makes the page run in the desktop app, whose shell answers `agentQuotas`, and the resets and the use when they are given. */
export const withAgentQuotas =
    (agentQuotas: () => Promise<unknown>, { resets, usageWindow }: MoreOfTheShell = {}) =>
    () => {
        const page = globalThis as { neoreNative?: unknown };

        // The three calls every shell has: without them the page takes the bridge for something else (`getNative`).
        page.neoreNative = {
            agentQuotas,
            ...(resets !== undefined && { agentResets: resets.list, useAgentReset: resets.spend }),
            ...(usageWindow !== undefined && { agentUsageWindow: usageWindow }),
            capabilities: ["agent-quotas", ...(resets === undefined ? [] : ["agent-resets"]), ...(usageWindow === undefined ? [] : ["agent-usage-window"])],
            notify: async () => {},
            onCompose: () => () => {},
            takePendingCompose: async () => false,
        };

        return () => {
            delete page.neoreNative;
        };
    };
