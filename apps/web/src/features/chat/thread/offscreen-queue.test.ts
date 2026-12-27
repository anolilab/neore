import { describe, expect, it } from "vitest";

import type { OffscreenInput, ReplyWatch } from "./offscreen-queue";
import {
    advanceWatch,
    decideOffscreenSend,
    isLastingHold,
    isOffscreenCandidate,
    isSendableOffscreen,
    queuedBehindTextReply,
    queuedOverridesFor,
} from "./offscreen-queue";

interface TestHead {
    attachments: { fileId?: string; status?: string }[];
    heldAt?: number;
    id: string;
    media?: never;
    model?: string;
    references?: never[];
    searchMode?: "web";
    steer?: { id: string; streamId: string };
    text: string;
    tried?: boolean;
}

const VIEWER = "user-owner";

const head = (overrides: Partial<TestHead> = {}): TestHead => {
    return { attachments: [], id: "q1", text: "next question", ...overrides };
};

const ready = (overrides: Partial<OffscreenInput> = {}): OffscreenInput => {
    return {
        anonymous: false,
        composerMode: "text",
        composerMounted: false,
        editing: false,
        goalArmed: false,
        head: head(),
        isThisVisit: true,
        modeSaving: false,
        mustSignIn: false,
        offline: false,
        paused: false,
        pickedModel: undefined,
        sending: false,
        thread: { mode: "text", model: "openai/gpt-5", status: "idle", userId: VIEWER },
        unsentSettings: false,
        viewerId: VIEWER,
        ...overrides,
    };
};

const decisionFor = (overrides: Partial<OffscreenInput> = {}) => decideOffscreenSend(ready(overrides));

const watches = (items: TestHead[], { isThisVisit = true, paused = false }: { isThisVisit?: boolean; paused?: boolean } = {}): boolean =>
    isOffscreenCandidate({ items, paused }, () => isThisVisit);

const sendable = (overrides: Partial<TestHead>): boolean => isSendableOffscreen(head(overrides));

describe("which queues the sender watches", () => {
    it("watches a queue whose head was made in this visit", () => {
        expect(watches([head()])).toBe(true);
    });

    it("ignores a queue from an earlier visit, a paused one and an empty one", () => {
        expect(watches([head()], { isThisVisit: false })).toBe(false);
        expect(watches([head()], { paused: true })).toBe(false);
        expect(watches([])).toBe(false);
    });

    it("looks only at the head: a message of this visit behind one from an earlier visit waits with it", () => {
        const queue = { items: [head({ id: "old" }), head({ id: "new" })], paused: false };

        expect(isOffscreenCandidate(queue, (id) => id === "new")).toBe(false);
    });

    it("leaves what only a composer sends correctly where it is", () => {
        expect(sendable({})).toBe(true);
        expect(sendable({ attachments: [{ fileId: "f1", status: "complete" }] })).toBe(true);
        expect(sendable({ attachments: [{ status: "uploading" }] })).toBe(false);
        expect(sendable({ attachments: [{ status: "complete" }] })).toBe(false);
        expect(sendable({ steer: { id: "s", streamId: "x" } })).toBe(false);
        expect(sendable({ heldAt: 1 })).toBe(false);
        expect(sendable({ tried: true })).toBe(false);
        expect(sendable({ media: { mode: "image" } as never })).toBe(false);
        expect(sendable({ references: [{ id: "r" }] as never })).toBe(false);
    });
});

