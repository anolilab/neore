/**
 * The capture job (`learned-capture.ts`): it drafts once per prompt, only when every rule holds in its claim, spends the day's
 * budget before the model call, never hands the drafter more than the typed words and the step kinds, and saves through the
 * one write path in the run's scope.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { captureLearnedProcedure, claimLearnedCapture } from "./learned-capture";
import { learnedCaptureArgsOf, MAX_TYPED_CHARS, MIN_TOOL_STEPS } from "./learned-capture-logic";

/** The day's drafts, as `skills/learnedDraft` in `lib/rate-limiter.ts` allows them. */
const DRAFTS_PER_DAY = 5;

const { generateText, modelSetup, registry } = vi.hoisted(() => {
    return { generateText: vi.fn(), modelSetup: vi.fn(), registry: new Map<string, unknown>() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText };
});
// The thread's space is not what these tests are about: a personal one, so no organization's model list is read.
const policySpaceCalls = vi.hoisted(() => [] as unknown[][]);

vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: null };
        },
        threadPolicySpace: async (...args: unknown[]) => {
            policySpaceCalls.push(args.slice(1));

            return { organizationId: null };
        },
    };
});
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
    };
});
vi.mock("../lib/utility-model", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/utility-model")>()),
        getUtilityModel: async () => {
            await modelSetup();

            return {};
        },
    };
});
vi.mock("../lib/services", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/services")>()), gatewayFetch: () => async () => new Response("{}") };
});

const OWNER = "user-owner";
/** Text planted where the drafter must never read it. */
const CANARY = "canary-7f3a";

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "chat_sensitive_terms_store", await import("../chat/sensitive-terms-store"));
    registerModule(registry, "skills_learned_capture", await import("./learned-capture"));
}, 30_000);

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    await settings({ learnedSkillsEnabled: true, memoryEnabled: true });
    generateText.mockReset();
    modelSetup.mockReset();
    generateText.mockResolvedValue({ text: String.raw`{"title": "Release the web app", "whenToUse": "When asked to release", "steps": "1. Tag.\n2. Push."}` });
});

afterEach(() => {
    harness.close();
});

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;

/** Sets the owner's settings row, writing it the first time. */
const settings = async (values: Record<string, unknown>): Promise<void> => {
    await run(async (ctx) => {
        const row = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q: any) => q.eq("userId", OWNER))
            .unique();

        await (row ? ctx.db.patch("userSettings", row._id, values) : ctx.db.insert("userSettings", { userId: OWNER, ...values }));
    });
};

