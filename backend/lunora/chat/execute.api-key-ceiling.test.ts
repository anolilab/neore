/**
 * A run started with an API key pauses for a person, who approves it in the app. The continuation rebuilds the run
 * from its saved snapshot, and the tools it gets are still capped at `ask` with no device tool, whatever the user
 * set for their own runs. The pause is recorded the way a run records it, the approval is claimed the way the app
 * claims it, and the rebuilt tools are the ones `buildAgentTools` returns to the resumed run.
 */
import { ANONYMOUS_FREE_MODEL } from "@neore/ai/constants";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import schema from "../schema";
import { continueAfterToolApproval } from "./execute";
import { buildToolsForSearchMode } from "./lib/tool-builder";
import { buildAgentTools } from "./lib/agent-tools";
import { claimToolApproval } from "./lib/tool-approval-claim";
import { recordPendingToolApprovals } from "./tool-permissions";

const registry = vi.hoisted(() => new Map<string, unknown>());
const rebuilt = vi.hoisted(() => {
    return { results: [] as { tools: Record<string, { needsApproval?: unknown }> }[] };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

// The tool set the resumed run is handed; the model run after it is not under test.
vi.mock("./lib/agent-tools", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./lib/agent-tools")>();

    return {
        ...actual,
        buildAgentTools: vi.fn(async (...args: Parameters<typeof actual.buildAgentTools>) => {
            const result = await actual.buildAgentTools(...args);

            rebuilt.results.push(result as never);

            return result;
        }),
    };
});

const deviceTools = vi.hoisted(() => vi.fn());

vi.mock("./lib/device-tools", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./lib/device-tools")>()), buildDeviceTools: deviceTools };
});

const OWNER = "owner-1";

/** What a web-search run offers, plus a device tool. */
const BUILT_IN_TOOLS = Object.keys(buildToolsForSearchMode("web"));

const baseConfig = {
    autoMediaEnrichment: false,
    mcpServerNames: [],
    model: ANONYMOUS_FREE_MODEL,
    researchDepth: "balanced" as const,
    searchMode: "web",
    shouldAutoContinue: false,
    toolNames: [...BUILT_IN_TOOLS, "device_laptop__shell_run"],
};

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "auth_functions", await import("../auth/functions"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "bots_functions", await import("../bots/functions"));
    registerModule(registry, "chat_functions", await import("./functions"));
    registerModule(registry, "chat_goals_internal", await import("./goals/internal"));
    registerModule(registry, "chat_memory_chat", await import("./memory-chat"));
    registerModule(registry, "organization_security_session_proof", await import("../organization-security/session-proof"));
    registerModule(registry, "projects_functions", await import("../projects/functions"));
    registerModule(registry, "skills_learned_run", await import("../skills/learned-run"));
    registerModule(registry, "chat_streaming", await import("./streaming"));
    registerModule(registry, "chat_streaming_persistent_library", await import("./streaming/persistent/library"));
    registerModule(registry, "chat_tool_permissions", await import("./tool-permissions"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    rebuilt.results = [];
    deviceTools.mockReset();
    deviceTools.mockResolvedValue({
        descriptors: new Map([["device_laptop__shell_run", { deviceId: "laptop", deviceName: "Laptop", toolName: "shell_run" }]]),
        tools: { device_laptop__shell_run: { description: "Run a command" } },
    });
    // The user lets their own runs use every tool without asking, device tools included.
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("aiUserPreferences", {
            toolPermissions: { ...Object.fromEntries(BUILT_IN_TOOLS.map((name) => [`builtin:${name}`, "auto"])), "device:laptop:shell_run": "auto" },
            userId: OWNER,
        });
    });
});

afterEach(() => {
    harness.close();
});

/** A paused run, as `finishRun` leaves it: the request on the assistant's turn and its snapshot. */
const pause = async (
    origin: "outside_agent" | undefined,
    {
        procedureScopes,
        projectId,
        threadProjectId = projectId,
        toolNames,
    }: {
        procedureScopes?: { botId: string | null; projectId: string | null }[];
        projectId?: string;
        threadProjectId?: string;
        toolNames?: string[];
    } = {},
) =>
    await harness.run(async (ctx: any) => {
        const threadId = await ctx.db.insert("threads", {
            status: "running",
            title: "Chat",
            userId: OWNER,
            ...(threadProjectId && { projectId: threadProjectId }),
        });
        const insert = async (order: number, message: Record<string, unknown>) =>
            await ctx.db.insert("messages", { message, order, status: "success", stepOrder: 0, text: "", threadId, tool: false, userId: OWNER });

        await insert(0, { content: "Search for it", role: "user" });
        await insert(1, {
            content: [
                { input: { query: "x" }, toolCallId: "call1", toolName: "webSearch", type: "tool-call" },
                { approvalId: "ap1", toolCallId: "call1", type: "tool-approval-request" },
            ],
            role: "assistant",
        });

        const streamId = await ctx.db.insert("persistentStreams", {
            expiresAt: Date.now() + 60_000,
            messageId: "m1",
            status: "pending",
            streamingConfig: { contentType: "text", model: baseConfig.model },
            threadId,
            userId: OWNER,
        });

        await ctx.runMutation(recordPendingToolApprovals, {
            approvalIds: ["ap1"],
            config: {
                ...baseConfig,
                ...(origin && { dispatchOrigin: origin }),
                ...(toolNames && { toolNames }),
                ...(projectId && { projectId }),
                ...(procedureScopes && { procedureScopes }),
            },
            threadId: String(threadId),
            userId: OWNER,
        });

        return { streamId: String(streamId), threadId: String(threadId) };
    });

