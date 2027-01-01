/**
 * The group-chat turn loop (`run.ts`), driven end to end against the real
 * schema: the real agent (`agent/client`) saves real rows through the real
 * `agent/messages` procedures, the real `persistentChunks` stream is written,
 * and the real approval snapshot is recorded and resumed.
 *
 * Faked at the edges only:
 * - the language models (`ai/test` mocks in `test-models.ts`, scripted per participant and for
 *   the router) — `get-agent.ts` and `lib/utility-model.ts` are the two places a
 *   model is chosen;
 * - `buildAgentTools` (MCP servers and per-tool permissions are not under test);
 * - the user-preference and thread-settings reads, which touch encrypted keys;
 * - `skills` rows, served from memory through `skill-reader.ts` — a `.global()`
 *   (D1) table the harness cannot store. `userSkills` (the opt-in) is real;
 * - the session, read straight off the harness identity (`user` is D1 too).
 */
import { lunoraTest } from "@lunora/testing";
import { MockLanguageModelV3 } from "ai/test";
import type { ToolSet } from "ai";
import { tool } from "ai";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import z from "zod/v4";

import { internalMutation, internalQuery } from "../../_generated/server";
import { buildBranchTree } from "../../agent/branch-tree";
import schema from "../../schema";
import { mappedReferences } from "../../../test/registered-api";

/**
 * The harness's `ctx.runQuery` takes the REGISTERED procedure object, not a
 * generated reference. Both `api.<module>.<fn>` and `internal.<module>.<fn>`
 * resolve through this registry, filled from the real modules in `beforeAll`.
 */
const { registeredOnly, registry } = vi.hoisted(() => {
    const procedures = new Map<string, unknown>();

    return {
        registeredOnly: (reference: { __lunoraRef: string }): unknown => {
            if (!procedures.has(reference.__lunoraRef)) {
                throw new Error(`run.test: no procedure registered for ${reference.__lunoraRef}`);
            }

            return procedures.get(reference.__lunoraRef);
        },
        registry: procedures,
    };
});

// The thread's space is not what this file tests: a personal one, so no organization's model list is read.
vi.mock("../lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: null };
        },
        threadPolicySpace: async () => {
            return { organizationId: null };
        },
    };
});
vi.mock("../../_generated/api", async (importOriginal) => mappedReferences(await importOriginal(), registeredOnly));
vi.mock("../../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), registeredOnly));

/** `skills` rows by id — the D1 table the harness cannot hold. */
const skillRows = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock("../../usage/run-analytics", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../../usage/run-analytics")>()), reportRunEnd: vi.fn() };
});

vi.mock("./skill-reader", () => {
    return {
        readSkills: async (_context: unknown, ids: ReadonlyArray<string>) => ids.map((id) => skillRows.get(id) ?? null),
    };
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

/** The per-reply daily charge (`chat/daily-charge.ts` reads the D1 `user` table): counted, and refusable. */
const replyCharges = vi.hoisted(() => {
    return { allow: Infinity, calls: 0 };
});

/** Per-participant scripts, keyed by the skill instructions `getAgent` receives. */
const speakerModels = vi.hoisted(() => new Map<string, unknown>());
const speakerTools = vi.hoisted(() => new Map<string, unknown>());

/** When set, the faked `buildAgentTools` reports one MCP call's progress through the sink the turn gave it. */
const progressProbe = vi.hoisted(() => {
    return { on: false };
});
/** A thread filed in a project: the file ids each speaker's project-rule read names (`getProjectContextForRun`). */
const projectRuns = vi.hoisted(() => {
    return { fileIds: [] as (string[] | undefined)[], projectId: undefined as string | undefined };
});
/** The model the thread still names (`getThreadSettings`), where a test saves one. */
const threadModel = vi.hoisted(() => {
    return { saved: undefined as string | undefined };
});
/** The organization each faked `buildAgentTools` call was capped by. */
const toolOrganizations = vi.hoisted(() => [] as (string | null | undefined)[]);
const routerScript = vi.hoisted(() => {
    return { calls: 0, failRulesReadAt: 0, rulesReads: 0, speakers: [] as string[] };
});

vi.mock("../lib/get-agent", () => {
    return {
        default: async (model: string, options: { maxSteps?: number; skillContext?: { instructions: string }; tools?: ToolSet }) => {
            // Imported at call time: the agent client and `agent/messages` import
            // each other, and loading them from a mock factory breaks that cycle.
            const { Agent } = await import("../../agent/client");
            const { api } = await import("../../_generated/api");
            const { dispatchingModel } = await import("./test-models");

            // The model is picked per CALL from the system prompt, which carries
            // the participant's instructions — also on a continuation, whose
            // agent gets its instructions from the snapshot after construction.
            return new Agent(api as never, {
                instructions: options.skillContext?.instructions ?? "",
                languageModel: dispatchingModel(speakerModels as never) as never,
                maxSteps: options.maxSteps ?? 5,
                name: model,
                tools: options.tools,
            });
        },
    };
});

vi.mock("../lib/agent-tools", () => {
    return {
        buildAgentTools: async (
            _ctx: unknown,
            options: { mcpProgress?: (tool: { serverName: string; toolCallId: string; toolName: string }) => any; organizationId?: string | null },
        ) => {
            toolOrganizations.push(options.organizationId);

            if (progressProbe.on) {
                const call = options.mcpProgress?.({ serverName: "Docs", toolCallId: "call_1", toolName: "index" });

                call?.push({ progress: 1, total: 2 });
                await call?.finish();
            }

            // Both the fresh run and the snapshot rebuild get the approval-gated tool.
            const tools = (speakerTools.get("all") ?? {}) as ToolSet;

            return { mcpClients: [], mcpLabels: {}, mcpServerNames: [], permissionKeys: {}, tools };
        },
    };
});

vi.mock("../../lib/utility-model", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/utility-model")>()),
        getUtilityModel: async () => {
            routerScript.calls += 1;

            const { routerModel } = await import("./test-models");

            return routerModel(routerScript.speakers);
        },
    };
});

