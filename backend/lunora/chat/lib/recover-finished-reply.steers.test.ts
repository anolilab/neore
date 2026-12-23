/**
 * A reply recovered after its worker died: the after-run work sees the steers the run took, with their text and row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { callOnShard } from "../../lib/cross-shard";
import { afterRun } from "./agent-run";
import { recoverFinishedReply } from "./recover-finished-reply";

vi.mock("./agent-run", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./agent-run")>()), afterRun: vi.fn(async () => undefined) };
});
vi.mock("../../lib/cross-shard", () => {
    return { callOnShard: vi.fn(async () => null) };
});

const PROMPT_ROW = { _creationTime: 1, _id: "prompt-row", message: { content: "plan the trip", role: "user" }, userId: "user-1" };
const REPLY_ROW = { _creationTime: 2, _id: "reply-row", message: { content: "Here is a plan", role: "assistant" } };
const STEER_ROW = { _creationTime: 3, _id: "steer-row", message: { content: "use the train\n\nand keep it short", role: "user" } };

const contextWith = (steerRows: ReadonlyArray<unknown>, thread: Record<string, unknown> | null = null) => {
    const runQuery = vi.fn(async (_ref: unknown, args: { messageIds?: string[]; threadId?: string }) => {
        if (args.threadId !== undefined) {
            return thread;
        }

        const ids = args.messageIds ?? [];

        if (ids.includes("steer-row")) {
            return steerRows;
        }

        if (ids.includes("prompt-row")) {
            return [PROMPT_ROW];
        }

        return [REPLY_ROW];
    });

    return { runMutation: vi.fn(async () => undefined), runQuery, scheduler: { runAfter: vi.fn(async () => "job") } };
};

const reply = {
    goal: false,
    messageId: "prompt-row",
    replyRowIds: ["reply-row"],
    threadId: "thread-1",
    userId: "user-1",
    userPrompt: "plan the trip",
};

describe("recoverFinishedReply steers", () => {
    beforeEach(() => {
        vi.mocked(afterRun).mockClear();
    });

    it.each([
        [true, false],
        [false, true],
    ])("mines a recovered reply for memory only when it held no teammate's message (held: %s)", async (teammateLatched, extractMemory) => {
        expect.assertions(1);

        // Memory on and an unlocked chat, so nothing but the latch decides.
        vi.mocked(callOnShard).mockResolvedValueOnce({ memoryEnabled: true });

        await recoverFinishedReply(contextWith([STEER_ROW], {}) as never, { ...reply, steerRowIds: ["steer-row"], teammateLatched });

        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).toMatchObject({ extractMemory });
    });

    it("hands the after-run work the steers the run took, with their text and row", async () => {
        expect.assertions(1);

        await recoverFinishedReply(contextWith([STEER_ROW]) as never, { ...reply, steerRowIds: ["steer-row"] });

        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).toMatchObject({
            prompt: "plan the trip",
            steered: [{ messageId: "steer-row", sentAt: 3, text: "use the train\n\nand keep it short" }],
        });
    });

    it("dates each steer of one row by when it was sent, not by the row", async () => {
        expect.assertions(1);

        // Two steers saved in one message ("use the train" + "and keep it short", 14 + 19 characters, a blank line apart).
        const row = { ...STEER_ROW, _creationTime: 900 };

        await recoverFinishedReply(contextWith([row]) as never, {
            ...reply,
            steerRowIds: ["steer-row"],
            steers: [
                { messageId: "steer-row", sentAt: 100, textLength: 13 },
                { messageId: "steer-row", sentAt: 500, textLength: 17 },
            ],
        });

        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).toMatchObject({
            steered: [
                { messageId: "steer-row", sentAt: 100, text: "use the train" },
                { messageId: "steer-row", sentAt: 500, text: "and keep it short" },
            ],
        });
    });

    it("reads a steer saved as a marked text part, as a steer the owner did not type is saved", async () => {
        expect.assertions(1);

        const marked = {
            ...STEER_ROW,
            message: {
                content: [{ providerOptions: { neore: { notTyped: { draft: "promptLink" } } }, text: "use the train", type: "text" }],
                role: "user",
            },
        };

        await recoverFinishedReply(contextWith([marked]) as never, { ...reply, steerRowIds: ["steer-row"] });

        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).toMatchObject({ steered: [{ messageId: "steer-row", sentAt: 3, text: "use the train" }] });
    });

    it("flags the steer the owner did not type, and only it, when it shares a row with a typed one", async () => {
        expect.assertions(1);

        const row = { ...STEER_ROW, _creationTime: 900 };

        await recoverFinishedReply(contextWith([row]) as never, {
            ...reply,
            steerRowIds: ["steer-row"],
            steers: [
                { messageId: "steer-row", notTyped: true, sentAt: 100, textLength: 13 },
                { messageId: "steer-row", sentAt: 500, textLength: 17 },
            ],
        });

        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).toMatchObject({
            steered: [
                { messageId: "steer-row", notTyped: true, sentAt: 100, text: "use the train" },
                { messageId: "steer-row", sentAt: 500, text: "and keep it short" },
            ],
        });
    });

    it("flags a whole row it cannot split when any steer in it is marked, or the row itself is", async () => {
        expect.assertions(2);

        await recoverFinishedReply(contextWith([STEER_ROW]) as never, {
            ...reply,
            steerRowIds: ["steer-row"],
            steers: [
                { messageId: "steer-row", sentAt: 100 },
                { messageId: "steer-row", notTyped: true, sentAt: 500 },
            ],
        });
        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).toMatchObject({ steered: [{ messageId: "steer-row", notTyped: true }] });

        // A row saved marked, with no per-steer flags kept for it: all of it is read as not typed.
        const marked = {
            ...STEER_ROW,
            message: { content: [{ providerOptions: { neore: { notTyped: { draft: "promptLink" } } }, text: "use the train", type: "text" }], role: "user" },
        };

        await recoverFinishedReply(contextWith([marked]) as never, { ...reply, steerRowIds: ["steer-row"] });
        expect(vi.mocked(afterRun).mock.calls[1]?.[1]).toMatchObject({ steered: [{ messageId: "steer-row", notTyped: true }] });
    });

    it("gives the after-run work no steers when the run took none", async () => {
        expect.assertions(1);

        await recoverFinishedReply(contextWith([]) as never, reply);

        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).not.toHaveProperty("steered");
    });

    it("reads the steer rows with the same query the reply rows use", async () => {
        expect.assertions(1);

        const ctx = contextWith([STEER_ROW]);

        await recoverFinishedReply(ctx as never, { ...reply, steerRowIds: ["steer-row"] });

        expect(ctx.runQuery).toHaveBeenCalledWith(internal.agent.messages.getMessagesByIdsUnfiltered, { messageIds: ["steer-row"] });
    });
});
