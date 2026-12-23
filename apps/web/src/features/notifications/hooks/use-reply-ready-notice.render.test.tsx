// @vitest-environment jsdom

/**
 * The desktop shell's "reply ready" notice waits for a reply that is still being written, so a failed reply is judged
 * by the failed switch and not by the finished one (the stream can end before the reply's final state is in the thread).
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notifyNative = vi.hoisted(() => vi.fn());

vi.mock("@/lib/native/bridge", () => {
    return { notifyNative, shouldNotifyReplyFinished: () => true };
});

const { default: useReplyReadyNotice } = await import("./use-reply-ready-notice");

type Props = { messages: { role: string; status: string }[]; settings?: Record<string, boolean> };

const copy = { body: "done", title: "Reply ready" };
const streaming = [{ role: "assistant", status: "streaming" }];
const failed = [{ role: "assistant", status: "error" }];
const finished = [{ role: "assistant", status: "success" }];

const setup = (initial: Props) =>
    renderHook((props: Props) => useReplyReadyNotice({ copy, messages: props.messages, settings: props.settings, threadId: "t1" }), { initialProps: initial });

beforeEach(() => {
    vi.useFakeTimers();
    notifyNative.mockClear();
});
afterEach(() => {
    vi.useRealTimers();
});

describe("useReplyReadyNotice", () => {
    it("raises the notice at once for a reply that is already settled", () => {
        const { result } = setup({ messages: finished });

        act(() => result.current(1000));

        expect(notifyNative).toHaveBeenCalledExactlyOnceWith({ body: "done", path: "/chat/t1", title: "Reply ready" });
    });

    it("is silent for a finished reply once finished is off", () => {
        const { result } = setup({ messages: finished, settings: { pushFinishedEnabled: false } });

        act(() => result.current(1000));

        expect(notifyNative).not.toHaveBeenCalled();
    });

    it("waits for a reply still streaming, then judges it by how it ended: a failure follows the failed switch", () => {
        const settings = { pushFinishedEnabled: false };
        const { rerender, result } = setup({ messages: streaming, settings });

        act(() => result.current(1000));

        expect(notifyNative).not.toHaveBeenCalled();

        rerender({ messages: failed, settings });

        expect(notifyNative).toHaveBeenCalledTimes(1);
    });

    it("stays silent when the reply that settles is a failure and failed is off", () => {
        const settings = { pushFailedEnabled: false };
        const { rerender, result } = setup({ messages: streaming, settings });

        act(() => result.current(1000));
        rerender({ messages: failed, settings });

        expect(notifyNative).not.toHaveBeenCalled();
    });

    it("decides anyway after the settle time when the reply never settles, and only once", () => {
        const { rerender, result } = setup({ messages: streaming });

        act(() => result.current(1000));
        act(() => {
            vi.advanceTimersByTime(2000);
        });

        expect(notifyNative).toHaveBeenCalledTimes(1);

        rerender({ messages: finished });

        expect(notifyNative).toHaveBeenCalledTimes(1);
    });
});
