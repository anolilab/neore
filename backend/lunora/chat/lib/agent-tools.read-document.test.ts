/** Where `buildAgentTools` offers `readDocument`: only for a chat that holds a document with text, and every gate that removes any tool removes it. */
import type { ToolSet } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../../test/registered-api";

vi.mock("../../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

vi.mock("./tool-builder", () => {
    return {
        getToolsForModelAndMode: () => {
            const tool = { description: "d", execute: async () => "d", inputSchema: {} } as unknown as ToolSet[string];

            return { createImage: tool, createVideo: tool, dateTime: tool, flashcards: tool };
        },
        LEAN_CORE_TOOLS: new Set(["dateTime"]),
        listBuiltInTools: () => [],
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

const { buildAgentTools } = await import("./agent-tools");

let probe: "fail" | boolean;
let cap: "auto" | "off";
let probes: unknown[];

const ctx = () =>
    ({
        runQuery: vi.fn(async (reference: string, args: unknown) => {
            switch (reference) {
                case "agent_files:threadHasDocumentText": {
                    probes.push(args);

                    if (probe === "fail") {
                        throw new Error("unavailable");
                    }

                    return probe;
                }
                case "agent_threads:getThreadInternal": {
                    return {};
                }
                case "auth_functions:getMCPServersQuery": {
                    return [];
                }
                case "auth_organization_policy:getPermissionCapQuery": {
                    return cap;
                }
                case "chat_tool_permissions:getLowRiskApprovalContext": {
                    return false;
                }
                case "chat_tool_permissions:getThreadPermissionMode": {
                    return { ceiling: null, mode: null };
                }
                case "chat_tool_permissions:getToolPermissionGrantsQuery":
                case "chat_tool_permissions:getToolPermissionsQuery": {
                    return {};
                }
                default: {
                    return {};
                }
            }
        }),
    }) as never;

const base = { model: "m", organizationId: null, searchMode: "web", userId: "owner" } as const;
const offeredBy = async (options: Record<string, unknown>): Promise<boolean> => {
    const { tools } = await buildAgentTools(ctx(), { ...base, ...options } as never);

    return Object.hasOwn(tools, "readDocument");
};

beforeEach(() => {
    probe = true;
    cap = "auto";
    probes = [];
});

describe("readDocument in buildAgentTools", () => {
    it("is offered for a chat that holds a document with text, and asks about that chat only", async () => {
        const { tools } = await buildAgentTools(ctx(), { ...base, threadId: "thread-1" });

        expect(Object.hasOwn(tools, "readDocument")).toBe(true);
        expect(probes).toStrictEqual([{ threadId: "thread-1" }]);
    });

    it("is not offered for a chat with no such document, with no chat (a group turn), or when the read fails", async () => {
        probe = false;
        expect(await offeredBy({ threadId: "thread-1" })).toBe(false);

        probe = true;
        expect(await offeredBy({})).toBe(false);

        probe = "fail";
        expect(await offeredBy({ threadId: "thread-1" })).toBe(false);
    });

    it("stays in sight in a run with few tools: a cut document names it", async () => {
        const { deferred, tools } = await buildAgentTools(ctx(), { ...base, lean: true, threadId: "thread-1" });

        expect(Object.hasOwn(tools, "readDocument")).toBe(true);
        expect(deferred?.map(({ name }) => name)).toStrictEqual(["createImage", "createVideo", "flashcards"]);
    });

    it("is removed by a skill that disables it", async () => {
        expect(await offeredBy({ skillTools: { disabledTools: ["readDocument"] }, threadId: "thread-1" })).toBe(false);
    });

    it("is removed by a cap that removes every tool", async () => {
        cap = "off";
        expect(await offeredBy({ organizationId: "org-1", threadId: "thread-1" })).toBe(false);
    });

    it("is kept for a paused run's rebuild, whatever the chat holds now", async () => {
        probe = false;

        const { tools } = await buildAgentTools(ctx(), {
            ...base,
            snapshot: { mcpServerNames: [], toolNames: ["readDocument"] } as never,
            threadId: "thread-1",
        });

        expect(Object.hasOwn(tools, "readDocument")).toBe(true);
    });
});
