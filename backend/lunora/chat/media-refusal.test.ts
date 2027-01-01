/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * A media run refused after its prompt was saved leaves the prompt's failed reply (`chat/media-refusal.ts`): once per prompt, never over
 * a reply a run or an earlier refusal already gave it, never for a message that is not a prompt of that chat, and nothing is charged.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { failMediaPrompt } from "./media-refusal";

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const insert = async (table: string, row: Record<string, unknown>): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.insert(table, row));

const thread = async (extra: Record<string, unknown> = {}) => await insert("threads", { status: "active", title: "t", userId: "u1", ...extra });

const prompt = async (threadId: string, order = 0, role = "user") =>
    await insert("messages", {
        message: { content: "a cat", role },
        order,
        status: "success",
        stepOrder: 0,
        text: "a cat",
        threadId,
        tool: false,
        userId: "u1",
    });

const fail = async (promptMessageId: string, threadId: string, error = "You've reached your daily image generation limit."): Promise<boolean> =>
    await harness.run(
        async (ctx: any) => await ctx.runMutation(failMediaPrompt, { error, label: "Image", model: "fal-ai/flux/schnell", promptMessageId, threadId }),
    );

const rows = async (threadId: string): Promise<any[]> =>
    await harness.run(async (ctx: any) =>
        (await ctx.db.messages.findMany({ where: { threadId } })).page.toSorted((a: any, b: any) => a.stepOrder - b.stepOrder),
    );

describe("failMediaPrompt", () => {
    it("answers a prompt that has no reply with a failed one, in the words of a failed run, with the reason", async () => {
        const threadId = await thread();
        const promptId = await prompt(threadId);

        await expect(fail(promptId, threadId)).resolves.toBe(true);

        const [, reply] = await rows(threadId);

        expect(reply).toMatchObject({
            error: "You've reached your daily image generation limit.",
            model: "fal-ai/flux/schnell",
            status: "failed",
            text: "*Image generation failed: You've reached your daily image generation limit.*",
        });
        expect(reply.message.role).toBe("assistant");
    });

    it("adds no second row for a second refusal of the same prompt", async () => {
        const threadId = await thread();
        const promptId = await prompt(threadId);

        await fail(promptId, threadId);

        await expect(fail(promptId, threadId, "another reason")).resolves.toBe(false);
        expect(await rows(threadId)).toHaveLength(2);
    });

    it("adds none beside a reply a run gave the prompt (a refused regenerate keeps the reply it has)", async () => {
        const threadId = await thread();
        const promptId = await prompt(threadId);

        await insert("messages", {
            message: { content: [{ text: "here", type: "text" }], role: "assistant" },
            order: 0,
            status: "success",
            stepOrder: 1,
            text: "here",
            threadId,
            tool: false,
            userId: "u1",
        });

        await expect(fail(promptId, threadId)).resolves.toBe(false);
        expect(await rows(threadId)).toHaveLength(2);
    });

    it("answers only a user message of the thread it is told, never another chat's message or an assistant row", async () => {
        const threadId = await thread();
        const other = await thread();
        const foreign = await prompt(other);
        const assistant = await prompt(threadId, 3, "assistant");

        await expect(fail(foreign, threadId)).resolves.toBe(false);
        await expect(fail(assistant, threadId)).resolves.toBe(false);
        expect(await rows(other)).toHaveLength(1);
        expect(await rows(threadId)).toHaveLength(1);
    });

    it("writes nothing into a chat that is deleted or locked", async () => {
        const gone = await thread({ deleted: true });
        const locked = await thread({ lockedAt: 1 });
        const goneId = await prompt(gone);
        const lockedId = await prompt(locked);

        await expect(fail(goneId, gone)).resolves.toBe(false);
        await expect(fail(lockedId, locked)).resolves.toBe(false);
    });
});