const { continueGroupAfterToolApproval, runGroupTurn } = await import("./run");
const { reportRunEnd } = await import("../../usage/run-analytics");

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "owner-user";

let harness: Harness;
let threadId: string;
let promptId: string;
let streamId: string;
const skillIds: Record<string, string> = {};

const { scriptedModel, stalledModel, stoppedStep, textStep, toolCallStep } = await import("./test-models");
const { archiveThread } = await import("../../agent/threads");

type ScriptedModel = ReturnType<typeof scriptedModel>;

/** Fakes for reads the loop makes that are not under test. */
const fakeProcedures = () => {
    const prefs = internalQuery.input({ userId: v.string() }).query(async () => {
        return { language: undefined, location: undefined, memoryEnabled: false, timezone: undefined };
    });
    const agentPrefs = internalQuery.input({ userId: v.string() }).query(async () => {
        routerScript.rulesReads += 1;

        if (routerScript.rulesReads === routerScript.failRulesReadAt) {
            throw new Error("D1 unavailable");
        }

        return { autoMediaEnrichment: false };
    });
    const keys = internalQuery.input({ userId: v.string() }).query(async () => {
        return {};
    });
    const threadSettings = internalQuery
        .input({ threadId: v.string() })
        .query(async () =>
            projectRuns.projectId || threadModel.saved
                ? { ...(projectRuns.projectId && { projectId: projectRuns.projectId }), model: threadModel.saved }
                : null,
        );
    const projectContext = internalQuery
        .input({ fileIds: v.optional(v.array(v.string())), projectId: v.string(), userId: v.string() })
        .query(async ({ args }) => {
            projectRuns.fileIds.push(args.fileIds);

            return null;
        });

    // The person's sensitive terms are encrypted, and these tests save none: a run gets no mask.
    registry.set(
        "chat_sensitive_terms_store:getSensitiveTermsQuery",
        internalQuery
            .input({ userId: v.string() })
            .output(v.array(v.string()))
            .query(async () => []),
    );
    registry.set("auth_functions:getUserPreferencesQuery", prefs);
    registry.set("auth_functions:getManagedPreferencesQuery", prefs);
    registry.set("auth_functions:getAgentModulePreferencesQuery", agentPrefs);
    registry.set("auth_functions:getDecryptedProviderKeysQuery", keys);
    // Asked only when a turn runs on a paid model.
    registry.set(
        "auth_functions:getUserRunPlanQuery",
        internalQuery.input({ organizationId: v.optional(v.string()), userId: v.string() }).query(async () => {
            return { isAdmin: false, plan: "premium" };
        }),
    );
    registry.set("chat_functions:getThreadSettings", threadSettings);
    registry.set("projects_functions:getProjectContextForRun", projectContext);
    // Scheduled after the turn; the fake scheduler only runs it on `runPending()`.
    registry.set("chat_functions:generateFollowupSuggestionsForThread", threadSettings);
    // `afterRun` notes Daily Brief activity after every reply; likewise only scheduled.
    registry.set("notifications_daily_brief:noteDailyBriefActivity", prefs);
    // …and the per-day usage rollup (`usage/activity.ts`).
    registry.set("usage_activity:recordReplyUsage", prefs);
    registry.set(
        "chat_daily_charge:chargeDailyUnit",
        internalMutation.input({ kind: v.string(), organizationId: v.optional(v.string()), userId: v.string() }).mutation(async () => {
            replyCharges.calls += 1;

            return replyCharges.calls <= replyCharges.allow;
        }),
    );
};

beforeAll(async () => {
    const modules: Record<string, Record<string, unknown>> = {
        agent_branches: await import("../../agent/branches"),
        agent_context_reset_read: await import("../../agent/context-reset-read"),
        agent_messages: await import("../../agent/messages"),
        agent_streams: await import("../../agent/streams"),
        agent_threads: await import("../../agent/threads"),
        chat_approval_reminder_sweep: await import("../approval-reminder-sweep"),
        chat_group_functions: await import("./functions"),
        chat_mcp_tool_labels: await import("../mcp-tool-labels"),
        chat_streaming_persistent_library: await import("../streaming/persistent/library"),
        chat_tool_permissions: await import("../tool-permissions"),
    };

    for (const [module, exports] of Object.entries(modules)) {
        for (const [name, value] of Object.entries(exports)) {
            registry.set(`${module}:${name}`, value);
        }
    }

    fakeProcedures();
}, 60_000);
// (The hook imports eight module graphs cold. On a slow Windows runner that took
// longer than the 10 s default, with no change to what the tests check.)

const insertSkill = async (slug: string) => {
    const id = `skill_${slug}`;

    skillRows.set(id, { _id: id, description: `The ${slug}`, instructions: `INSTR:${slug}`, name: slug.toUpperCase(), slug, userId: OWNER });
    await harness.run(async (ctx: any) => await ctx.db.insert("userSkills", { addedAt: 1, enabled: true, skillId: id, userId: OWNER }));
    skillIds[slug] = id;

    return id;
};

const setGroup = async (
    mode: "debate" | "mention-only" | "parallel" | "round-robin" | "supervisor",
    slugs: string[],
    options: { debateRounds?: number; synthesizer?: string } = {},
) =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.patch("threads", threadId, {
                groupChat: {
                    ...(options.debateRounds !== undefined && { debateRounds: options.debateRounds }),
                    ...(options.synthesizer !== undefined && { synthesizerSkillId: skillIds[options.synthesizer] }),
                    mode,
                    participants: slugs.map((slug) => {
                        return { addedAt: 1, skillId: skillIds[slug] };
                    }),
                },
            }),
    );

