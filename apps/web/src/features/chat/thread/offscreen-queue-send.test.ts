import { beforeEach, describe, expect, it, vi } from "vitest";

import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { useQueueEditStore } from "@/features/chat/core/stores/queue-edit-store";
import { forgetThisVisit, isThisVisit } from "@/features/chat/core/stores/this-visit-queue";

import type { OffscreenDecision, OffscreenThread } from "./offscreen-queue";
import type { OffscreenSendDependencies } from "./offscreen-queue-send";
import { createOffscreenSender, READ_RETRY_MAX_MS, READ_RETRY_MS, STILL_RUNNING_RETRIES } from "./offscreen-queue-send";

const THREAD = "thread-offscreen";
const DEFAULT_THREAD: OffscreenThread = { model: "m" };

const queued = (): string[] => (usePromptQueueStore.getState().queues[THREAD]?.items ?? []).map((item) => item.id);

const session = { current: 1 };

const setup = (
    decision: OffscreenDecision | ((thread: OffscreenThread | null | undefined) => OffscreenDecision),
    thread: OffscreenThread | null = DEFAULT_THREAD,
) => {
    const dependencies: OffscreenSendDependencies<OffscreenThread> = {
        decide: vi.fn((_id: string, row: OffscreenThread | null | undefined) => (typeof decision === "function" ? decision(row) : decision)),
        onSending: vi.fn(),
        readThread: vi.fn(async () => thread),
        retryLater: vi.fn(),
        session: () => session.current,
        send: vi.fn(async () => {
            return { refused: false, started: true };
        }),
    };

    return { dependencies, sender: createOffscreenSender(dependencies) };
};

