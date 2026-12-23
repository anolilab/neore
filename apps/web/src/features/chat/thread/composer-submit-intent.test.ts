import { describe, expect, it } from "vitest";

import { sendRoute } from "@/features/chat/core/utils/send-guard";

import type { ComposerSubmitState } from "./composer-submit-intent";
import { composerSubmitIntent } from "./composer-submit-intent";

const THREAD: ComposerSubmitState = {
    hasAttachments: false,
    isComparisonValid: false,
    isStreaming: false,
    isThreadComposer: true,
    text: "hello",
    threadId: "thread-1",
};

describe(composerSubmitIntent, () => {
    it("sends a message when no reply streams", () => {
        expect(composerSubmitIntent(THREAD)).toBe("send");
    });

    it("queues a follow-up in a thread while a reply streams", () => {
        expect(composerSubmitIntent({ ...THREAD, isStreaming: true })).toBe("queue");
    });

    it.each([
        ["a comparison", { isComparisonValid: true }],
        ["a composer that is not the thread's", { isThreadComposer: false }],
        ["a new chat", { isThreadComposer: false, threadId: undefined }],
    ])("waits while a reply streams in %s, which has no queue", (_label: string, overrides: Partial<ComposerSubmitState>) => {
        expect(composerSubmitIntent({ ...THREAD, isStreaming: true, ...overrides })).toBe("wait");
    });

    it.each([
        ["/compact", "compact"],
        ["  /CLEAR ", "clear"],
    ])("runs %s as a command, also while a reply streams and in a new chat", (text: string, intent: string) => {
        expect(composerSubmitIntent({ ...THREAD, text })).toBe(intent);
        expect(composerSubmitIntent({ ...THREAD, isStreaming: true, text })).toBe(intent);
        expect(composerSubmitIntent({ ...THREAD, isThreadComposer: false, text, threadId: undefined })).toBe(intent);
    });

    it.each(["/fork", "  /FORK ", "/fork try another way"])("runs %j as the fork command, never queued behind a reply and never sent", (text: string) => {
        expect(composerSubmitIntent({ ...THREAD, text })).toBe("fork");
        expect(composerSubmitIntent({ ...THREAD, isStreaming: true, text })).toBe("fork");
        expect(composerSubmitIntent({ ...THREAD, isThreadComposer: false, text, threadId: undefined })).toBe("fork");
    });

    it("runs a fork command hidden behind invisible characters as the command: they are cleaned later, so it would be sent as /fork", () => {
        expect(composerSubmitIntent({ ...THREAD, text: "\u{200B}/fork" })).toBe("fork");
        expect(composerSubmitIntent({ ...THREAD, isStreaming: true, text: "/fo\u{200B}rk" })).toBe("fork");
    });

    it("sends a word that only starts like the fork command as a message", () => {
        expect(composerSubmitIntent({ ...THREAD, text: "/forked" })).toBe("send");
        expect(composerSubmitIntent({ ...THREAD, text: "fork this" })).toBe("send");
    });

    it("runs a fork command with an attachment as the command, which refuses it: never sent with the file, never queued", () => {
        expect(composerSubmitIntent({ ...THREAD, hasAttachments: true, text: "/fork" })).toBe("fork");
        expect(composerSubmitIntent({ ...THREAD, hasAttachments: true, isStreaming: true, text: "/fork" })).toBe("fork");
        expect(composerSubmitIntent({ ...THREAD, hasAttachments: true, text: "/fork try another way" })).toBe("fork");
    });

    it("runs a fork command in a composer other than the thread's too: a comparison fans a message out to every model", () => {
        expect(composerSubmitIntent({ ...THREAD, isThreadComposer: false, text: "/fork" })).toBe("fork");
        expect(composerSubmitIntent({ ...THREAD, isComparisonValid: true, isThreadComposer: false, text: "/fork" })).toBe("fork");
        expect(composerSubmitIntent({ ...THREAD, isStreaming: true, isThreadComposer: false, text: "/fork" })).toBe("fork");
    });

    it("treats a command with an attachment as a message", () => {
        expect(composerSubmitIntent({ ...THREAD, hasAttachments: true, text: "/compact" })).toBe("send");
        expect(composerSubmitIntent({ ...THREAD, hasAttachments: true, isStreaming: true, text: "/clear" })).toBe("queue");
    });

    it("sends a command typed in a composer other than the thread's own (compact, comparison parent) as a message", () => {
        expect(composerSubmitIntent({ ...THREAD, isThreadComposer: false, text: "/compact" })).toBe("send");
    });
});

describe("the one policy: the composer's intent is the preview dialog's route", () => {
    it.each([
        { isComparisonValid: false, isStreaming: false, isThreadComposer: true, threadId: "thread-1" },
        { isComparisonValid: false, isStreaming: true, isThreadComposer: true, threadId: "thread-1" },
        { isComparisonValid: true, isStreaming: true, isThreadComposer: true, threadId: "thread-1" },
        { isComparisonValid: false, isStreaming: true, isThreadComposer: false, threadId: "thread-1" },
        { isComparisonValid: false, isStreaming: true, isThreadComposer: true, threadId: undefined },
    ])("agrees with `sendRoute` for %o", (state) => {
        const canQueue = state.isThreadComposer && !state.isComparisonValid && Boolean(state.threadId);

        expect(composerSubmitIntent({ ...THREAD, ...state })).toBe(sendRoute({ canQueue, isOffline: false, isStreaming: state.isStreaming }));
    });
});