const groupConfig = async () =>
    await harness.run(async (ctx: any) => {
        const { getGroupRunConfig } = await import("./functions");

        return await ctx.runQuery(getGroupRunConfig, { threadId, userId: OWNER });
    });

const runTurn = async (userPrompt = "Draft a tagline", origin?: "outside_agent", model = "test-model") => {
    const config = await groupConfig();

    if (!config) {
        throw new Error("not a group thread");
    }

    await harness.action(
        async (ctx: any) =>
            await runGroupTurn(
                ctx,
                {
                    isAnonymous: false,
                    messageId: promptId,
                    ...(origin && { origin }),
                    streamId,
                    streamingConfig: { model },
                    threadId,
                    userId: OWNER,
                    userPrompt,
                },
                config as never,
            ),
    );
};

const rows = async (): Promise<any[]> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
                .collect(),
    );

const assistantRows = async () => {
    const all = await rows();

    return all.filter((row) => row.message?.role === "assistant");
};

/** Who replied this turn, in order. */
const speakersSaid = async () => {
    const replies = await assistantRows();

    return replies.map((row) => row.agentName);
};

const chunks = async (): Promise<any[]> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db
                .query("persistentChunks")
                .withIndex("by_streamId_seq", (q: any) => q.eq("streamId", streamId))
                .collect(),
    );

const statusOf = async (id: string) =>
    await harness.run(async (ctx: any) => {
        const stream = await ctx.db.get("persistentStreams", id);

        return stream.status;
    });

const streamStatus = async () => await statusOf(streamId);

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    skillRows.clear();
    vi.mocked(reportRunEnd).mockClear();
    speakerModels.clear();
    speakerTools.clear();
    progressProbe.on = false;
    toolOrganizations.length = 0;
    projectRuns.fileIds.length = 0;
    projectRuns.projectId = undefined;
    threadModel.saved = undefined;
    routerScript.calls = 0;
    routerScript.failRulesReadAt = 0;
    routerScript.rulesReads = 0;
    routerScript.speakers = [];
    replyCharges.allow = Infinity;
    replyCharges.calls = 0;

    threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "running", title: "Group", userId: OWNER }));
    promptId = await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("messages", {
                message: { content: "Draft a tagline", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                text: "Draft a tagline",
                threadId,
                tool: false,
                userId: OWNER,
            }),
    );
    streamId = await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("persistentStreams", {
                expiresAt: Date.now() + 60_000,
                messageId: promptId,
                status: "pending",
                streamingConfig: { contentType: "text", model: "test-model" },
                threadId,
                userId: OWNER,
            }),
    );

    for (const slug of ["writer", "checker", "reviewer", "designer", "editor"]) {
        await insertSkill(slug);
        speakerModels.set(`INSTR:${slug}`, scriptedModel([textStep(`${slug} says hi.`)]));
    }
});

afterEach(() => {
    harness.close();
});

describe("runGroupTurn — supervisor with two routed speakers", () => {
    it("reports a speaker that failed after another finished as one failed run", async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        routerScript.speakers = ["p1", "p2"];
        speakerModels.set(
            "INSTR:checker",
            new MockLanguageModelV3({
                doStream: async () => {
                    throw new Error("provider exploded");
                },
            }),
        );

        await expect(runTurn()).rejects.toThrow("provider exploded");

        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => call[2].outcome)).toEqual(["completed", "failed"]);
    });

    it("falls back to the rotation, without asking the router, when the model filter rules cannot be read", async () => {
        await setGroup("supervisor", ["writer", "checker", "reviewer"]);
        routerScript.speakers = ["p2", "p1"];
        // The turn context reads the rules first; the routing read is the second, and only it fails.
        routerScript.failRulesReadAt = 2;

        await runTurn();

        expect(routerScript.calls).toBe(0);
        expect(await speakersSaid()).toStrictEqual(["WRITER"]);
        expect(await streamStatus()).toBe("done");
    });

    it("saves both replies in order, labelled, the second continuing the first on the same branch", async () => {
        await setGroup("supervisor", ["writer", "checker", "reviewer"]);
        routerScript.speakers = ["p2", "p1"];

        await runTurn();

        expect(routerScript.calls).toBe(1);

        const replies = await assistantRows();

        expect(replies.map((row) => [row.agentName, row.speakerSkillId, row.text])).toStrictEqual([
            ["CHECKER", skillIds.checker, "checker says hi."],
            ["WRITER", skillIds.writer, "writer says hi."],
        ]);
        // Each speaker is a run of its own for product analytics.
        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => [call[2].feature, call[2].outcome])).toEqual([
            ["group", "completed"],
            ["group", "completed"],
        ]);
        // Speaker 2 is a new turn order, explicitly parented on speaker 1's row…
        expect(replies[1].order).toBeGreaterThan(replies[0].order);
        expect(replies[1].parentMessageId).toBe(replies[0]._id);

        // …so the tree has no fork: nobody has a sibling (a regenerate would).
        const all = await rows();
        const tree = buildBranchTree(all);

        for (const row of all) {
            const parent = tree.parentOf(row._id);

            expect(parent === undefined ? [] : tree.childrenOf(parent)).toHaveLength(parent === undefined ? 0 : 1);
        }

        // One stream, a marker per speaker, closed once at the end.
        const markers = await chunks().then((list) => list.filter((chunk) => chunk.speaker).map((chunk) => chunk.speaker.name));

        expect(markers).toStrictEqual(["CHECKER", "WRITER"]);
        expect(await streamStatus()).toBe("done");
    });

    it("shows the second speaker the first one's reply as labelled data, not as its own words", async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        routerScript.speakers = ["p2", "p1"];

        await runTurn();

        const writerModel = speakerModels.get("INSTR:writer") as ScriptedModel;
        const prompt = JSON.stringify(writerModel.doStreamCalls[0]?.prompt);

        expect(prompt).toContain(String.raw`participant_message from=\"CHECKER\"`);
        expect(prompt).toContain("checker says hi.");
    });

    it("keeps the speakers thinking in a chat saved on a retired model that always reasoned", async () => {
        await setGroup("supervisor", ["writer"]);
        routerScript.speakers = ["p1"];
        threadModel.saved = "openai/o3";
        await runTurn("Draft a tagline", undefined, "openai/gpt-5.1");

        expect((speakerModels.get("INSTR:writer") as ScriptedModel).doStreamCalls[0]?.providerOptions).toMatchObject({
            openrouter: { reasoning: { effort: "medium" } },
        });
    });

    it("asks for no effort in a chat that was never on such a model", async () => {
        await setGroup("supervisor", ["writer"]);
        routerScript.speakers = ["p1"];
        threadModel.saved = "openai/gpt-5.1";
        await runTurn("Draft a tagline", undefined, "openai/gpt-5.1");

        expect((speakerModels.get("INSTR:writer") as ScriptedModel).doStreamCalls[0]?.providerOptions?.openrouter).toBeUndefined();
    });
});