describe("the tab-wide sender's look at a chat", () => {
    beforeEach(() => {
        usePromptQueueStore.setState({ offlineHolds: {}, queues: {} });
        forgetThisVisit();
        session.current = 1;
        usePromptQueueStore.getState().enqueue(THREAD, { attachments: [], id: "q1", text: "first" }, { thisVisit: true });
        usePromptQueueStore.getState().enqueue(THREAD, { attachments: [], id: "q2", text: "second" }, { thisVisit: true });
    });

    it("sends the head once and leaves the rest queued", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} });

        await sender.attempt(THREAD);

        expect(dependencies.send).toHaveBeenCalledTimes(1);
        expect(dependencies.send).toHaveBeenCalledWith(THREAD, { model: "m" }, expect.objectContaining({ id: "q1", text: "first" }), {});
        expect(dependencies.onSending).toHaveBeenCalledWith(THREAD);
        expect(queued()).toStrictEqual(["q2"]);
    });

    it("drops a second look at a chat while one is out: the same reply's end never sends twice", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} });

        await Promise.all([sender.attempt(THREAD), sender.attempt(THREAD)]);

        expect(dependencies.send).toHaveBeenCalledTimes(1);
        expect(queued()).toStrictEqual(["q2"]);
    });

    it("sends nothing when the composer came back during the read: the decision is asked again after the await", async () => {
        let mountedAfterRead = false;
        const { dependencies, sender } = setup((row) =>
            row === undefined || !mountedAfterRead ? { kind: "wait", reason: "thread-unknown" } : { kind: "wait", reason: "composer-mounted" },
        );

        vi.mocked(dependencies.readThread).mockImplementation(async () => {
            mountedAfterRead = true;

            return { model: "m" };
        });

        await sender.attempt(THREAD);

        expect(dependencies.send).not.toHaveBeenCalled();
        expect(queued()).toStrictEqual(["q1", "q2"]);
    });

    it("reads nothing from the server for a chat that cannot send", async () => {
        const { dependencies, sender } = setup({ kind: "wait", reason: "offline" });

        await sender.attempt(THREAD);

        expect(dependencies.readThread).not.toHaveBeenCalled();
        expect(dependencies.send).not.toHaveBeenCalled();
    });

    it("pauses the queue, marked as an error's, when the reply ended in one", async () => {
        const { dependencies, sender } = setup({ kind: "pause" });

        await sender.attempt(THREAD);

        expect(usePromptQueueStore.getState().queues[THREAD]?.paused).toBe(true);
        expect(dependencies.send).not.toHaveBeenCalled();
        expect(queued()).toStrictEqual(["q1", "q2"]);
    });

    it("puts a message back at the head under its own id, and pauses, when its send does not start", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} });

        vi.mocked(dependencies.send).mockResolvedValue({ refused: false, started: false });

        await sender.attempt(THREAD);

        expect(queued()).toStrictEqual(["q1", "q2"]);
        expect(usePromptQueueStore.getState().queues[THREAD]?.paused).toBe(true);
        // Still the person's message of this visit: nothing about the put-back makes it an old one.
        expect(isThisVisit("q1")).toBe(true);
    });

    it("marks the pause an error's after a failed send, and not after a refusal the person has to fix", async () => {
        const failed = setup({ kind: "send", overrides: {} });

        vi.mocked(failed.dependencies.send).mockResolvedValue({ refused: false, started: false });
        await failed.sender.attempt(THREAD);

        expect(useQueueEditStore.getState().errorPaused[THREAD]).toBe(true);

        usePromptQueueStore.setState({ queues: {} });
        useQueueEditStore.setState({ errorPaused: {} });
        usePromptQueueStore.getState().enqueue(THREAD, { attachments: [], id: "q3", text: "third" }, { thisVisit: true });

        const refused = setup({ kind: "send", overrides: {} });

        vi.mocked(refused.dependencies.send).mockResolvedValue({ refused: true, started: false });
        await refused.sender.attempt(THREAD);

        expect(usePromptQueueStore.getState().queues[THREAD]?.paused).toBe(true);
        expect(useQueueEditStore.getState().errorPaused[THREAD]).not.toBe(true);
    });

    it("reads the chat again later when the read throws, ever less often, and never leaves it for good", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} });

        vi.mocked(dependencies.readThread).mockRejectedValue(new Error("socket closed"));

        for (let index = 0; index < 8; index += 1) {
            expect(await sender.attempt(THREAD)).toStrictEqual({ kind: "wait", reason: "thread-unknown" });
        }

        expect(vi.mocked(dependencies.retryLater).mock.calls.map(([, delay]) => delay)).toStrictEqual([
            READ_RETRY_MS,
            READ_RETRY_MS * 2,
            READ_RETRY_MS * 4,
            READ_RETRY_MS * 8,
            READ_RETRY_MS * 16,
            READ_RETRY_MAX_MS,
            READ_RETRY_MAX_MS,
            READ_RETRY_MAX_MS,
        ]);
        expect(dependencies.send).not.toHaveBeenCalled();
        expect(queued()).toStrictEqual(["q1", "q2"]);
    });

    it("reads again at the shortest wait once a read has answered", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} });

        vi.mocked(dependencies.readThread).mockRejectedValueOnce(new Error("socket closed"));
        await sender.attempt(THREAD);
        vi.mocked(dependencies.readThread).mockResolvedValue(DEFAULT_THREAD);
        await sender.attempt(THREAD);
        vi.mocked(dependencies.readThread).mockRejectedValueOnce(new Error("socket closed"));
        usePromptQueueStore.getState().enqueue(THREAD, { attachments: [], id: "q3", text: "third" }, { thisVisit: true });
        await sender.attempt(THREAD);

        expect(vi.mocked(dependencies.retryLater).mock.calls.map(([, delay]) => delay)).toStrictEqual([READ_RETRY_MS, READ_RETRY_MS]);
    });

    it("takes an empty answer for a moment's trouble twice, the second after a longer wait, and the third for a chat that is gone", async () => {
        const { dependencies, sender } = setup((row) => {
            return { kind: "wait", reason: row === null ? "thread-gone" : "thread-unknown" };
        }, null);

        expect(await sender.attempt(THREAD)).toStrictEqual({ kind: "wait", reason: "thread-unknown" });
        expect(await sender.attempt(THREAD)).toStrictEqual({ kind: "wait", reason: "thread-unknown" });
        expect(await sender.attempt(THREAD)).toStrictEqual({ kind: "wait", reason: "thread-gone" });
        expect(vi.mocked(dependencies.retryLater).mock.calls.map(([, delay]) => delay)).toStrictEqual([READ_RETRY_MS, READ_RETRY_MS * 2]);
    });

    it("starts the count of empty answers over once the chat answers", async () => {
        const { dependencies, sender } = setup((row) => {
            return { kind: "wait", reason: row === null ? "thread-gone" : "thread-unknown" };
        }, null);

        await sender.attempt(THREAD);
        await sender.attempt(THREAD);
        vi.mocked(dependencies.readThread).mockResolvedValueOnce(DEFAULT_THREAD);
        await sender.attempt(THREAD);
        await sender.attempt(THREAD);

        expect(vi.mocked(dependencies.retryLater).mock.calls.map(([, delay]) => delay)).toStrictEqual([READ_RETRY_MS, READ_RETRY_MS * 2, READ_RETRY_MS]);
    });

    it("puts a message back, paused, when its send was answered as still being taken in", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} });

        vi.mocked(dependencies.send).mockResolvedValue({ inProgress: true, refused: false, started: false } as never);
        await sender.attempt(THREAD);

        expect(queued()).toStrictEqual(["q1", "q2"]);
        expect(usePromptQueueStore.getState().queues[THREAD]?.paused).toBe(true);
    });

    it("sends nothing when the account changed while the chat was being read", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} });

        vi.mocked(dependencies.readThread).mockImplementation(async () => {
            session.current = 2;

            return DEFAULT_THREAD;
        });

        await sender.attempt(THREAD);

        expect(dependencies.send).not.toHaveBeenCalled();
    });

    it("does not put a message back into a session that began while its send was out", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} });

        vi.mocked(dependencies.send).mockImplementation(async () => {
            session.current = 2;

            return { refused: false, started: false };
        });

        await sender.attempt(THREAD);

        expect(queued()).toStrictEqual(["q2"]);
    });

    it("tells what held a send, for the sender to keep apart the holds that last", async () => {
        const { sender } = setup({ kind: "wait", reason: "runner" });

        expect(await sender.attempt(THREAD)).toStrictEqual({ kind: "wait", reason: "runner" });
    });

    it("asks again a few times when the chat's row still says its reply runs, then leaves it", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} }, { model: "m", status: "running" });

        for (let index = 0; index < STILL_RUNNING_RETRIES + 2; index += 1) {
            await sender.attempt(THREAD);
        }

        expect(dependencies.retryLater).toHaveBeenCalledTimes(STILL_RUNNING_RETRIES);
        expect(dependencies.send).not.toHaveBeenCalled();
        expect(queued()).toStrictEqual(["q1", "q2"]);
    });

    it("sends nothing for a chat it could not read", async () => {
        const { dependencies, sender } = setup({ kind: "send", overrides: {} }, null);

        await sender.attempt(THREAD);

        expect(dependencies.send).not.toHaveBeenCalled();
        expect(queued()).toStrictEqual(["q1", "q2"]);
    });
});
