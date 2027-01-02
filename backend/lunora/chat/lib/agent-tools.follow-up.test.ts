/**
 * `scheduleFollowUp` is offered only to an interactive run in a chat that is the owner's alone, with the setting on. Every run kind
 * nobody is at (headless, trigger, task, sub-agent, group turn, messenger reply, API-key run) has the tool ABSENT from its tool set,
 * even when the eligibility read says yes, and a skill or a snapshot cannot add it. Absent, not merely refused: the model never
 * sees it.
 */
import type { ToolSet } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
        listBuiltInTools: () => [
            { available: true, category: "interaction", name: "arrangeChats" },
            { available: true, category: "interaction", name: "createAgent" },
            { available: true, category: "interaction", name: "listChats" },
            { available: true, category: "interaction", name: "updateProject" },
            { available: true, category: "interaction", name: "scheduleFollowUp" },
            { available: true, category: "codingAgent", name: "delegateToSubAgent" },
        ],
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

const TOOL = "scheduleFollowUp";

/** What `chat_follow_ups:followUpOffered` answers; `"fail"` throws. */
let offered: boolean | "fail";
let chatToolOffered: boolean;
let sidebarOffered: boolean | "fail";
let sidebarReads: unknown[];
let reads: unknown[];
let overrides: Record<string, string>;