describe("runGroupTurn — cap and mentions", () => {
    it("runs at most three speakers even when the router asks for five", async () => {
        await setGroup("supervisor", ["writer", "checker", "reviewer", "designer", "editor"]);
        routerScript.speakers = ["p1", "p2", "p3", "p4", "p5"];

        await runTurn();

        expect(await speakersSaid()).toStrictEqual(["WRITER", "CHECKER", "REVIEWER"]);
        expect((speakerModels.get("INSTR:designer") as ScriptedModel).doStreamCalls).toHaveLength(0);
        expect((speakerModels.get("INSTR:editor") as ScriptedModel).doStreamCalls).toHaveLength(0);
    });

    it("lets an @mention pick the speaker and never asks the router", async () => {
        await setGroup("supervisor", ["writer", "checker", "designer"]);
        routerScript.speakers = ["p1", "p2"];

        await runTurn("What do you think, @designer?");

        expect(routerScript.calls).toBe(0);
        expect(await speakersSaid()).toStrictEqual(["DESIGNER"]);
    });
});

describe("runGroupTurn — organization cap", () => {
    it("caps a temporary chat's speakers by the organization it was started in, not the space the turn is sent from", async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        routerScript.speakers = ["p1", "p2"];
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { capOrganizationId: "org-temp", isTemporary: true }));

        await runTurn();

        expect(toolOrganizations.length).toBeGreaterThan(0);
        expect(new Set(toolOrganizations)).toStrictEqual(new Set(["org-temp"]));
    });
});

describe("runGroupTurn — MCP tool progress", () => {
    it("relays a running tool call's progress on the turn's stream, like a single-thread run", async () => {
        await setGroup("supervisor", ["writer"]);
        routerScript.speakers = ["p1"];
        progressProbe.on = true;

        await runTurn();

        const written = await chunks();
        const progress = written.flatMap((chunk) => (chunk.toolProgress ? [chunk.toolProgress] : []));

        expect(progress).toStrictEqual([
            { progress: 1, serverName: "Docs", toolCallId: "call_1", toolName: "index", total: 2 },
            { ended: true, serverName: "Docs", toolCallId: "call_1", toolName: "index" },
        ]);
    });
});

describe("runGroupTurn — tool context", () => {
    it("names each speaker's reply, not the group thread, so a site is asked about once per reply", async () => {
        const { createTool } = await import("../../agent/client");
        const replyKeys: (string | undefined)[] = [];

        await setGroup("supervisor", ["writer"]);
        routerScript.speakers = ["p1"];
        speakerTools.set("all", {
            probe: createTool({
                description: "records the reply key",
                execute: async (toolCtx) => {
                    replyKeys.push(toolCtx.replyKey);

                    return "ok";
                },
                inputSchema: z.object({}),
            }),
        });
        speakerModels.set("INSTR:writer", scriptedModel([toolCallStep("probe", "call-1"), textStep("writer after the tool.")]));

        await runTurn();

        expect(replyKeys).toStrictEqual([streamId]);
        expect(replyKeys).not.toContain(threadId);
    });
});