/** The person approves, and the continuation runs with the claimed snapshot. */
const approve = async (ids: { streamId: string; threadId: string }) => {
    const claim = (await harness.run(
        async (ctx: any) =>
            await claimToolApproval(ctx, {
                answeredByImpersonator: false,
                approvalId: "ap1",
                callerId: OWNER,
                decision: "approve",
                threadId: ids.threadId as never,
            }),
    )) as { config?: typeof baseConfig & { dispatchOrigin?: "outside_agent" }; kind: string };

    expect(claim.kind).toBe("claimed");

    await harness.action(
        async (ctx: any) =>
            await ctx.runAction(continueAfterToolApproval, {
                approvalId: "ap1",
                approved: true,
                config: claim.config,
                streamId: ids.streamId,
                threadId: ids.threadId,
                userId: OWNER,
            }),
    );
};

describe("the continuation of a run started with an API key", () => {
    it("keeps the origin through the saved snapshot, and rebuilds no auto tool and no device tool", async () => {
        await approve(await pause("outside_agent"));

        expect(buildAgentTools).toHaveBeenCalledOnce();
        expect(vi.mocked(buildAgentTools).mock.calls[0]?.[1]).toMatchObject({ origin: "outside_agent" });
        expect(deviceTools).not.toHaveBeenCalled();

        const { tools } = rebuilt.results[0]!;

        expect(Object.keys(tools)).not.toContain("device_laptop__shell_run");
        expect(Object.keys(tools).length).toBeGreaterThan(1);

        for (const [name, tool] of Object.entries(tools)) {
            // The browser tool reads its target before it asks (`askAfterLook`): its check is a function that always asks, so
            // it is a function here; every other tool asks outright.
            if (name === "browser") {
                // Called with no user or thread context: the approval still resolves true, never false.
                const needsApproval = tool.needsApproval as unknown as (input: unknown, options: object) => Promise<boolean>;

                expect(typeof needsApproval, name).toBe("function");
                expect(await needsApproval({}, {}), name).toBe(true);
            } else {
                expect(tool.needsApproval, name).toBe(true);
            }
        }
    });

    it("control: the same pause from the app keeps the user's auto tools and offers the device", async () => {
        await approve(await pause(undefined));

        expect(deviceTools).toHaveBeenCalledOnce();

        const { tools } = rebuilt.results[0]!;

        expect(Object.keys(tools)).toContain("device_laptop__shell_run");
        expect(Object.entries(tools).filter(([, tool]) => tool.needsApproval !== true).length).toBeGreaterThan(1);
    });
});

describe("the continuation of a run that offered its project's rule files", () => {
    /** A project of the owner's with one file read when needed. */
    const projectWithAutoFile = async (content = "Run the script.") =>
        (await harness.run(async (ctx: any) => {
            const projectId = await ctx.db.insert("projects", { createdAt: 0, title: "p", userId: OWNER });

            await ctx.db.insert("projectRuleFiles", {
                files: [{ content, description: "How to deploy", id: "d", mode: "auto", title: "Deploy" }],
                projectId,
                updatedAt: 0,
                userId: OWNER,
            });

            return String(projectId);
        })) as string;

    it("offers instruction_read again, over the project's files read anew", async () => {
        const projectId = await projectWithAutoFile();

        await approve(await pause(undefined, { projectId, toolNames: [...baseConfig.toolNames, "instruction_read"] }));

        expect(Object.keys(rebuilt.results[0]!.tools)).toContain("instruction_read");
    });

    it("keeps the tool when the files are gone since the pause, so a call is answered as not found", async () => {
        const projectId = (await harness.run(async (ctx: any) =>
            String(await ctx.db.insert("projects", { createdAt: 0, title: "p", userId: OWNER })),
        )) as string;

        await approve(await pause(undefined, { projectId, toolNames: [...baseConfig.toolNames, "instruction_read"] }));

        expect(Object.keys(rebuilt.results[0]!.tools)).toContain("instruction_read");
    });

    it("reads the project the paused run listed the files from, not the one the thread was moved to meanwhile", async () => {
        const listed = await projectWithAutoFile("Listed project's steps.");
        const movedTo = await projectWithAutoFile("Other project's steps.");

        await approve(await pause(undefined, { projectId: listed, threadProjectId: movedTo, toolNames: [...baseConfig.toolNames, "instruction_read"] }));

        const read = { ...rebuilt.results[0]!.tools.instruction_read, ctx: { userId: OWNER } } as unknown as {
            execute: (input: unknown, options: unknown) => Promise<unknown>;
        };
        const output = await read.execute({ file: "Deploy" }, { messages: [], toolCallId: "call-read" });

        expect(output).toMatchObject({ found: true, text: "Listed project's steps." });
    });

    it("finds nothing for a paused run that recorded no project, even in a thread filed in one", async () => {
        const threadProjectId = await projectWithAutoFile();

        await approve(await pause(undefined, { threadProjectId, toolNames: [...baseConfig.toolNames, "instruction_read"] }));

        const read = { ...rebuilt.results[0]!.tools.instruction_read, ctx: { userId: OWNER } } as unknown as {
            execute: (input: unknown, options: unknown) => Promise<unknown>;
        };

        await expect(read.execute({ file: "Deploy" }, { messages: [], toolCallId: "call-read" })).resolves.toMatchObject({ found: false });
    });

    it("control: a paused run that did not offer it does not get it", async () => {
        const projectId = await projectWithAutoFile();

        await approve(await pause(undefined, { projectId }));

        expect(Object.keys(rebuilt.results[0]!.tools)).not.toContain("instruction_read");
    });
});

