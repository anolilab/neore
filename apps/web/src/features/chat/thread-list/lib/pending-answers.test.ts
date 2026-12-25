import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearComposerDrafts } from "@/features/chat/split/composer-drafts";

import { ANSWER_UNDO_MS, clearAnswers, pendingAnswersNow, scheduleAnswer, setAnswerSender, undoAnswer } from "./pending-answers";

const shownError = vi.hoisted(() => vi.fn());

vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray) => strings[0] };
});
vi.mock("@/lib/localized-message", () => {
    return { LocalizedMessage: () => null };
});
vi.mock("@/lib/toast", () => {
    return { showError: shownError };
});

const answer = { approvalId: "approval-1", decision: "approve" as const, threadId: "thread-1", userId: "user-1" };

const send = vi.fn(async () => {});

beforeEach(() => {
    vi.useFakeTimers();
    send.mockClear();
    shownError.mockClear();
    setAnswerSender(send);
});

afterEach(() => {
    clearAnswers();
    setAnswerSender(undefined);
    vi.useRealTimers();
});

describe("an answer given from the sidebar", () => {
    it("is not sent before the wait is over, and is sent once after it", async () => {
        scheduleAnswer(answer);

        await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS - 1);
        expect(send).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ approvalId: "approval-1", decision: "approve" }), expect.any(Function));

        await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS * 3);
        expect(send).toHaveBeenCalledTimes(1);
        expect(pendingAnswersNow()).toStrictEqual({});
    });

    it("sends nothing after Undo", async () => {
        scheduleAnswer(answer);
        undoAnswer("approval-1");

        await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS * 2);

        expect(send).not.toHaveBeenCalled();
        expect(pendingAnswersNow()).toStrictEqual({});
    });

    it("keeps one waiting answer a request: a second tap neither restarts the wait nor adds an answer", async () => {
        expect(scheduleAnswer(answer)).toBe(true);

        await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS - 1000);

        expect(scheduleAnswer({ ...answer, decision: "deny" })).toBe(false);

        await vi.advanceTimersByTimeAsync(1000);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ decision: "approve" }), expect.any(Function));
    });

    it("can no longer be taken back once it is on its way", async () => {
        let finish = () => {};

        send.mockImplementationOnce(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the compiler's `lib` has no `Promise.withResolvers`
                await new Promise<void>((resolve) => {
                    finish = resolve;
                }),
        );
        scheduleAnswer(answer);
        await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS);

        undoAnswer("approval-1");
        expect(pendingAnswersNow()["approval-1"]?.sending).toBe(true);

        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(pendingAnswersNow()).toStrictEqual({});
    });

    it("is dropped, never sent, when the account signs out or switches", async () => {
        scheduleAnswer(answer);

        clearComposerDrafts();
        await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS * 2);

        expect(send).not.toHaveBeenCalled();
        expect(pendingAnswersNow()).toStrictEqual({});
    });

    it("is dropped, with the request left open and the person told, when nothing is mounted to send it", async () => {
        setAnswerSender(undefined);
        scheduleAnswer(answer);

        await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS);

        expect(send).not.toHaveBeenCalled();
        expect(shownError).toHaveBeenCalledTimes(1);
        expect(pendingAnswersNow()).toStrictEqual({});
    });

    it("returns the row to waiting when the send fails", async () => {
        send.mockRejectedValueOnce(new Error("offline"));
        scheduleAnswer(answer);

        await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS);

        expect(pendingAnswersNow()).toStrictEqual({});
    });
});