describe("runGroupTurn — stop", () => {
    it("lets the current speaker finish and never starts the next one", async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        routerScript.speakers = ["p1", "p2"];

        // The user presses Stop while the writer is talking.
        speakerModels.set(
            "INSTR:writer",
            scriptedModel([textStep("writer says hi.")], async () => {
                await harness.run(async (ctx: any) => {
                    const thread = await ctx.db.get("threads", threadId);

                    await ctx.db.patch("threads", threadId, { groupChat: { ...thread.groupChat, stopRequestedAt: Date.now() } });
                });
            }),
        );

        await runTurn();

        expect(await speakersSaid()).toStrictEqual(["WRITER"]);
        expect((speakerModels.get("INSTR:checker") as ScriptedModel).doStreamCalls).toHaveLength(0);
        expect(await streamStatus()).toBe("done");
    });

    it("a stop from the composer or sidebar saves the reply the speaker was writing, and starts no one else", async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        routerScript.speakers = ["p1", "p2"];

        // The stop ends the stream while the writer is mid-reply; the model only ends once it is aborted.
        speakerModels.set(
            "INSTR:writer",
            stalledModel("writer says hi.", async () => {
                const { stopActiveForThread } = await import("../streaming/persistent/library");

                await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId }));
            }),
        );

        await runTurn();

        const replies = await assistantRows();

        expect(replies.map((row) => row.agentName)).toStrictEqual(["WRITER"]);
        expect(JSON.stringify(replies[0].message.content)).toContain("writer says hi.");
        expect((speakerModels.get("INSTR:checker") as ScriptedModel).doStreamCalls).toHaveLength(0);
        expect(await streamStatus()).toBe("done");
    });

    it("stopping a later speaker saves its reply in its own order, after the first speaker's, and stamped as its own", async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        routerScript.speakers = ["p1", "p2"];

        speakerModels.set(
            "INSTR:checker",
            stalledModel("checker says hi.", async () => {
                const { stopActiveForThread } = await import("../streaming/persistent/library");

                await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId }));
            }),
        );

        await runTurn();

        const replies = await assistantRows();

        expect(replies.map((row) => [row.agentName, row.speakerSkillId, row.text])).toStrictEqual([
            ["WRITER", skillIds.writer, "writer says hi."],
            ["CHECKER", skillIds.checker, "checker says hi."],
        ]);
        // A continuation: its own order, branching from the first speaker's row.
        expect(replies[1].order).toBeGreaterThan(replies[0].order);
        expect(replies[1].parentMessageId).toBe(replies[0]._id);
        expect(await streamStatus()).toBe("done");
    });

    it("a step whose last text lands after the stop is saved once, as the speaker's own", async () => {
        await setGroup("supervisor", ["writer"]);
        routerScript.speakers = ["p1"];

        // "Hi" is written before the stop; " there" is buffered and owed, and the step finishes after the stop.
        speakerModels.set(
            "INSTR:writer",
            stoppedStep("Hi", " there", async () => {
                const { stopActiveForThread } = await import("../streaming/persistent/library");

                for (let attempt = 0; attempt < 400; attempt += 1) {
                    const written = await chunks();

                    if (written.some((chunk) => chunk.text === "Hi")) {
                        break;
                    }

                    await new Promise<void>((resolve) => {
                        setTimeout(resolve, 5);
                    });
                }

                await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId }));
            }),
        );

        await runTurn();

        const replies = await assistantRows();

        expect(replies.map((row) => [row.agentName, row.speakerSkillId, row.status, row.text])).toStrictEqual([
            ["WRITER", skillIds.writer, "success", "Hi there"],
        ]);
        expect(await streamStatus()).toBe("done");

        // The stopped reply is on the usage page, once.
        expect(harness.scheduler.list().filter((job) => "replyKey" in ((job.args ?? {}) as object))).toHaveLength(1);
    });

    it("does not carry a stop from an earlier turn into the next one", async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        await harness.run(async (ctx: any) => {
            const thread = await ctx.db.get("threads", threadId);

            await ctx.db.patch("threads", threadId, { groupChat: { ...thread.groupChat, stopRequestedAt: Date.now() - 60_000 } });
        });
        routerScript.speakers = ["p1", "p2"];

        await runTurn();

        expect(await speakersSaid()).toStrictEqual(["WRITER", "CHECKER"]);
    });
});

