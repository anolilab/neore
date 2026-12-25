/** `waitForPerson` joins a run only beside a computer that can leave a command running: elsewhere nothing could wait for the person. */
import type { ToolSet } from "ai";
import { describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../../test/registered-api";

// A reference is read as its dispatch key, which the fake ctx below switches on.
vi.mock("../../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

const fakeTool = (name: string) => ({ description: name, execute: async () => name, inputSchema: {}, needsApproval: true }) as unknown as ToolSet[string];

// Faithful where it matters: like the real builder, a tool outside the search mode's list joins only when `additionalTools` names it.
vi.mock("./tool-builder", () => {
    return {
        getToolsForModelAndMode: (_model: unknown, _mode: unknown, skillConfig?: { additionalTools?: string[] }) => {
            return {
                dateTime: fakeTool("dateTime"),
                ...Object.fromEntries((skillConfig?.additionalTools ?? []).map((name) => [name, fakeTool(name)])),
            };
        },
        listBuiltInTools: () => [{ available: true, category: "interaction", name: "waitForPerson" }],
        PULL_REQUEST_TOOLS: [],
    };
});

vi.mock("./mcp-tools", () => {
    return {
        closeMCPClients: async () => undefined,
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

/** The tools the paired computer offers in the run. */
let deviceTools: string[] = [];

vi.mock("./device-tools", () => {
    return {
        buildDeviceTools: async () => {
            return {
                descriptors: new Map(deviceTools.map((name) => [`device_a__${name}`, { deviceId: "d", deviceName: "nova", toolName: name }])),
                tools: Object.fromEntries(deviceTools.map((name) => [`device_a__${name}`, fakeTool(name)])),
            };
        },
    };
});

const { buildAgentTools } = await import("./agent-tools");

const ctx = () =>
    ({
        runQuery: vi.fn(async (reference: string) => {
            switch (reference) {
                case "auth_functions:getMCPServersQuery": {
                    return [];
                }
                case "auth_organization_policy:getPermissionCapQuery": {
                    return "auto";
                }
                case "chat_tool_permissions:getLowRiskApprovalContext": {
                    return false;
                }
                case "chat_tool_permissions:getThreadPermissionMode": {
                    return { ceiling: null, mode: null };
                }
                case "chat_tool_permissions:getToolPermissionsQuery": {
                    return {};
                }
                case "source_control_pr_agent:linkedPullRequestsOfThread": {
                    return { complete: true, links: [] };
                }
                default: {
                    return {};
                }
            }
        }),
    }) as never;

const TOOL = "waitForPerson";

const offeredTo = async (offers: string[], options: Partial<Parameters<typeof buildAgentTools>[1]> = {}): Promise<string[]> => {
    deviceTools = offers;

    const { tools } = await buildAgentTools(ctx(), {
        deviceThreadId: "thread-1",
        model: "m",
        organizationId: null,
        searchMode: "chat",
        threadId: "thread-1",
        userId: "owner",
        ...options,
    });

    return Object.keys(tools);
};

describe("waitForPerson in a run", () => {
    it("is offered beside a computer that can leave a command running", async () => {
        expect(await offeredTo(["shell_run", "shell_job_output"])).toContain(TOOL);
    });

    it("is absent without one, even when a skill names it", async () => {
        expect(await offeredTo([])).not.toContain(TOOL);
        expect(await offeredTo(["fs_read"], { skillTools: { additionalTools: [TOOL] } })).not.toContain(TOOL);
    });

    it("is absent from a run nobody is at", async () => {
        expect(await offeredTo(["shell_run", "shell_job_output"], { headless: true })).not.toContain(TOOL);
    });
});
