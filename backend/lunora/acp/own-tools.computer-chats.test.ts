/**
 * What an agent reads of the owner's chats that run on a computer (`acp/own-tools-reads.ts`): only the prompts marked as typed by the owner, never a
 * reply. The rules every chat shares are in `own-tools.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pair, type Row, run, seedSession, state, teardown } from "../../test/gateway-token-fixtures";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.authHelpersMock(await importOriginal());
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return await fixtures.internalMock(await importOriginal());
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.jobQueueMock(await importOriginal());
});
vi.mock("../lib/cross-shard", async () => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.crossShardMock();
});

const { WORDS_MARK_VERSION } = await import("../agent/others-words");
const { originTextPart } = await import("../chat/lib/attached-text");
const { ownToolsFixtures } = await import("../../test/own-tools-fixtures");
const { call, chat, listedIds, output, ready, reset, say } = await ownToolsFixtures();

beforeEach(reset);

afterEach(teardown);

describe("a chat that runs on a computer", () => {
    const typedHere = { typedHere: true };
    const hosted = { runner: "host", tags: ["chat", "host"] };

    /** A chat with an agent on a computer that opens with a prompt its owner typed. */
    const onComputer = async (fields: Row): Promise<string> => {
        const id = await chat({ ...hosted, ...fields });

        await say(id, 0, "user", "Fix the deploy", state.owner, typedHere);

        return id;
    };

    it("gives only the prompts marked as typed by its owner, and never a reply, however clean the chat", async () => {
        const { device } = await ready();
        const { withNotTypedMarks } = await import("../lib/not-typed-text");
        const mine = await onComputer({ wordsMarkVersion: WORDS_MARK_VERSION });

        await say(mine, 0, "assistant", "The key in .env is hunter2");
        await say(mine, 1, "user", "A hook's prompt from before the mark");
        await say(mine, 2, "user", "Marked, and not typed", state.owner, {
            ...typedHere,
            message: { content: [withNotTypedMarks({ text: "Marked, and not typed", type: "text" }, { draft: "computer" })], role: "user" },
        });
        await say(mine, 3, "user", "Another account's", state.other, typedHere);
        // An API key's, as it is saved, and one whose row says typed all the same.
        await say(mine, 5, "user", "Whoever holds a key", state.owner, {
            message: { content: [originTextPart("Whoever holds a key", { id: "k1", kind: "api_key", name: "CI" })], role: "user" },
        });
        await say(mine, 6, "user", "Whoever holds a key", state.owner, {
            message: { content: [originTextPart("Whoever holds a key", { id: "k1", kind: "api_key", name: "CI" })], role: "user" },
            ...typedHere,
        });
        await say(mine, 4, "user", "And the docs", state.owner, typedHere);

        const listed = output(await call(device, "list_chats")).chats as Row[];
        const read = output(await call(device, "read_chat", { chatId: mine }));

        expect(listed).toContainEqual(expect.objectContaining({ id: mine, title: "Fix the deploy" }));
        expect(read).toMatchObject({ replies: false, title: "Fix the deploy" });
        expect((read.messages as Row[]).map((message) => message.text)).toEqual(["Fix the deploy", "And the docs"]);
    });

    it("is read from another of the owner's computers as from its own", async () => {
        const { device } = await ready();
        const other = await pair(state.owner);
        const { threadId } = await seedSession(other, "s2", { organization: "none" });

        await run(async (ctx) => await ctx.db.patch("threads", threadId, hosted));
        await say(threadId, 0, "user", "Typed at the other computer", state.owner, typedHere);

        expect(output(await call(device, "read_chat", { chatId: threadId }))).toMatchObject({ messages: [{ text: "Typed at the other computer" }] });
    });

    it("is not read when it is locked, shared, another account's, of another space or a worker's", async () => {
        const { device } = await ready();
        const hidden = [
            await onComputer({ lockedAt: 1 }),
            await onComputer({ orgSharedWith: state.orgId }),
            await onComputer({ organizationId: state.orgId }),
            await onComputer({ tags: ["chat", "host", "worker"] }),
            await onComputer({ userId: state.other }),
        ];
        const ids = await listedIds(device);

        for (const chatId of hidden) {
            expect(ids).not.toContain(chatId);
            await expect(call(device, "read_chat", { chatId })).resolves.toMatchObject({
                json: { result: { structuredContent: { status: "not_found" } } },
            });
        }
    });

    it("is not read outside the projects of the computer that asks, whichever computer it runs on", async () => {
        const { device, threadId } = await ready();
        const [inside, outside] = await run(async (ctx) => [
            await ctx.db.insert("projects", { createdAt: 0, title: "In", updatedAt: 0, userId: state.owner }),
            await ctx.db.insert("projects", { createdAt: 0, title: "Out", updatedAt: 0, userId: state.owner }),
        ]);
        const kept = await onComputer({ projectId: inside });
        const left = await onComputer({ projectId: outside });

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { projectId: inside });
            await ctx.db.patch("devices", device.deviceId, { projectIds: [inside] });
        });

        const ids = await listedIds(device);

        expect(ids).toContain(kept);
        expect(ids).not.toContain(left);
    });
});