describe("what the sender does once a reply has ended", () => {
    it("sends the head of a chat that is idle, in text mode, off screen", () => {
        expect(decisionFor()).toStrictEqual({ kind: "send", overrides: {} });
    });

    it("never sends for a chat whose composer is mounted: that composer runs its queue", () => {
        expect(decisionFor({ composerMounted: true })).toStrictEqual({ kind: "wait", reason: "composer-mounted" });
    });

    it("holds a paused queue, a message from an earlier visit and one that needs a composer", () => {
        expect(decisionFor({ paused: true })).toMatchObject({ kind: "wait", reason: "paused" });
        expect(decisionFor({ isThisVisit: false })).toMatchObject({ kind: "wait", reason: "not-this-visit" });
        expect(decisionFor({ head: head({ steer: { id: "s", streamId: "x" } }) })).toMatchObject({ kind: "wait", reason: "not-sendable" });
    });

    it("holds offline, signed out, under an open editor, during a mode save and beside another send", () => {
        expect(decisionFor({ offline: true })).toMatchObject({ reason: "offline" });
        expect(decisionFor({ mustSignIn: true })).toMatchObject({ reason: "sign-in" });
        expect(decisionFor({ anonymous: true })).toMatchObject({ reason: "anonymous" });
        expect(decisionFor({ editing: true })).toMatchObject({ reason: "editing" });
        expect(decisionFor({ modeSaving: true })).toMatchObject({ reason: "mode-saving" });
        expect(decisionFor({ sending: true })).toMatchObject({ reason: "sending" });
    });

    it("holds while the composer on screen has a goal armed or this chat's own unsent settings: its next send carries them", () => {
        expect(decisionFor({ goalArmed: true })).toMatchObject({ reason: "goal-armed" });
        expect(decisionFor({ unsentSettings: true })).toMatchObject({ reason: "unsent-settings" });
    });

    it("tells a hold that lasts with the message from one that ends by itself", () => {
        expect(isLastingHold("runner")).toBe(true);
        expect(isLastingHold("custom-model")).toBe(true);
        expect(isLastingHold("picks")).toBe(true);
        expect(isLastingHold("mode")).toBe(true);
        expect(isLastingHold("offline")).toBe(false);
        expect(isLastingHold("sending")).toBe(false);
    });

    it("pauses the queue when the reply ended in an error, as the mounted runner does", () => {
        expect(decisionFor({ thread: { userId: VIEWER, model: "openai/gpt-5", status: "error" } })).toStrictEqual({ kind: "pause" });
    });

    it("holds a coding agent's chat, a custom endpoint and a composer in another mode", () => {
        expect(decisionFor({ thread: { userId: VIEWER, model: "openai/gpt-5", runner: "host" } })).toMatchObject({ reason: "runner" });
        expect(decisionFor({ thread: { userId: VIEWER, model: "custom:p1/model" } })).toMatchObject({ reason: "custom-model" });
        expect(decisionFor({ composerMode: "audio" })).toMatchObject({ reason: "mode" });
    });

    it("pauses the queue for a failed reply whose row has already gone back to active: the failure mark stays", () => {
        expect(decisionFor({ thread: { userId: VIEWER, lastRunFailedAt: 1_700_000_000_000, model: "openai/gpt-5", status: "active" } })).toStrictEqual({
            kind: "pause",
        });
    });

    it("holds a chat it has not read yet, and a chat it cannot read", () => {
        expect(decisionFor({ thread: undefined })).toMatchObject({ reason: "thread-unknown" });
        expect(decisionFor({ thread: null })).toMatchObject({ reason: "thread-gone" });
        expect(isLastingHold("thread-gone")).toBe(true);
        expect(isLastingHold("thread-unknown")).toBe(false);
    });

    it("holds a model picked in the composer that the chat's row does not name yet, and sends once the row names it", () => {
        expect(decisionFor({ pickedModel: "anthropic/claude-5" })).toMatchObject({ reason: "unsent-settings" });
        // The flag of a pick stays set after the send that saved it: the row then names the same model, and nothing is held.
        expect(decisionFor({ pickedModel: "openai/gpt-5" })).toStrictEqual({ kind: "send", overrides: {} });
    });

    it("compares a pick with the model an agent chat runs on, as the composer reads it", () => {
        const agent = { activeAgent: { model: "openai/gpt-5-mini" }, model: "openai/gpt-5", userId: VIEWER };

        expect(decisionFor({ pickedModel: "openai/gpt-5-mini", thread: agent })).toStrictEqual({ kind: "send", overrides: {} });
        expect(decisionFor({ pickedModel: "openai/gpt-5", thread: agent })).toMatchObject({ reason: "unsent-settings" });
    });

    it("holds a chat whose row names no model, as the composer would take another chat's from the model store", () => {
        expect(decisionFor({ thread: { userId: VIEWER } })).toMatchObject({ reason: "model-unknown" });
        expect(decisionFor({ thread: { activeAgent: { model: "" }, model: "openai/gpt-5", userId: VIEWER } })).toMatchObject({ reason: "model-unknown" });
        expect(isLastingHold("model-unknown")).toBe(true);
    });

    it("holds a chat that is not the signed-in person's own for good: a failed reply there would not be seen", () => {
        expect(decisionFor({ thread: { model: "openai/gpt-5", userId: "someone-else" } })).toMatchObject({ reason: "not-owner" });
        expect(decisionFor({ viewerId: undefined })).toMatchObject({ reason: "not-owner" });
        expect(isLastingHold("not-owner")).toBe(true);
    });

    it("compares a pick with the chat's model by what each resolves to: a retired id is its replacement", () => {
        const aliased = { model: "anthropic/claude-sonnet-4", userId: VIEWER };

        expect(decisionFor({ pickedModel: "anthropic/claude-sonnet-4.6", thread: aliased })).toStrictEqual({ kind: "send", overrides: {} });
        expect(decisionFor({ pickedModel: "anthropic/claude-opus-4.6", thread: aliased })).toMatchObject({ reason: "unsent-settings" });
    });

    it("holds a chat that is not a text chat", () => {
        expect(decisionFor({ thread: { userId: VIEWER, mode: "image", model: "openai/gpt-5" } })).toMatchObject({ reason: "mode" });
    });

    it("sends a message with its own model and search mode only while the chat takes them", () => {
        const picked = head({ model: "openai/gpt-5-mini", searchMode: "web" });

        expect(decisionFor({ head: picked })).toStrictEqual({ kind: "send", overrides: { model: "openai/gpt-5-mini", searchMode: "web" } });
        // Auto picks the model itself: the message's pick would be dropped by a composer, and a degraded send is never made.
        expect(decisionFor({ head: picked, thread: { userId: VIEWER, autoModel: true, model: "openai/gpt-5" } })).toMatchObject({ reason: "picks" });
    });
});

