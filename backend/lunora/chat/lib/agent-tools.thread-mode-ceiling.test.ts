/**
 * An organization's ceiling on a chat's permission mode where a run's tools are built. A chat reads the mode through the thread
 * (which the server holds at the ceiling); a run that reads none (headless, or with no chat) takes the ceiling itself, and only
 * `supervised` moves it, since nobody is there to widen anything. A ceiling that cannot be read is `supervised`.
 */
import type { ToolSet } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../../test/registered-api";

// A reference is read as its dispatch key, which the fake ctx below switches on.
vi.mock("../../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

const fakeTool = (name: string) => ({ description: name, execute: async () => name, inputSchema: {} }) as unknown as ToolSet[string];

// `dateTime` is a built-in lookup that answers from data the app holds, so supervised leaves it alone; `webSearch` asks under it.
// `delegateToCodingAgent` asks by default and starts an agent that approves its own tools.
vi.mock("./tool-builder", () => {
    return {
        getToolsForModelAndMode: () => {
            return { dateTime: fakeTool("dateTime"), delegateToCodingAgent: fakeTool("delegateToCodingAgent"), webSearch: fakeTool("webSearch") };
        },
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

/** What `getThreadModeCeilingQuery` answers: `"fail"` throws. */
let ceiling: "auto" | "fail" | "supervised" | null;
/** What `getThreadPermissionMode` answers (the mode the server already held at the ceiling, and that ceiling). */
let threadRead: { ceiling: "auto" | "supervised" | null; mode: "auto" | "full" | "supervised" | null };
/** The stored overrides, and the time-boxed allows. */
let overrides: Record<string, string>;
let grants: Record<string, number>;
/** What `getThreadInternal` answers: the thread a run continues; `"fail"` throws. */
let runThread: "fail" | { organizationId?: string } | null;
let ceilingArgs: unknown[];
let modeArgs: unknown[];

const ctx = () =>
    ({
        runQuery: vi.fn(async (reference: string, args: unknown) => {
            switch (reference) {
                case "agent_threads:getThreadInternal": {
                    if (runThread === "fail") {
                        throw new Error("thread unavailable");
                    }

                    return runThread;
                }
                case "auth_functions:getMCPServersQuery": {
                    return [];
                }
                case "auth_organization_policy:getPermissionCapQuery": {
                    return "auto";
                }
                case "auth_organization_policy:getThreadModeCeilingQuery": {
                    ceilingArgs.push(args);

                    if (ceiling === "fail") {
                        throw new Error("policy unavailable");
                    }

                    return ceiling;
                }
                case "chat_tool_permissions:getLowRiskApprovalContext": {
                    return false;
                }
                case "chat_tool_permissions:getThreadPermissionMode": {
                    modeArgs.push(args);

                    return threadRead;
                }
                case "chat_tool_permissions:getToolPermissionGrantsQuery": {
                    return grants;
                }
                case "chat_tool_permissions:getToolPermissionsQuery": {
                    return overrides;
                }
                default: {
                    return {};
                }
            }
        }),
    }) as never;

const base = { model: "m", searchMode: "web", userId: "owner" } as const;

const sorted = (values: string[]): string[] => values.toSorted((a, b) => a.localeCompare(b));

const names = (tools: ToolSet): string[] => Object.keys(tools).toSorted((a, b) => a.localeCompare(b));

beforeEach(() => {
    ceiling = null;
    threadRead = { ceiling: null, mode: null };
    overrides = {};
    grants = {};
    runThread = {};
    ceilingArgs = [];
    modeArgs = [];
});

const AGENT = "delegateToCodingAgent";
const FUTURE = Date.now() + 3_600_000;

describe("a headless run", () => {
    it("loses the tools a supervised ceiling makes ask when nobody can answer, and keeps the read-only lookup", async () => {
        ceiling = "supervised";

        const { tools } = await buildAgentTools(ctx(), { ...base, headless: true, organizationId: "org-1" });

        expect(names(tools)).toStrictEqual(["dateTime"]);
        expect(ceilingArgs).toStrictEqual([{ organizationId: "org-1", userId: "owner" }]);
    });

    it("pauses for the same tools when it can ask a person", async () => {
        ceiling = "supervised";

        const { requiresApproval, tools } = await buildAgentTools(ctx(), { ...base, headless: true, headlessCanAsk: true, organizationId: "org-1" });

        expect(names(tools)).toStrictEqual(["dateTime", AGENT, "webSearch"]);
        expect(sorted(requiresApproval)).toStrictEqual([AGENT, "webSearch"]);
    });

    it("of a supervised chat's sub-agent asks for its automatic tools, or goes without them where nobody can answer", async () => {
        const child = { ...base, headless: true, organizationId: null, unattendedMode: "supervised" } as const;
        const pausing = await buildAgentTools(ctx(), { ...child, headlessCanAsk: true });
        const worker = await buildAgentTools(ctx(), child);

        expect(pausing.tools.webSearch).toMatchObject({ needsApproval: true });
        expect(names(worker.tools)).toStrictEqual(["dateTime"]);
    });

    it("keeps every tool the run could use with no ceiling, and under an auto ceiling, whatever the bot's mode", async () => {
        for (const value of [null, "auto"] as const) {
            ceiling = value;

            const { tools } = await buildAgentTools(ctx(), { ...base, headless: true, organizationId: "org-1", unattendedMode: "full" });

            expect(names(tools)).toStrictEqual(["dateTime", "webSearch"]);
        }
    });

    it("reads the ceiling in the space of the chat it continues, which names its own organization", async () => {
        ceiling = "supervised";
        runThread = { organizationId: "org-thread" };

        await buildAgentTools(ctx(), { ...base, headless: true, organizationId: "org-1", threadId: "thread-1" });

        expect(ceilingArgs).toStrictEqual([{ organizationId: "org-thread", userId: "owner" }]);
    });

    it("reads nothing for a personal run continuing a personal chat, and holds nothing", async () => {
        ceiling = "supervised";
        runThread = {};

        const { tools } = await buildAgentTools(ctx(), { ...base, headless: true, organizationId: null, threadId: "thread-1" });

        expect(names(tools)).toStrictEqual(["dateTime", "webSearch"]);
        expect(ceilingArgs).toStrictEqual([]);
    });

    it("fails closed without a read when the chat it continues cannot be read: its space is not known", async () => {
        runThread = "fail";

        const { tools } = await buildAgentTools(ctx(), { ...base, headless: true, organizationId: null, threadId: "thread-1" });

        expect(names(tools)).toStrictEqual([]);
        expect(ceilingArgs).toStrictEqual([]);
    });

    it("fails closed: a ceiling that cannot be read is supervised", async () => {
        ceiling = "fail";

        const { tools } = await buildAgentTools(ctx(), { ...base, headless: true, organizationId: "org-1" });

        expect(names(tools)).toStrictEqual(["dateTime"]);
    });

    it("reads nothing for a personal run", async () => {
        ceiling = "supervised";

        const { tools } = await buildAgentTools(ctx(), { ...base, headless: true, organizationId: null });

        expect(names(tools)).toStrictEqual(["dateTime", "webSearch"]);
        expect(ceilingArgs).toStrictEqual([]);
    });
});

describe("a chat run", () => {
    it("asks the thread's mode with the organization the run started in, and reads no separate ceiling", async () => {
        await buildAgentTools(ctx(), { ...base, organizationId: "org-1", threadId: "thread-1" });

        expect(modeArgs).toStrictEqual([{ organizationId: "org-1", threadId: "thread-1", userId: "owner" }]);
        expect(ceilingArgs).toStrictEqual([]);
    });

    it("sends no organization for a personal run", async () => {
        await buildAgentTools(ctx(), { ...base, organizationId: null, threadId: "thread-1" });

        expect(modeArgs).toStrictEqual([{ threadId: "thread-1", userId: "owner" }]);
    });

    it("runs under the mode it reads: a supervised chat asks for the search", async () => {
        threadRead = { ceiling: null, mode: "supervised" };

        const { requiresApproval } = await buildAgentTools(ctx(), { ...base, organizationId: "org-1", threadId: "thread-1" });

        expect(sorted(requiresApproval)).toStrictEqual([AGENT, "webSearch"]);
    });

    it("fails closed: a mode that cannot be read is supervised", async () => {
        const failing = {
            runQuery: vi.fn(async (reference: string) => {
                if (reference === "chat_tool_permissions:getThreadPermissionMode") {
                    throw new Error("thread unavailable");
                }

                return await (ctx() as { runQuery: (reference: string) => Promise<unknown> }).runQuery(reference);
            }),
        } as never;

        const { requiresApproval } = await buildAgentTools(failing, { ...base, organizationId: "org-1", threadId: "thread-1" });

        expect(sorted(requiresApproval)).toStrictEqual([AGENT, "webSearch"]);
    });

    it("takes the ceiling itself when it names no chat at all", async () => {
        ceiling = "supervised";

        const { requiresApproval } = await buildAgentTools(ctx(), { ...base, organizationId: "org-1" });

        expect(sorted(requiresApproval)).toStrictEqual([AGENT, "webSearch"]);
        expect(modeArgs).toStrictEqual([]);
    });

    it("runs a chat with no organization and no chat under the defaults, reading nothing", async () => {
        const { requiresApproval } = await buildAgentTools(ctx(), { ...base, organizationId: null });

        expect(requiresApproval).toStrictEqual([AGENT]);
        expect(ceilingArgs).toStrictEqual([]);
    });
});

describe("the tool that starts a self-approving coding agent", () => {
    it("runs unasked on a member's hour allow where the organization sets no ceiling", async () => {
        grants = { "builtin:delegateToCodingAgent": FUTURE };

        const { requiresApproval } = await buildAgentTools(ctx(), { ...base, organizationId: "org-1", threadId: "thread-1" });

        expect(requiresApproval).not.toContain(AGENT);
    });

    it("keeps asking under a supervised ceiling, whatever the member's allow or stored setting", async () => {
        grants = { "builtin:delegateToCodingAgent": FUTURE };
        overrides = { "builtin:delegateToCodingAgent": "auto" };
        threadRead = { ceiling: "supervised", mode: "supervised" };

        const { requiresApproval } = await buildAgentTools(ctx(), { ...base, organizationId: "org-1", threadId: "thread-1" });

        expect(requiresApproval).toContain(AGENT);
    });

    it("keeps asking under a supervised ceiling in a run that names no chat", async () => {
        grants = { "builtin:delegateToCodingAgent": FUTURE };
        ceiling = "supervised";

        const { requiresApproval } = await buildAgentTools(ctx(), { ...base, organizationId: "org-1" });

        expect(requiresApproval).toContain(AGENT);
    });

    it("keeps asking on a host thread's run, which reads a ceiling and no mode of its own", async () => {
        grants = { "builtin:delegateToCodingAgent": FUTURE };
        threadRead = { ceiling: "supervised", mode: "supervised" };

        const { requiresApproval } = await buildAgentTools(ctx(), { ...base, organizationId: "org-1", threadId: "host-thread" });

        expect(requiresApproval).toContain(AGENT);
    });

    it("keeps the member's allow under an auto ceiling", async () => {
        grants = { "builtin:delegateToCodingAgent": FUTURE };
        threadRead = { ceiling: "auto", mode: null };

        const { requiresApproval } = await buildAgentTools(ctx(), { ...base, organizationId: "org-1", threadId: "thread-1" });

        expect(requiresApproval).not.toContain(AGENT);
    });

    it("keeps asking when the mode read fails, which cannot rule a ceiling out", async () => {
        grants = { "builtin:delegateToCodingAgent": FUTURE };

        const failing = {
            runQuery: vi.fn(async (reference: string) => {
                if (reference === "chat_tool_permissions:getThreadPermissionMode") {
                    throw new Error("thread unavailable");
                }

                return await (ctx() as { runQuery: (reference: string) => Promise<unknown> }).runQuery(reference);
            }),
        } as never;

        const { requiresApproval } = await buildAgentTools(failing, { ...base, organizationId: "org-1", threadId: "thread-1" });

        expect(requiresApproval).toContain(AGENT);
    });
});
