import type { NativeAgentQuota } from "@/lib/native/agent-quotas";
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
                label: "Plan usage",
                meters: [
                    { label: "5-hour limit", resetsAt: ago(-2 * HOUR), status: "warning", usedPercent: 86, windowMs: 5 * HOUR },
                    { label: "Weekly limit", resetsAt: ago(-4 * DAY), status: "ok", usedPercent: 31, windowMs: 7 * DAY },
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

/** A `beforeEach` that makes the page run in the desktop app, whose shell answers `agentQuotas`. */
export const withAgentQuotas = (agentQuotas: () => Promise<unknown>) => () => {
    const page = globalThis as { neoreNative?: unknown };

    // The three calls every shell has: without them the page takes the bridge for something else (`getNative`).
    page.neoreNative = {
        agentQuotas,
        capabilities: ["agent-quotas"],
        notify: async () => {},
        onCompose: () => () => {},
        takePendingCompose: async () => false,
    };

    return () => {
        delete page.neoreNative;
    };
};