const ctx = () =>
    ({
        runQuery: vi.fn(async (reference: string, args: unknown) => {
            switch (reference) {
                case "auth_functions:getMCPServersQuery": {
                    return [];
                }
                case "auth_organization_policy:getPermissionCapQuery": {
                    return "auto";
                }
                case "chat_follow_ups:followUpOffered": {
                    reads.push(args);

                    if (offered === "fail") {
                        throw new Error("read failed");
                    }

                    return offered;
                }
                case "chat_sidebar_agent:sidebarToolsOffered": {
                    sidebarReads.push(args);

                    if (sidebarOffered === "fail") {
                        throw new Error("read failed");
                    }

                    return sidebarOffered;
                }
                case "chat_tool_permissions:getLowRiskApprovalContext": {
                    return false;
                }
                case "chat_tool_permissions:getThreadPermissionMode": {
                    return { ceiling: null, mode: null };
                }
                case "chat_tool_permissions:getToolPermissionsQuery": {
                    return overrides;
                }
                case "projects_agent_update:projectUpdateOffered":
                case "skills_agent_creation:agentCreationOffered": {
                    return chatToolOffered;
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

const base = { model: "m", organizationId: null, searchMode: "chat" as const, userId: "owner" };

const build = async (options: Partial<Parameters<typeof buildAgentTools>[1]>) => await buildAgentTools(ctx(), { ...base, ...options });

/** The names of the tools a run built with these options is given. */
const offeredTo = async (options: Partial<Parameters<typeof buildAgentTools>[1]>): Promise<string[]> => {
    const { tools } = await build(options);

    return Object.keys(tools);
};

beforeEach(() => {
    offered = true;
    chatToolOffered = false;
    sidebarOffered = false;
    sidebarReads = [];
    reads = [];
    overrides = {};
});

describe("the follow-up tool in an interactive chat", () => {
    it("is offered, and asks, to the owner of a chat the read approves", async () => {
        const { requiresApproval, tools } = await build({ threadId: "thread-1" });

        expect(Object.keys(tools)).toContain(TOOL);
        expect(requiresApproval).toContain(TOOL);
        expect(reads).toStrictEqual([{ threadId: "thread-1", userId: "owner" }]);
    });

    it("is absent when the read says no, and when the read fails", async () => {
        offered = false;
        expect(await offeredTo({ threadId: "thread-1" })).not.toContain(TOOL);

        offered = "fail";
        expect(await offeredTo({ threadId: "thread-1" })).not.toContain(TOOL);
    });

    it("is absent when the person set the tool to off", async () => {
        overrides = { "builtin:scheduleFollowUp": "off" };

        expect(await offeredTo({ threadId: "thread-1" })).not.toContain(TOOL);
    });

    it("is never added by a skill: only the read adds it", async () => {
        offered = false;

        expect(await offeredTo({ skillTools: { additionalTools: [TOOL] }, threadId: "thread-1" })).not.toContain(TOOL);
    });

    it("is offered to a paused run's continuation only when its snapshot had it and the read still says yes", async () => {
        const snapshot = { mcpServerNames: [], toolNames: ["dateTime", TOOL] };

        expect(await offeredTo({ snapshot, threadId: "thread-1" })).toContain(TOOL);

        // Turned off, or the chat shared, while the card waited: the approved call is no longer in the set.
        offered = false;
        expect(await offeredTo({ snapshot, threadId: "thread-1" })).not.toContain(TOOL);

        // A snapshot that never had it does not gain it.
        offered = true;
        expect(await offeredTo({ snapshot: { mcpServerNames: [], toolNames: ["dateTime"] }, threadId: "thread-1" })).not.toContain(TOOL);
    });
});

describe("the follow-up tool is absent from every run nobody is at, even when the read would say yes", () => {
    // Headless covers a plain headless run, a trigger, a task, and a messenger reply: they all build their tools with `headless: true`.
    it.each([
        ["a headless run, trigger, task or messenger reply on a thread", { headless: true, threadId: "thread-1" }],
        ["a headless run with no thread", { headless: true }],
        ["a headless run that a skill gave the tool", { headless: true, skillTools: { additionalTools: [TOOL] }, threadId: "thread-1" }],
        [
            "a sub-agent child that pauses for its owner and inherited the call",
            { headless: true, headlessApproved: [TOOL], headlessCanAsk: true, threadId: "thread-1" },
        ],
        [
            "a sub-agent child rebuilt from a snapshot that names the tool",
            { headless: true, headlessCanAsk: true, snapshot: { mcpServerNames: [], toolNames: ["dateTime", TOOL] }, threadId: "thread-1" },
        ],
        ["a group turn, which has no thread of its own", { permissionModeThreadId: "group-thread" }],
        ["an API-key run", { origin: "outside_agent" as const, threadId: "thread-1" }],
        ["an API-key run a skill gave the tool", { origin: "outside_agent" as const, skillTools: { additionalTools: [TOOL] }, threadId: "thread-1" }],
    ])("%s", async (_name, options) => {
        const { requiresApproval, tools } = await build(options as Partial<Parameters<typeof buildAgentTools>[1]>);

        expect(Object.keys(tools)).not.toContain(TOOL);
        expect(requiresApproval).not.toContain(TOOL);
        // None of them even asks whether it may be offered.
        expect(reads).toStrictEqual([]);
    });

    it("is removed by the permission layer from a headless run that somehow holds it", async () => {
        // The last guard in `buildAgentTools`, and the headless clamp (`BUILTIN_TOOLS_NOT_HEADLESS`), are two separate layers.
        const { tools } = await build({ headless: true, snapshot: { mcpServerNames: [], toolNames: ["dateTime", TOOL] }, threadId: "thread-1" });

        expect(Object.keys(tools)).toStrictEqual(["dateTime"]);
    });
});

describe("the sidebar tools", () => {
    it("are offered on a positive read only: the list runs, the arrangement asks", async () => {
        expect(await offeredTo({ skillTools: { additionalTools: ["listChats", "arrangeChats"] }, threadId: "thread-1" })).not.toContain("listChats");

        sidebarOffered = true;

        const { requiresApproval, tools } = await build({ threadId: "thread-1" });

        expect(Object.keys(tools)).toEqual(expect.arrayContaining(["arrangeChats", "listChats"]));
        expect(requiresApproval).toContain("arrangeChats");
        expect(requiresApproval).not.toContain("listChats");
        expect(await offeredTo({ headless: true, threadId: "thread-1" })).not.toContain("listChats");
    });

    it("are asked about once for both tools on a fresh run", async () => {
        sidebarOffered = true;

        expect(await offeredTo({ threadId: "thread-1" })).toEqual(expect.arrayContaining(["arrangeChats", "listChats"]));
        expect(sidebarReads).toStrictEqual([{ threadId: "thread-1", userId: "owner" }]);
    });

    it.each([
        ["listChats", ["listChats"]],
        ["arrangeChats", ["arrangeChats"]],
        ["both tools", ["listChats", "arrangeChats"]],
    ])("are asked about once for a snapshot that names %s", async (_label, names) => {
        sidebarOffered = true;

        const offeredNames = await offeredTo({ snapshot: { mcpServerNames: [], toolNames: ["dateTime", ...names] }, threadId: "thread-1" });

        expect(offeredNames.filter((name) => ["arrangeChats", "listChats"].includes(name)).toSorted()).toStrictEqual(names.toSorted());
        expect(sidebarReads).toHaveLength(1);
    });

    it("are not asked about for a snapshot that names neither", async () => {
        sidebarOffered = true;

        expect(await offeredTo({ snapshot: { mcpServerNames: [], toolNames: ["dateTime"] }, threadId: "thread-1" })).toStrictEqual(["dateTime"]);
        expect(sidebarReads).toStrictEqual([]);
    });

    it("are both left out when the read fails, and no other tool with them", async () => {
        sidebarOffered = "fail";
        chatToolOffered = true;

        const names = await offeredTo({ threadId: "thread-1" });

        expect(names).not.toContain("listChats");
        expect(names).not.toContain("arrangeChats");
        expect(names).toEqual(expect.arrayContaining([TOOL, "createAgent", "updateProject"]));
        expect(sidebarReads).toHaveLength(1);
    });
});

describe.each(["createAgent", "updateProject"])("the %s tool", (name) => {
    it("is offered and asks in the owner's chat, and only there", async () => {
        chatToolOffered = true;

        const { requiresApproval, tools } = await build({ threadId: "thread-1" });

        expect(Object.keys(tools)).toContain(name);
        expect(requiresApproval).toContain(name);

        for (const options of [
            { headless: true, headlessApproved: [name], headlessCanAsk: true, threadId: "thread-1" },
            { permissionModeThreadId: "group-thread" },
            { origin: "outside_agent" as const, threadId: "thread-1" },
        ]) {
            expect(await offeredTo(options)).not.toContain(name);
        }
    });

    it("is never added by a skill or a snapshot when the read says no", async () => {
        expect(await offeredTo({ skillTools: { additionalTools: [name] }, threadId: "thread-1" })).not.toContain(name);
        expect(await offeredTo({ snapshot: { mcpServerNames: [], toolNames: [name] }, threadId: "thread-1" })).not.toContain(name);
    });
});

describe("the sub-agent wait tool", () => {
    const delegates = { skillTools: { additionalTools: ["delegateToSubAgent"] }, threadId: "thread-1" };

    it("comes with the delegate tool in a chat a person is in", async () => {
        expect(await offeredTo(delegates)).toContain("waitForSubAgents");
        expect(await offeredTo({ threadId: "thread-1" })).not.toContain("waitForSubAgents");
    });

    // A headless run that waited would hold the queue its children run on.
    it("is absent from a headless run that may still delegate", async () => {
        const names = await offeredTo({ ...delegates, headless: true, headlessApproved: ["delegateToSubAgent"] });

        expect(names).toContain("delegateToSubAgent");
        expect(names).not.toContain("waitForSubAgents");
    });
});