describe("runGroupTurn — tool approval inside a group turn", () => {
    const setUpPausingWriter = async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        routerScript.speakers = ["p1", "p2"];
        speakerTools.set("all", {
            dangerous: tool({ description: "needs approval", execute: async () => "done", inputSchema: z.object({}), needsApproval: true }),
        });
        speakerModels.set("INSTR:writer", scriptedModel([toolCallStep("dangerous", "call-1"), textStep("writer after the tool.")]));
    };

    const approvalRow = async () =>
        await harness.run(async (ctx: any) => {
            const [row] = await ctx.db.query("toolApprovalRuns").collect();

            return row;
        });

    const resume = async (approved: boolean) => {
        const row = await approvalRow();
        const resumeStreamId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    messageId: row.approvalId,
                    status: "pending",
                    streamingConfig: { contentType: "text", model: row.config.model },
                    threadId,
                    userId: OWNER,
                }),
        );

        await harness.action(
            async (ctx: any) =>
                await continueGroupAfterToolApproval(ctx, {
                    approvalId: row.approvalId,
                    approved,
                    config: row.config,
                    streamId: resumeStreamId,
                    threadId,
                    userId: OWNER,
                }),
        );

        return resumeStreamId;
    };

    it("pauses the turn, recording the paused participant and the queue behind it", async () => {
        await setUpPausingWriter();

        await runTurn();

        const row = await approvalRow();

        expect(row.config.group).toMatchObject({
            baseModel: "test-model",
            queue: [skillIds.checker],
            skillId: skillIds.writer,
            spokenSkillIds: [skillIds.writer],
        });
        expect((speakerModels.get("INSTR:checker") as ScriptedModel).doStreamCalls).toHaveLength(0);
        // The pause closes the stream; the continuation opens its own.
        expect(await streamStatus()).toBe("done");
    });

    it("drops the paused turn's saved references, and leaves its plain tool approval answerable, when a new message moves the conversation on", async () => {
        await setUpPausingWriter();

        await runTurn();

        const { storeRequestedSecret } = await import("../lib/secret-requests");
        const { createStreamWithMessage } = await import("../streaming/index");
        const row = await approvalRow();
        const ref = await harness.run(
            async (ctx: any) =>
                await storeRequestedSecret(ctx, {
                    approvalId: "other-approval",
                    label: "L",
                    now: Date.now(),
                    replyKey: row.config.replyKey ?? row.streamId,
                    threadId: threadId as never,
                    use: { kind: "provider_key", provider: "openai" },
                    userId: OWNER,
                    value: "sk-live-0123456789-supersecret",
                }),
        );

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(createStreamWithMessage, {
                    messageId: "next",
                    streamingConfig: { contentType: "text", model: "m" },
                    threadId,
                    userId: OWNER,
                }),
        );

        const stored = await harness.run(async (ctx: any) => await ctx.db.query("requestedSecrets").collect());
        const secret = stored.find((r: { ref: string }) => r.ref === ref);

        expect(secret).toMatchObject({ status: "abandoned" });
        expect(secret.encryptedValue).toBeUndefined();
        expect(await approvalRow()).toMatchObject({ status: "pending" });
    });

    it("gives the speakers after an approval the project rules for the message's files, as the first speaker got them", async () => {
        await setUpPausingWriter();
        projectRuns.projectId = "project-1";
        // Read by the speakers' prompt for the message's attachment; never signed, as the message carries no file part.
        registry.set(
            "agent_files:getStorageKeys",
            internalQuery.input({ fileIds: v.array(v.string()) }).query(async () => {
                return {};
            }),
        );
        await harness.run(async (ctx: any) => await ctx.db.patch("messages", promptId, { fileIds: ["file-sql"] }));

        await runTurn();

        const paused = await approvalRow();

        expect(paused.config.group).toMatchObject({ fileIds: ["file-sql"] });

        await resume(true);

        expect(projectRuns.fileIds).toStrictEqual([["file-sql"], ["file-sql"]]);
    });

    it("keeps what started the turn in the snapshot, so a person's answer does not turn an outside agent's turn into the lead's", async () => {
        await setUpPausingWriter();
        await runTurn("Draft a tagline", "outside_agent");

        const row = await approvalRow();

        expect(row.config.dispatchOrigin).toBe("outside_agent");
    });

    it("records no origin for the user's own turn", async () => {
        await setUpPausingWriter();
        await runTurn();

        const row = await approvalRow();

        expect(row.config).not.toHaveProperty("dispatchOrigin");
    });

    it("brings back a chat the owner archived mid-turn when a speaker pauses for an approval", async () => {
        await setGroup("supervisor", ["writer"]);
        routerScript.speakers = ["p1"];
        speakerTools.set("all", {
            dangerous: tool({ description: "needs approval", execute: async () => "done", inputSchema: z.object({}), needsApproval: true }),
        });
        speakerModels.set(
            "INSTR:writer",
            scriptedModel([toolCallStep("dangerous", "call-1")], async () => {
                await harness.run(async (ctx: any) => await ctx.runMutation(archiveThread, { threadId }));
            }),
        );

        await runTurn();

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));

        expect(thread).toMatchObject({ awaitingInput: "approval", status: "active" });
    });

    it("removes the pause when the user stops the resumed participant", async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        routerScript.speakers = ["p1", "p2"];
        speakerTools.set("all", {
            dangerous: tool({ description: "needs approval", execute: async () => "done", inputSchema: z.object({}), needsApproval: true }),
        });

        let streams = 0;

        // The second stream is the resumed participant's: the user stops it as it starts.
        speakerModels.set(
            "INSTR:writer",
            scriptedModel([toolCallStep("dangerous", "call-1"), textStep("writer after the tool.")], async () => {
                streams += 1;

                if (streams === 2) {
                    const { stopActiveForThread } = await import("../streaming/persistent/library");

                    await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId }));
                }
            }),
        );

        await runTurn();

        const awaiting = async () =>
            await harness.run(async (ctx: any) => {
                const thread = await ctx.db.get("threads", threadId);

                return thread?.awaitingInput;
            });

        expect(await awaiting()).toBe("approval");

        await resume(true);

        expect(await awaiting()).toBeUndefined();
    });

    it("resumes the paused participant, then runs the rest of the queue without re-routing", async () => {
        await setUpPausingWriter();
        await runTurn();

        const resumeStreamId = await resume(true);

        expect(routerScript.calls).toBe(1);

        // The approved tool ran.
        const toolResult = await rows().then((all) => all.find((row) => row.message?.role === "tool"));

        expect(JSON.stringify(toolResult?.message.content)).toContain("done");
        // …and is labelled as the paused participant's, like the rest of its reply.
        expect([toolResult?.agentName, toolResult?.speakerSkillId]).toStrictEqual(["WRITER", skillIds.writer]);

        const replies = await assistantRows().then((all) => all.filter((row) => row.text));

        expect(replies.map((row) => [row.agentName, row.speakerSkillId, row.text])).toStrictEqual([
            ["WRITER", skillIds.writer, "writer after the tool."],
            ["CHECKER", skillIds.checker, "checker says hi."],
        ]);
        // The checker continues from the writer's resumed reply, on the same branch.
        expect(replies[1].parentMessageId).toBe(replies[0]._id);

        const resumed = await harness.run(
            async (ctx: any) =>
                await ctx.db
                    .query("persistentChunks")
                    .withIndex("by_streamId_seq", (q: any) => q.eq("streamId", resumeStreamId))
                    .collect(),
        );

        expect(resumed.filter((chunk: any) => chunk.speaker).map((chunk: any) => chunk.speaker.name)).toStrictEqual(["WRITER", "CHECKER"]);
        expect(await statusOf(resumeStreamId)).toBe("done");
    });

    it("shows the resumed participant the others as labelled data and its own tool call intact", async () => {
        await setUpPausingWriter();
        // The checker speaks first, so its reply is in the history the resumed writer reads.
        routerScript.speakers = ["p2", "p1"];

        await runTurn();
        await resume(true);

        const writerModel = speakerModels.get("INSTR:writer") as ScriptedModel;
        const resumedPrompt = writerModel.doStreamCalls[1]?.prompt ?? [];
        const serialised = JSON.stringify(resumedPrompt);

        expect(serialised).toContain(String.raw`participant_message from=\"CHECKER\"`);
        // Never the checker's words as an assistant turn of the writer's own.
        expect(
            resumedPrompt.filter((message) => message.role === "assistant").some((message) => JSON.stringify(message.content).includes("checker says hi.")),
        ).toBe(false);
        // The approved call reaches the model with its result, so the step can continue.
        expect(resumedPrompt.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("call-1"))).toBe(true);
        expect(resumedPrompt.some((message) => message.role === "tool" && JSON.stringify(message.content).includes("done"))).toBe(true);
    });

    it("fails the continuation cleanly when the paused participant lost access meanwhile", async () => {
        await setUpPausingWriter();
        await runTurn();
        skillRows.delete(skillIds.writer!);

        await expect(resume(true)).rejects.toThrow("Participant is no longer available");
        expect((speakerModels.get("INSTR:checker") as ScriptedModel).doStreamCalls).toHaveLength(0);
    });
});

