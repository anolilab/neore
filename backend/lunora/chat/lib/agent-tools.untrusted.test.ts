/**
 * `buildAgentTools` counts a run's context as untrusted unless the caller says otherwise (`untrustedContext` defaults to true).
 * A headless run of a plugin trigger passes nothing (`headless-run.untrusted.test.ts`), so it is tainted, and a headless run has
 * no quick low-risk check at all.
 */
import type { ToolSet } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { buildAgentTools } from "./agent-tools";

const fakeTool = (name: string) => ({ description: name, execute: async () => name, inputSchema: {} }) as unknown as ToolSet[string];

vi.mock("./tool-builder", () => {
    return {
        getToolsForModelAndMode: () => {
            return { webSearch: fakeTool("webSearch") };
        },
        listBuiltInTools: () => [{ available: true, category: "search", name: "webSearch" }],
        PULL_REQUEST_TOOLS: [],
    };
});

vi.mock("./mcp-tools", () => {
    return {
        getMCPTools: async () => {
            return { clients: [], descriptors: new Map(), errors: [], tools: {} };
        },
    };
});

vi.mock("../../connectors/lib/grant-runtime", () => {
    return {
        getConnectorMcpServers: async () => [],
        withMcpServerGrants: async (_ctx: unknown, _userId: string, servers: unknown[]) => servers,
    };
});

const checks = vi.hoisted(() => [] as { untrustedContext: Promise<boolean> }[]);

vi.mock("./low-risk-check", () => {
    return {
        createRunLowRiskCheck: (_ctx: unknown, args: { untrustedContext: Promise<boolean> }) => {
            checks.push(args);

            return { approvals: [], check: undefined };
        },
    };
});

const build = async (options: { headless: boolean; untrustedContext?: boolean }) => {
    const runQuery = vi.fn(async (reference: unknown) => {
        if (reference === internal.auth.functions.getMCPServersQuery) {
            return [];
        }

        if (reference === internal.chat.tool_permissions.getToolPermissionsQuery) {
            return { "builtin:webSearch": "auto" };
        }

        if (reference === internal.bots.functions.getBotToolSelectionForRun) {
            return null;
        }

        if (reference === internal.agent.threads.getThreadInternal) {
            return {};
        }

        if (reference === internal.chat.tool_permissions.getLowRiskApprovalContext) {
            return true;
        }

        if (reference === internal.chat.tool_permissions.getLowRiskTrustedServers) {
            return [];
        }

        if (reference === internal.source_control.pr_agent.linkedPullRequestsOfThread) {
            return { complete: true, links: [] };
        }

        return null;
    });

    await buildAgentTools({ runQuery } as unknown as ActionCtx, {
        ...options,
        model: "test-model",
        organizationId: null,
        searchMode: "web",
        threadId: "thread",
        userId: "user",
    });
};

describe("buildAgentTools taint", () => {
    beforeEach(() => {
        checks.length = 0;
    });

    it("counts the context untrusted when the caller says nothing", async () => {
        await build({ headless: false });

        expect(checks).toHaveLength(1);
        await expect(checks[0]?.untrustedContext).resolves.toBe(true);
    });

    it("trusts it only when the caller says so", async () => {
        await build({ headless: false, untrustedContext: false });

        await expect(checks[0]?.untrustedContext).resolves.toBe(false);
    });

    it("gives a headless run no quick check to wave a call through", async () => {
        await build({ headless: true });

        expect(checks).toHaveLength(0);
    });
});