describe("which queued messages the sender may send", () => {
    it("never a message queued behind a media run: it has no stream, and its chat's row stays active while it generates", () => {
        expect(queuedBehindTextReply({ hasTextStream: true, isMediaRunStoppable: false, queue: [] })).toBe(true);
        expect(queuedBehindTextReply({ hasTextStream: true, isMediaRunStoppable: true, queue: [] })).toBe(false);
    });

    it("never one queued while only a send is starting: it may be a media run, which shows no stream yet", () => {
        expect(queuedBehindTextReply({ hasTextStream: false, isMediaRunStoppable: false, queue: [] })).toBe(false);
    });

    it("never one queued behind a media run that is still in the queue: the composer may start it while the person leaves", () => {
        const media = head({ id: "run-again", media: { mode: "image" } as never });

        expect(queuedBehindTextReply({ hasTextStream: true, isMediaRunStoppable: false, queue: [head({ id: "text-1" })] })).toBe(true);
        expect(queuedBehindTextReply({ hasTextStream: true, isMediaRunStoppable: false, queue: [media] })).toBe(false);
        expect(queuedBehindTextReply({ hasTextStream: true, isMediaRunStoppable: false, queue: [head({ id: "text-1" }), media] })).toBe(false);
    });

    it("never one queued behind any other message the sender cannot send", () => {
        expect(queuedBehindTextReply({ hasTextStream: true, isMediaRunStoppable: false, queue: [head({ steer: { id: "s", streamId: "x" } })] })).toBe(false);
        expect(queuedBehindTextReply({ hasTextStream: true, isMediaRunStoppable: false, queue: [head({ attachments: [{ status: "uploading" }] })] })).toBe(
            false,
        );
    });
});

describe("queuedOverridesFor", () => {
    it("carries nothing when the chat takes no picks", () => {
        expect(queuedOverridesFor({ model: "openai/gpt-5-mini", searchMode: "web", text: "hi" }, "openai/gpt-5", false)).toStrictEqual({});
    });
});

describe("when a reply has ended", () => {
    const watch = (overrides: Partial<ReplyWatch> = {}): ReplyWatch => {
        return { hasSent: false, seenRunning: false, watchedSince: 100, ...overrides };
    };

    it("waits for the first answer", () => {
        expect(advanceWatch(watch(), { at: 0, stream: undefined }).ended).toBe(false);
    });

    it("sees a reply that was running and has gone", () => {
        const running = advanceWatch(watch(), { at: 150, stream: { streamId: "s1" } });

        expect(running.ended).toBe(false);
        expect(running.watch.seenRunning).toBe(true);
        expect(advanceWatch(running.watch, { at: 200, stream: null }).ended).toBe(true);
    });

    it("tells a new reply from the one it already saw: a goal's chat runs round after round", () => {
        const first = advanceWatch(watch(), { at: 150, stream: { streamId: "round-1" } });
        const again = advanceWatch(first.watch, { at: 160, stream: { streamId: "round-1" } });
        const next = advanceWatch(again.watch, { at: 400, stream: { streamId: "round-2" } });

        expect(first.newReply).toBe(true);
        expect(again.newReply).toBe(false);
        expect(next.newReply).toBe(true);
    });

    it("counts a reply that ended while the person was leaving: the first answer after the watch began says none", () => {
        expect(advanceWatch(watch(), { at: 150, stream: null }).ended).toBe(true);
    });

    it("does not take an answer from before the watch began for the reply's end", () => {
        expect(advanceWatch(watch(), { at: 50, stream: null }).ended).toBe(false);
    });

    it("after its own send, waits to see the new reply before it counts an end", () => {
        const sent = watch({ hasSent: true });
        const running = advanceWatch(sent, { at: 310, stream: { streamId: "s2" } });

        expect(advanceWatch(sent, { at: 300, stream: null }).ended).toBe(false);
        expect(running.ended).toBe(false);
        expect(advanceWatch(running.watch, { at: 400, stream: null }).ended).toBe(true);
    });
});