describe("runGroupTurn — participant access between turns", () => {
    it("skips a participant whose skill was disabled or deleted since it joined", async () => {
        await setGroup("round-robin", ["writer", "checker", "reviewer"]);
        await harness.run(async (ctx: any) => {
            const [row] = await ctx.db
                .query("userSkills")
                .withIndex("by_user_and_skill", (q: any) => q.eq("userId", OWNER).eq("skillId", skillIds.writer))
                .collect();

            await ctx.db.patch("userSkills", row._id, { enabled: false });
        });
        skillRows.delete(skillIds.checker!);

        const config: any = await groupConfig();

        expect(config.participants.map((p: any) => p.skillId)).toStrictEqual([skillIds.reviewer]);

        // Mentioning the disabled one does not bring it back.
        await runTurn("@writer please");

        expect(await speakersSaid()).toStrictEqual(["REVIEWER"]);
        expect((speakerModels.get("INSTR:writer") as ScriptedModel).doStreamCalls).toHaveLength(0);
    });

    it("refuses a skill shared by someone else and not opted into", async () => {
        skillRows.set("skill_foreign", {
            _id: "skill_foreign",
            description: "",
            instructions: "x",
            name: "FOREIGN",
            slug: "foreign",
            userId: "someone-else",
            visibility: "private",
        });
        await harness.run(async (ctx: any) => await ctx.db.insert("userSkills", { addedAt: 1, enabled: true, skillId: "skill_foreign", userId: OWNER }));
        skillIds.foreign = "skill_foreign";
        await setGroup("supervisor", ["writer", "foreign"]);

        const config: any = await groupConfig();

        expect(config.participants.map((p: any) => p.skillId)).toStrictEqual([skillIds.writer]);
    });

    it("errors the turn cleanly when no participant is usable any more", async () => {
        await setGroup("supervisor", ["writer"]);
        skillRows.delete(skillIds.writer!);

        await expect(runTurn()).rejects.toThrow("None of this group's participants are available");
        expect(await assistantRows()).toHaveLength(0);
    });
});

describe("participant management", () => {
    const STRANGER = "stranger-user";

    it("lets only the owner change participants or mode", async () => {
        await setGroup("supervisor", ["writer", "checker"]);
        const { updateGroupChat } = await import("./functions");

        await expect(
            harness
                .withIdentity({ userId: STRANGER } as never)
                .mutation(updateGroupChat as never, { mode: "round-robin", skillIds: [skillIds.writer], threadId } as never),
            // A stranger holds no grant, so row-level security hides the thread
            // itself: the same answer as a thread that does not exist.
        ).rejects.toThrow("Thread not found");

        await harness
            .withIdentity({ userId: OWNER } as never)
            .mutation(updateGroupChat as never, { mode: "round-robin", skillIds: [skillIds.writer, skillIds.reviewer], threadId } as never);

        const thread: any = await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));

        expect(thread.groupChat.mode).toBe("round-robin");
        expect(thread.groupChat.participants.map((p: any) => p.skillId)).toStrictEqual([skillIds.writer, skillIds.reviewer]);
    });

    it("refuses to add a skill the owner has not enabled", async () => {
        await setGroup("supervisor", ["writer"]);
        skillRows.set("skill_off", { _id: "skill_off", description: "", instructions: "x", name: "OFF", slug: "off", userId: OWNER });
        const { updateGroupChat } = await import("./functions");

        await expect(
            harness
                .withIdentity({ userId: OWNER } as never)
                .mutation(updateGroupChat as never, { mode: "supervisor", skillIds: [skillIds.writer, "skill_off"], threadId } as never),
        ).rejects.toThrow("not available");
    });

    it("accepts an enabled skill however many other skills the owner has enabled", async () => {
        await setGroup("supervisor", ["writer"]);

        // More enabled skills than any capped list reads, all ahead of the one added.
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 60; index += 1) {
                await ctx.db.insert("userSkills", { addedAt: 1, enabled: true, skillId: `skill_filler_${String(index)}`, userId: OWNER });
            }
        });

        const late = await insertSkill("late");
        const { updateGroupChat } = await import("./functions");

        await harness
            .withIdentity({ userId: OWNER } as never)
            .mutation(updateGroupChat as never, { mode: "supervisor", skillIds: [skillIds.writer, late], threadId } as never);

        const config: any = await groupConfig();

        expect(config.participants.map((participant: { skillId: string }) => participant.skillId)).toStrictEqual([skillIds.writer, late]);
    });

    it("does not let a stranger stop someone else's turn", async () => {
        await setGroup("supervisor", ["writer"]);
        const { stopGroupTurn } = await import("./functions");

        await expect(harness.withIdentity({ userId: STRANGER } as never).mutation(stopGroupTurn as never, { threadId } as never)).rejects.toThrow(
            "Not allowed",
        );
    });
});

/** The system prompt and the conversation one participant's `n`-th model call received. */
const promptOf = (slug: string, call = 0) => {
    const model = speakerModels.get(`INSTR:${slug}`) as ScriptedModel;
    const prompt = model.doStreamCalls[call]?.prompt ?? [];

    return {
        conversation: JSON.stringify(prompt.filter((message: any) => message.role !== "system")),
        system: JSON.stringify(prompt.filter((message: any) => message.role === "system")),
    };
};

