/**
 * A title from the owner's local model against the real schema: when a chat needs one, what is kept, and that the setting stops
 * the cloud's own title.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sha256Hex } from "../lib/crypto";
import { encryptKey } from "../lib/encryption";
import { COMPUTER_MARKS, userTextContent } from "../lib/not-typed-text";
import schema from "../schema";
import { getLocalTitleNeed, saveLocalTitle, titleFromPrompt } from "./local-titles";

const OWNER = "owner-user";
const MODEL = "custom:ollama/llama3.2:3b";
const { session, sessionFrom } = vi.hoisted(() => {
    const current = { userId: "" };

    return {
        session: current,
        sessionFrom: async () => {
            return { activeOrganization: null, id: current.userId, userId: current.userId };
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});
/** Whether the caller's sign-in is someone else's (an admin acting as the owner, a browser extension's grant). */
const notOwn = vi.hoisted(() => {
    return { value: false };
});

vi.mock("../auth/lib/caller-session", async (importOriginal) => {
    return { ...(await importOriginal<Record<string, unknown>>()), callerSessionNotOwn: async () => notOwn.value };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => await harness.run(work);
const as = (userId: string) => {
    session.userId = userId;

    return harness.withIdentity({ userId } as never);
};
const need = async (threadId: string, args: Record<string, unknown> = {}, userId = OWNER) =>
    (await as(userId).query(getLocalTitleNeed as never, { threadId, ...args } as never)) as Record<string, string> | null;
const save = async (threadId: string, args: Record<string, unknown>, userId = OWNER) =>
    (await as(userId).mutation(saveLocalTitle as never, { threadId, ...args } as never)) as { saved: boolean };

const seedChat = async (thread: Record<string, unknown> = {}, prompt = "How do I bake a loaf of bread at home?") =>
    await run(async (ctx) => {
        const threadId = await ctx.db.insert("threads", { status: "active", title: "New Chat", userId: OWNER, ...thread });

        await ctx.db.insert("messages", {
            message: { content: prompt, role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            text: prompt,
            threadId,
            tool: false,
            userId: OWNER,
        });

        return threadId as string;
    });
const titleOf = async (threadId: string) => {
    const thread = await run(async (ctx) => await ctx.db.get("threads", threadId));

    return thread.title as string;
};
const choose = async (backgroundModel?: string) =>
    await run(async (ctx) => await ctx.db.insert("userSettings", { userId: OWNER, ...(backgroundModel !== undefined && { backgroundModel }) }));

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("getLocalTitleNeed", () => {
    it("asks for a title only from someone who chose a local model, for a chat nobody named", async () => {
        const threadId = await seedChat();

        await expect(need(threadId)).resolves.toBeNull();
        await choose(MODEL);
        await expect(need(threadId)).resolves.toMatchObject({ model: MODEL, prompt: "How do I bake a loaf of bread at home?" });
        await expect(need(await seedChat({ title: "Bread" }))).resolves.toBeNull();
        await expect(need(await seedChat({ title: "Bread" }), { regenerate: true })).resolves.toMatchObject({ model: MODEL });
    });

    it("counts a title made from the prompt, and a paired computer's agent and folder, as nobody's", async () => {
        await choose(MODEL);

        const derived = await seedChat({ title: "How do I bake a loaf of bread at home?" });
        const host = await seedChat({ runner: "host", title: "Codex · neore" });

        await expect(need(derived)).resolves.not.toBeNull();
        await expect(need(host)).resolves.toBeNull();
        await run(
            async (ctx) =>
                await ctx.db.insert("acpSessions", {
                    agentKey: "codex",
                    agentLabel: "Codex",
                    createdAt: 1,
                    deviceId: "device-1",
                    folderId: "folder-1",
                    folderLabel: "neore",
                    hostSessionId: "session-1",
                    status: "idle",
                    threadId: host,
                    updatedAt: 1,
                    userId: OWNER,
                }),
        );
        await expect(need(host)).resolves.not.toBeNull();

        // An imported transcript's prompt, or an older app's: nobody said who typed it, and it still names the chat it is in.
        const recalled = await seedChat();

        await run(async (ctx) => {
            for (const threadId of [host, recalled]) {
                const prompt = await ctx.db.messages.findFirst({ where: { threadId } });

                await ctx.db.patch("messages", prompt._id, { message: { content: userTextContent(prompt.text, COMPUTER_MARKS), role: "user" } });
            }
        });
        await expect(need(host)).resolves.toMatchObject({ prompt: "How do I bake a loaf of bread at home?" });
        // Recalled into a cloud chat it names nothing.
        await expect(need(recalled)).resolves.toBeNull();
    });

    it("gives no one else the prompt, and none of a locked chat", async () => {
        await choose(MODEL);
        await run(async (ctx) => await ctx.db.insert("userSettings", { backgroundModel: MODEL, userId: "stranger" }));

        await expect(need(await seedChat(), {}, "stranger")).rejects.toThrow("not found");
        await expect(need(await seedChat({ lockedAt: 1 }))).rejects.toMatchObject({ code: "FORBIDDEN", message: "This chat is locked." });
    });
});

describe("saveLocalTitle", () => {
    it("marks the chat as holding another's words when a sign-in that is not the owner's own sends the title, and not for the owner's", async () => {
        await choose(MODEL);

        const markOf = async (id: string) => ((await run(async (ctx) => await ctx.db.get("threads", id))) as { othersWordsAt?: number }).othersWordsAt;
        const own = await seedChat();
        const ownNeed = await need(own);

        await save(own, { expectedTitleDigest: ownNeed?.expectedTitleDigest, title: "Baking" });
        expect(await markOf(own)).toBeUndefined();

        const sent = await seedChat();
        const sentNeed = await need(sent);

        notOwn.value = true;

        try {
            await save(sent, { expectedTitleDigest: sentNeed?.expectedTitleDigest, title: "Their words" });
        } finally {
            notOwn.value = false;
        }

        expect(await markOf(sent)).toEqual(expect.any(Number));
    });

    it("marks the chat when the owner's title instructions came from a sign-in not their own, though the owner's own sign-in sends the title", async () => {
        const markOf = async (id: string) => ((await run(async (ctx) => await ctx.db.get("threads", id))) as { othersWordsAt?: number }).othersWordsAt;
        const settingsId = await run(
            async (ctx) => await ctx.db.insert("userSettings", { backgroundModel: MODEL, threadTitleInstructions: "Short titles.", userId: OWNER }),
        );
        const saveTitle = async () => {
            const threadId = await seedChat();
            const titleNeed = await need(threadId);

            await save(threadId, { expectedTitleDigest: titleNeed?.expectedTitleDigest, title: "Baking" });

            return await markOf(threadId);
        };

        // The owner's own instructions mark nothing.
        expect(await saveTitle()).toBeUndefined();

        await run(async (ctx) => await ctx.db.patch("userSettings", settingsId, { titleInstructionsByOthersAt: 1 }));
        expect(await saveTitle()).toEqual(expect.any(Number));

        // A stamp kept after the instructions were cleared: no instructions reach the local model, so the title marks nothing.
        await run(async (ctx) => await ctx.db.patch("userSettings", settingsId, { threadTitleInstructions: "" }));
        expect(await saveTitle()).toBeUndefined();
    });

    it("marks the chat when the owner's language, written from a sign-in not their own, was handed to the local model", async () => {
        const markOf = async (id: string) => ((await run(async (ctx) => await ctx.db.get("threads", id))) as { othersWordsAt?: number }).othersWordsAt;
        const settingsId = await run(async (ctx) => await ctx.db.insert("userSettings", { backgroundModel: MODEL, language: "German", userId: OWNER }));
        const saveTitle = async (thread: Record<string, unknown> = {}) => {
            const threadId = await seedChat(thread);
            const titleNeed = await need(threadId);

            await save(threadId, { expectedTitleDigest: titleNeed?.expectedTitleDigest, title: "Baking" });

            return { language: titleNeed?.language, mark: await markOf(threadId) };
        };

        // The owner's own language marks nothing.
        expect(await saveTitle()).toStrictEqual({ language: "German", mark: undefined });

        await run(async (ctx) => await ctx.db.patch("userSettings", settingsId, { personalizationByImpersonator: true }));
        expect(await saveTitle()).toStrictEqual({ language: "German", mark: expect.any(Number) });

        // The chat's own language is handed out instead of the owner's: nothing flagged reached the model.
        expect(await saveTitle({ language: "English" })).toStrictEqual({ language: "English", mark: undefined });
    });

    it("keeps the model's title on one line, and a name the owner gave meanwhile over it", async () => {
        await choose(MODEL);

        const threadId = await seedChat();
        const { expectedTitleDigest, promptId } = (await need(threadId)) ?? {};

        await expect(save(threadId, { expectedTitleDigest, promptId, title: " Baking\nBread\u{E0069} " })).resolves.toStrictEqual({ saved: true });
        expect(await titleOf(threadId)).toBe("Baking Bread");

        const named = await seedChat();
        const before = await need(named);

        await run(async (ctx) => await ctx.db.patch("threads", named, { title: "Mine" }));
        await expect(save(named, { expectedTitleDigest: before?.expectedTitleDigest, title: "Baking" })).resolves.toStrictEqual({ saved: false });
        expect(await titleOf(named)).toBe("Mine");
    });

    it("does not keep a title that spells a term its owner masks", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("aiUserPreferences", {
                    sensitiveTermsEncrypted: await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Falcon" }]), "sensitive-terms"),
                    userId: OWNER,
                }),
        );

        const threadId = await seedChat();
        const expectedTitleDigest = await sha256Hex("New Chat");

        await expect(save(threadId, { expectedTitleDigest, title: "Falcon plans" })).resolves.toStrictEqual({ saved: false });
        await expect(save(threadId, { expectedTitleDigest, title: "Plans" })).resolves.toStrictEqual({ saved: true });
    });

    it("refuses another person's chat", async () => {
        await expect(save(await seedChat(), { expectedTitleDigest: "x", title: "t" }, "stranger")).rejects.toThrow("not found");
    });
});

describe("titleFromPrompt", () => {
    const stand = async (threadId: string) => await harness.action(async (ctx: any) => await ctx.runMutation(titleFromPrompt, { threadId }));

    it("names an unnamed chat after its prompt until the local model has titled it, and touches no other", async () => {
        await choose(MODEL);

        const threadId = await seedChat({}, "Explain the difference between a sourdough starter and commercial yeast in detail");

        await stand(threadId);
        expect(await titleOf(threadId)).toBe("Explain the difference between a sourdough starter and comm…");
        await expect(need(threadId)).resolves.toMatchObject({ model: MODEL });

        const hidden = await seedChat({}, "Bake\u{200B} bread\u{E0069}");

        await stand(hidden);
        await expect(need(hidden)).resolves.toMatchObject({ model: MODEL });

        const named = await seedChat({ title: "Mine" });
        const locked = await seedChat({ lockedAt: 1 });

        await stand(named);
        await stand(locked);
        expect([await titleOf(named), await titleOf(locked)]).toStrictEqual(["Mine", "New Chat"]);
    });

    it("builds no title from another author's, a guest's, a not-typed or another person's masked row", async () => {
        await choose(MODEL);

        const refused: Record<string, unknown>[] = [
            { message: { content: "Their prompt about taxes", role: "user" }, userId: "someone-else" },
            { message: { content: [{ providerOptions: { neore: { guestText: "n1" } }, text: "Guest taxes", type: "text" }], role: "user" } },
            { message: { content: [{ providerOptions: { neore: { notTyped: { draft: "promptLink" } } }, text: "Link taxes", type: "text" }], role: "user" } },
            { maskOwner: "someone-else", message: { content: "Masked taxes", role: "user" } },
        ];

        for (const fields of refused) {
            const threadId = await run(async (ctx) => {
                const id = await ctx.db.insert("threads", { status: "active", title: "New Chat", userId: OWNER });

                await ctx.db.insert("messages", { order: 0, status: "success", stepOrder: 0, threadId: id, tool: false, userId: OWNER, ...fields });

                return id as string;
            });

            await stand(threadId);
            expect(await titleOf(threadId)).toBe("New Chat");
            await expect(need(threadId)).resolves.toBeNull();

            // A later row the owner typed is the one the chat is named after.
            await run(async (ctx) => {
                await ctx.db.insert("messages", {
                    message: { content: "Plan a garden layout", role: "user" },
                    order: 1,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    tool: false,
                    userId: OWNER,
                });
            });
            await stand(threadId);
            expect(await titleOf(threadId)).toBe("Plan a garden layout");
        }
    });
});