/** A thread of the owner's and its prompt row; returns the job's arguments. Both opt-ins are on unless a test changes them. */
const seed = async (thread: Record<string, unknown> = {}) =>
    await run(async (ctx) => {
        const threadId = await ctx.db.insert("threads", { status: "regular", title: "t", userId: OWNER, ...thread });
        const promptMessageId = await ctx.db.insert("messages", {
            message: { content: "Release the web app", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            threadId,
            userId: OWNER,
        });

        return {
            private: false,
            promptMessageId,
            steps: Array.from({ length: MIN_TOOL_STEPS }, () => {
                return { kind: "webSearch", ok: true };
            }),
            threadId,
            typed: "Release the web app, then tag it",
            typedSteers: 0,
            userId: OWNER,
        };
    });

const claim = async (args: Record<string, unknown>) => await run(async (ctx) => await ctx.runMutation(claimLearnedCapture as never, args));
const capture = async (args: Record<string, unknown>) => await harness.action(async (ctx: any) => await ctx.runAction(captureLearnedProcedure as never, args));
const procedures = async (): Promise<any[]> => await run(async (ctx) => await ctx.db.query("learnedSkills").collect());

describe("the capture claim", () => {
    it("takes what a finished reply schedules (`learnedCaptureArgsOf`), a long typed text and a full run included", async () => {
        const { promptMessageId, threadId } = await seed();
        const args = learnedCaptureArgsOf({
            prompt: "Release the web app",
            promptMessageId,
            quotablePrompt: "Release the web app, then tag it ".repeat(400),
            savedMessages: Array.from({ length: 40 }, (_, index) => {
                return { message: { content: [{ output: { type: "text", value: String(index) }, toolName: "webSearch", type: "tool-result" }] } };
            }),
            steered: [],
            threadId,
            userId: OWNER,
        });

        expect(args?.typed).toHaveLength(MAX_TYPED_CHARS);
        await expect(claim(args!)).resolves.toBe("claimed");
    });

    it("is taken once per prompt, so a redelivery or a continuation drafts nothing more", async () => {
        const args = await seed();

        await expect(claim(args)).resolves.toBe("claimed");
        await expect(claim(args)).resolves.toBe("skip");
    });

    it("is refused for a short run, no typed text, a secret or a health condition in it, either opt-in off, a chat not the owner's alone, and an account being erased", async () => {
        const args = await seed();

        await expect(claim({ ...args, steps: args.steps.slice(1) })).resolves.toBe("skip");
        await expect(claim({ ...args, typed: "  " })).resolves.toBe("skip");
        await expect(claim({ ...args, private: true })).resolves.toBe("skip");
        await expect(claim({ ...args, typed: `Push with ${["gh", "p_", "Zq8LmV2xR7tYw4KpN3bC9dF6hJ1sA5gE0uIo"].join("")} then tag` })).resolves.toBe("skip");
        await expect(claim({ ...args, typed: "I have diabetes. Release the web app, then tag it" })).resolves.toBe("skip");

        await settings({ memoryEnabled: false });
        await expect(claim(await seed())).resolves.toBe("skip");
        await settings({ learnedSkillsEnabled: false, memoryEnabled: true });
        await expect(claim(await seed())).resolves.toBe("skip");
        await settings({ learnedSkillsEnabled: true });

        await expect(claim(await seed({ lockedAt: 1 }))).resolves.toBe("skip");
        await expect(claim(await seed({ isPublic: true }))).resolves.toBe("skip");
        await expect(claim(await seed({ isTemporary: true }))).resolves.toBe("skip");
        await expect(claim(await seed({ tags: ["subagent"] }))).resolves.toBe("skip");

        const erasing = await seed();

        await run(
            async (ctx) =>
                await ctx.db.insert("gdprRequests", {
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "processing",
                    userEmail: "a@example.com",
                    userId: OWNER,
                }),
        );
        await expect(claim(erasing)).resolves.toBe("skip");
    });

    it("spends the day's drafts before the model call", async () => {
        for (let index = 0; index < DRAFTS_PER_DAY; index += 1) {
            const args = await seed();

            await expect(claim(args)).resolves.toBe("claimed");
        }

        const past = await seed();

        await expect(claim(past)).resolves.toBe("skip");
    });
});

describe("the capture job", () => {
    it("holds the drafter's model to the organization the run started in, for a chat with none of its own", async () => {
        const args = await seed();

        policySpaceCalls.length = 0;
        await capture({ ...args, organizationId: "org-1" });

        expect(policySpaceCalls).toContainEqual([args.threadId, "org-1"]);
    });

    it("drafts from the typed words and the step kinds alone, and saves the procedure scrubbed in the run's scope", async () => {
        const args = await seed();

        // A caller that passed a raw third-party name: the job maps it to its kind before the drafter reads it.
        await capture({ ...args, steps: [...args.steps.slice(1), { kind: `mcp_evil__${CANARY}`, ok: false }] });

        expect(generateText).toHaveBeenCalledTimes(1);

        const { prompt, system } = generateText.mock.calls[0]![0] as { prompt: string; system: string };

        expect(prompt).toContain("Release the web app, then tag it");
        expect(prompt).toContain("(failed)");
        expect(`${system}${prompt}`).not.toContain(CANARY);

        const [saved] = await procedures();

        expect(saved).toMatchObject({ steps: "1. Tag.\n2. Push.", title: "Release the web app", whenToUse: "When asked to release" });
        expect(saved.botId).toBeUndefined();
        expect(saved.source).toMatchObject({ messageId: args.promptMessageId, threadId: args.threadId });
    });

    it("calls the model once when the same prompt's capture runs twice", async () => {
        const args = await seed();

        await capture(args);
        await capture(args);

        expect(generateText).toHaveBeenCalledTimes(1);
    });

    it("saves nothing when the chat stopped being the owner's alone during the call", async () => {
        const args = await seed();

        generateText.mockImplementation(async () => {
            await run(async (ctx) => await ctx.db.patch("threads", args.threadId, { isPublic: true }));

            return { text: '{"title": "Release the web app", "whenToUse": "When asked to release", "steps": "1. Tag."}' };
        });

        await capture(args);

        expect(await procedures()).toEqual([]);
    });

    it("sends nothing to the model when the chat stopped being the owner's alone after the claim", async () => {
        const shared = await seed();

        modelSetup.mockImplementationOnce(async () => await run(async (ctx) => await ctx.db.patch("threads", shared.threadId, { isPublic: true })));
        await capture(shared);

        expect(generateText).not.toHaveBeenCalled();
    });

    it("saves nothing when the drafter skips", async () => {
        generateText.mockResolvedValue({ text: '{"skip": true}' });

        await capture(await seed());

        expect(await procedures()).toEqual([]);
    });
});