describe("runGroupTurn — billing", () => {
    it("charges every reply after the first, so a five-reply debate costs five", async () => {
        await setGroup("debate", ["writer", "checker", "reviewer"], { debateRounds: 2, synthesizer: "reviewer" });

        await runTurn();

        // `/chat/start` charged the first; the other four are charged here.
        expect(await speakersSaid()).toHaveLength(5);
        expect(replyCharges.calls).toBe(4);
    });

    it("ends the turn when the daily quota runs out between replies", async () => {
        await setGroup("parallel", ["writer", "checker", "reviewer"]);
        replyCharges.allow = 1;

        await runTurn();

        expect(await speakersSaid()).toStrictEqual(["WRITER", "CHECKER"]);
        expect(await streamStatus()).toBe("done");
    });
});

describe("runGroupTurn — parallel", () => {
    it("lets every participant answer without seeing the others, then the synthesizer merge them all", async () => {
        await setGroup("parallel", ["writer", "checker", "reviewer"], { synthesizer: "reviewer" });
        speakerModels.set("INSTR:reviewer", scriptedModel([textStep("reviewer says hi."), textStep("merged answer.")]));

        await runTurn();

        expect(routerScript.calls).toBe(0);
        expect(await speakersSaid()).toStrictEqual(["WRITER", "CHECKER", "REVIEWER", "REVIEWER"]);

        // Independent: the checker never saw the writer's answer to this message…
        expect(promptOf("checker").conversation).not.toContain("writer says hi.");
        expect(promptOf("checker").system).toContain("You will not see their answers");

        // …while the synthesis sees every answer, labelled.
        const synthesis = promptOf("reviewer", 1);

        expect(synthesis.conversation).toContain("writer says hi.");
        expect(synthesis.conversation).toContain("checker says hi.");
        expect(synthesis.system).toContain("Merge their answers");
        expect(await streamStatus()).toBe("done");
    });

    it("has no merge step without a synthesizer", async () => {
        await setGroup("parallel", ["writer", "checker"]);

        await runTurn();

        expect(await speakersSaid()).toStrictEqual(["WRITER", "CHECKER"]);
    });
});

describe("runGroupTurn — debate", () => {
    it("alternates for and against for the configured rounds, then the synthesizer weighs both sides", async () => {
        await setGroup("debate", ["writer", "checker", "reviewer"], { debateRounds: 2, synthesizer: "reviewer" });
        speakerModels.set("INSTR:writer", scriptedModel([textStep("pro round one."), textStep("pro round two.")]));
        speakerModels.set("INSTR:checker", scriptedModel([textStep("contra round one."), textStep("contra round two.")]));

        await runTurn("Should we rewrite it in Rust?");

        expect(await speakersSaid()).toStrictEqual(["WRITER", "CHECKER", "WRITER", "CHECKER", "REVIEWER"]);
        expect(promptOf("writer").system).toContain("You argue FOR");
        expect(promptOf("writer", 1).system).toContain("round 2 of 2");
        expect(promptOf("checker").system).toContain("You argue AGAINST");
        // Debaters answer each other: round two sees the other side's round one.
        expect(promptOf("writer", 1).conversation).toContain("contra round one.");

        const synthesis = promptOf("reviewer");

        expect(synthesis.system).toContain("debated");
        expect(synthesis.conversation).toContain("pro round two.");
        expect(synthesis.conversation).toContain("contra round two.");

        // Every reply continues the previous one on the same branch.
        const replies = await assistantRows();

        for (let index = 1; index < replies.length; index += 1) {
            expect(replies[index].parentMessageId).toBe(replies[index - 1]._id);
        }

        expect(await streamStatus()).toBe("done");
    });

    it("records the paused step and the steps behind it, and resumes the debate where it stopped", async () => {
        await setGroup("debate", ["writer", "checker", "reviewer"], { debateRounds: 1, synthesizer: "reviewer" });
        speakerTools.set("all", {
            dangerous: tool({ description: "needs approval", execute: async () => "done", inputSchema: z.object({}), needsApproval: true }),
        });
        speakerModels.set("INSTR:checker", scriptedModel([toolCallStep("dangerous", "call-1"), textStep("contra after the tool.")]));

        await runTurn();

        const row = await harness.run(async (ctx: any) => {
            const [approval] = await ctx.db.query("toolApprovalRuns").collect();

            return approval;
        });

        // The speaker that waits is reported by its continuation, not here.
        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => call[2].outcome)).toEqual(["completed"]);
        expect(row.config).toMatchObject({ measured: { feature: "group" }, startedBy: OWNER });
        expect(row.config.group).toMatchObject({
            queue: [skillIds.reviewer],
            skillId: skillIds.checker,
            spokenSkillIds: [skillIds.writer, skillIds.checker],
            step: { role: "contra", round: 1, rounds: 1, skillId: skillIds.checker },
            steps: [{ role: "synthesizer", rounds: 1, skillId: skillIds.reviewer }],
        });
        expect((speakerModels.get("INSTR:reviewer") as ScriptedModel).doStreamCalls).toHaveLength(0);

        const resumeStreamId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    messageId: row.approvalId,
                    status: "pending",
                    streamingConfig: { contentType: "text", model: row.config.model },
                    threadId,
                    userId: OWNER,
                }),
        );

        await harness.action(
            async (ctx: any) =>
                await continueGroupAfterToolApproval(ctx, {
                    approvalId: row.approvalId,
                    approved: true,
                    config: { ...row.config, startedBy: "collaborator-1" },
                    streamId: resumeStreamId,
                    threadId,
                    userId: OWNER,
                }),
        );

        // The turn goes on as the owner, but its runs are still those of the person who started it.
        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => [call[1], call[2].feature, call[2].outcome])).toEqual([
            [OWNER, "group", "completed"],
            ["collaborator-1", "group", "completed"],
            ["collaborator-1", "group", "completed"],
        ]);

        const said = await speakersSaid();

        expect(said.at(-1)).toBe("REVIEWER");
        expect(said.filter((name) => name === "REVIEWER")).toHaveLength(1);
        expect(promptOf("reviewer").system).toContain("debated");
        expect(await statusOf(resumeStreamId)).toBe("done");
    });
});
