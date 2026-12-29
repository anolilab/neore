/** Stopping a coding agent's chat holds what is queued in it, whether or not the chat is on screen. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { allowPromptQueueRestore, usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";

import { holdHostQueue, onQueueHeld, queueHoldsOf, stopHostChat } from "./stop-host-chat";

const queueOf = (threadId: string) => usePromptQueueStore.getState().queues[threadId];

const enqueue = (threadId: string, text: string, heldAt?: number) =>
    usePromptQueueStore.getState().enqueue(threadId, { attachments: [], ...(heldAt !== undefined && { heldAt }), text });

beforeEach(() => {
    allowPromptQueueRestore("user-1");
    usePromptQueueStore.setState({ queues: {} });
    globalThis.sessionStorage?.clear();
});

describe(holdHostQueue, () => {
    it("keeps a message that waits for the session or a move, and one that waits for a turn, for the person to send", () => {
        enqueue("held", "carry on", Date.now());
        enqueue("held", "then this");

        holdHostQueue("held");

        expect(queueOf("held")).toMatchObject({ items: [{ text: "carry on" }, { text: "then this" }], paused: true });
        expect(queueOf("held")?.items.every(({ heldAt }) => heldAt === undefined)).toBe(true);
    });

    it("holds the queue of a chat not opened since the page was loaded, which is in storage alone", () => {
        enqueue("stored", "carry on", Date.now());

        const stored = sessionStorage.getItem("neore:prompt-queue:stored") ?? "";

        sessionStorage.setItem("neore:prompt-queue:only-stored", stored);
        holdHostQueue("only-stored");

        expect(queueOf("only-stored")).toMatchObject({ items: [{ text: "carry on" }], paused: true });
        expect(queueOf("only-stored")?.items[0]?.heldAt).toBeUndefined();
        expect(sessionStorage.getItem("neore:prompt-queue:only-stored")).not.toContain("heldAt");
    });

    it("pauses nothing in a chat with nothing queued, so its next message goes out", () => {
        holdHostQueue("empty");

        expect(queueOf("empty")?.paused).not.toBe(true);
    });

    it("tells every composer of the chat, until it is gone, and counts for a send that is out", () => {
        const heard = vi.fn();
        const other = vi.fn();
        const leave = onQueueHeld("told", heard);
        const before = queueHoldsOf("told");

        onQueueHeld("another", other);
        holdHostQueue("told");
        leave();
        holdHostQueue("told");

        expect(heard).toHaveBeenCalledOnce();
        expect(other).not.toHaveBeenCalled();
        expect(queueHoldsOf("told")).toBe(before + 2);
    });
});

it("holds the queue before it stops the chat", async () => {
    enqueue("stopped", "carry on", Date.now());

    const cancel = vi.fn(async () => queueOf("stopped")?.paused);

    await expect(stopHostChat(cancel, { start: true, threadId: "stopped" as never })).resolves.toBe(true);
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ start: true, threadId: "stopped" });
});