describe("the continuation of a run that listed the owner's learned procedures", () => {
    const userScope = [{ botId: null, projectId: null }];
    const withProcedure = [...baseConfig.toolNames, "procedure_read"];

    /** One active procedure of the owner's own scope, with both opt-ins set as given. */
    const seed = async (settings?: { learnedSkillsEnabled?: boolean; memoryEnabled?: boolean }) =>
        (await harness.run(async (ctx: any) => {
            await ctx.db.insert("userSettings", { learnedSkillsEnabled: true, memoryEnabled: true, timezone: "UTC", userId: OWNER, ...settings });
            const threadId = await ctx.db.insert("threads", { status: "active", title: "source", userId: OWNER });

            return String(
                await ctx.db.insert("learnedSkills", {
                    createdAt: 1,
                    lastUsedAt: 1,
                    source: { at: 1, threadId },
                    status: "active",
                    steps: "1. Build, 2. tag.",
                    title: "Release the app",
                    updatedAt: 1,
                    useCount: 0,
                    userId: OWNER,
                    version: 1,
                    whenToUse: "when asked to ship",
                }),
            );
        })) as string;

    const offered = () => vi.mocked(buildAgentTools).mock.calls.at(-1)![1].procedures;

    it("offers procedure_read again, over the procedures listed anew in the scopes the pause recorded", async () => {
        const id = await seed();

        await approve(await pause(undefined, { procedureScopes: userScope, toolNames: withProcedure }));

        expect(Object.keys(rebuilt.results[0]!.tools)).toContain("procedure_read");
        await expect(offered()).resolves.toMatchObject({ listed: [{ _id: id, title: "Release the app" }], scopes: userScope });
    });

    it("offers it to a run started with an API key, asking for each call", async () => {
        await seed();

        await approve(await pause("outside_agent", { procedureScopes: userScope, toolNames: withProcedure }));

        const { tools } = rebuilt.results[0]!;

        expect(Object.keys(tools)).toContain("procedure_read");
        expect(tools.procedure_read!.needsApproval).toBe(true);
    });

    it("keeps the tool over an empty list when the owner turned the opt-in off during the pause", async () => {
        await seed({ learnedSkillsEnabled: false, memoryEnabled: true });

        await approve(await pause(undefined, { procedureScopes: userScope, toolNames: withProcedure }));

        expect(Object.keys(rebuilt.results[0]!.tools)).toContain("procedure_read");
        await expect(offered()).resolves.toMatchObject({ listed: [] });
    });

    it("lists none when the chat was shared during the pause", async () => {
        await seed();

        const ids = await pause(undefined, { procedureScopes: userScope, toolNames: withProcedure });

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadAccess", {
                grantedAt: Date.now() - 1,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission: "read",
                threadId: ids.threadId,
                userId: "guest-1",
            });
        });
        await approve(ids);

        await expect(offered()).resolves.toMatchObject({ listed: [] });
    });

    it("offers none for a paused run that recorded no scopes", async () => {
        await seed();

        await approve(await pause(undefined, { toolNames: withProcedure }));

        expect(Object.keys(rebuilt.results[0]!.tools)).not.toContain("procedure_read");
    });

    it("control: a paused run that did not offer the tool does not get it", async () => {
        await seed();

        await approve(await pause(undefined, { procedureScopes: userScope }));

        expect(Object.keys(rebuilt.results[0]!.tools)).not.toContain("procedure_read");
        expect(offered()).toBeUndefined();
    });
});
