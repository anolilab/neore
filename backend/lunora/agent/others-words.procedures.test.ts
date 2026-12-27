/**
 * The procedures that hand a session's standing to the others-words mark (`agent/others-words.ts`): a reply edit and a local model's turn
 * write an assistant row whose text the session supplied, and a new chat is stamped only for the owner's own session. The handlers are
 * tested with the standing passed in; these prove each procedure reads it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => {
    return { notOwn: false };
});

vi.mock("../auth/lib/caller-session", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../auth/lib/caller-session")>();

    return {
        ...actual,
        callerSessionMarks: async () => (session.notOwn ? { impersonated: true as const } : {}),
        callerSessionNotOwn: async () => session.notOwn,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const signedInAs = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null;

    return { ...(await importOriginal<object>()), getSessionUser: signedInAs, getSessionUserForQuery: signedInAs, getSessionUserForQueryLite: signedInAs };
});

// `aiUserPreferences` is audited, and its trigger writes the `.global()` `documentHistory` table the harness cannot store.
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const { default: schema } = await import("../schema");
const { editAssistantReply, saveEditedSibling, setActiveLeafHandler } = await import("./branches");
const { saveLocalTurn } = await import("../chat/local-models");

const OWNER = "owner-user";
const MODEL = "custom:ollama/llama3.2:3b";

let harness: ReturnType<typeof lunoraTest>;

const markOf = async (threadId: string): Promise<number | undefined> => {
    const row = (await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId))) as { othersWordsAt?: number };

    return row.othersWordsAt;
};

const asOwner = () => harness.withIdentity({ userId: OWNER } as never);

beforeEach(async () => {
    session.notOwn = false;
    harness = lunoraTest(schema as never);
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("aiUserPreferences", {
                customAIProviders: {
                    ollama: {
                        enabled: true,
                        encryptedKey: "",
                        endpoint: ["http", "//localhost:11434/v1"].join(":"),
                        models: [{ id: "llama3.2:3b" }],
                        name: "Ollama",
                        type: "local-browser",
                    },
                },
                userId: OWNER,
            }),
    );
});

afterEach(() => {
    harness.close();
});

describe("a session that is not the owner's own", () => {
    it.each([
        [false, undefined],
        [true, expect.any(Number)],
    ])("marks the chat through a local model's turn and a reply edit only when it is not (%s)", async (notOwn, expected) => {
        const turn = (await asOwner().mutation(saveLocalTurn as never, { model: MODEL, outcome: "complete", prompt: "hi", reply: "hello" } as never)) as {
            assistantMessageId: string;
            threadId: string;
        };

        expect(await markOf(turn.threadId)).toBeUndefined();

        session.notOwn = notOwn;
        await asOwner().mutation(editAssistantReply as never, { messageId: turn.assistantMessageId, text: "Edited.", threadId: turn.threadId } as never);
        expect(await markOf(turn.threadId)).toEqual(expected);

        const second = (await asOwner().mutation(saveLocalTurn as never, { model: MODEL, outcome: "complete", prompt: "hi", reply: "hello" } as never)) as {
            threadId: string;
        };

        expect(await markOf(second.threadId)).toEqual(expected);

        const stamp = ((await harness.run(async (ctx: any) => await ctx.db.get("threads", second.threadId))) as { wordsMarkVersion?: number }).wordsMarkVersion;

        // A chat a session that is not the owner's own started is never stamped.
        expect(stamp === undefined).toBe(notOwn);
    });
});

describe("a regenerate", () => {
    it("marks the chat only when a session that is not the owner's own asked for it", async () => {
        const turn = (await asOwner().mutation(saveLocalTurn as never, { model: MODEL, outcome: "complete", prompt: "hi", reply: "hello" } as never)) as {
            threadId: string;
            userMessageId: string;
        };
        const regenerate = async (notOwn?: boolean) =>
            await harness.run(
                async (ctx: any) =>
                    await setActiveLeafHandler(ctx, { messageId: turn.userMessageId as never, threadId: turn.threadId as never, ...(notOwn && { notOwn }) }),
            );

        await regenerate();
        expect(await markOf(turn.threadId)).toBeUndefined();

        await regenerate(true);
        expect(await markOf(turn.threadId)).toEqual(expect.any(Number));
    });
});

describe("an edit", () => {
    it("marks the chat when it carries no text part to hold the mark of who sent it", async () => {
        const turn = (await asOwner().mutation(saveLocalTurn as never, { model: MODEL, outcome: "complete", prompt: "hi", reply: "hello" } as never)) as {
            threadId: string;
            userMessageId: string;
        };
        const edit = async (notOwn?: boolean) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(saveEditedSibling, {
                        message: { content: [{ image: "storage:key", type: "image" }], role: "user" },
                        ...(notOwn && { notOwn }),
                        originalMessageId: turn.userMessageId,
                        userId: OWNER,
                    }),
            );

        await edit();
        expect(await markOf(turn.threadId)).toBeUndefined();

        await edit(true);
        expect(await markOf(turn.threadId)).toEqual(expect.any(Number));
    });
});
