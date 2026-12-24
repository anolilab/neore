// @vitest-environment jsdom

/**
 * Each chat toast is gated by its own setting: a toggle that is off suppresses only its toast, and the other two still
 * show. A toast fires on a transition (a run ending, a reply erroring, a call starting to wait), never on the first snapshot.
 */
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { toAppError } from "@/features/chat/core/context/chat-action-shared";
import type { AppError } from "@/lib/errors";

import type { ChatToastSettings, ToastMessage } from "../lib/chat-toasts";
import useChatRunToasts, { LOCAL_BROWSER_REPLY_RUN, THREAD_REPLY_RUN } from "./use-chat-run-toasts";

const toastSuccess = vi.hoisted(() => vi.fn());
const toastWarning = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => {
    return { toast: { error: toastError, success: toastSuccess, warning: toastWarning } };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

interface Props {
    activeStreamId: string | null;
    error: AppError | null;
    isSideChat: boolean;
    messages: ReadonlyArray<ToastMessage>;
    messagesReady: boolean;
    settings: ChatToastSettings | null | undefined;
    threadId: string | undefined;
}

// A thread with its first message in it: a call can only start waiting after that.
const userMessage: Props["messages"] = [{ parts: [{ text: "hello", type: "text" }] }];
const idle: Props = { activeStreamId: null, error: null, isSideChat: false, messages: userMessage, messagesReady: true, settings: {}, threadId: "thread-1" };
const streaming = (props: Props): Props => {
    return { ...props, activeStreamId: "stream-1" };
};
const waitingOn = (toolCallId: string): Props["messages"] => [{ parts: [{ state: "approval-requested", toolCallId, type: "tool-shell" }] }];

/** Starts a run, then ends it cleanly. */
const finishRun = (rerender: (props: Props) => void, props: Props): void => {
    rerender(streaming(props));
    rerender({ ...props, activeStreamId: null });
};

/** Starts a run whose reply fails as the stream ends: the failure is recorded against the run, as the chat reports it. */
const failRun = (rerender: (props: Props) => void, props: Props): void => {
    const error = toAppError(new Error("Reply failed"));

    rerender(streaming(props));
    rerender({ ...props, activeStreamId: "stream-1", error });
    rerender({ ...props, activeStreamId: null, error });
};

const setup = (initial: Props) => renderHook((props: Props) => useChatRunToasts(props), { initialProps: initial });

beforeEach(() => {
    toastSuccess.mockClear();
    toastWarning.mockClear();
    toastError.mockClear();
});

describe("useChatRunToasts: each toggle suppresses its own toast", () => {
    it("shows no finished toast when the finished toggle is off", () => {
        const { rerender } = setup({ ...idle, settings: { chatFinishedToastEnabled: false } });

        finishRun(rerender, { ...idle, settings: { chatFinishedToastEnabled: false } });

        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it("shows no failed toast when the failed toggle is off", () => {
        const { rerender } = setup({ ...idle, settings: { chatFailedToastEnabled: false } });

        failRun(rerender, { ...idle, settings: { chatFailedToastEnabled: false } });

        expect(toastError).not.toHaveBeenCalled();
    });

    it("shows no needs-input toast when the input toggle is off", () => {
        const { rerender } = setup({ ...idle, settings: { chatInputToastEnabled: false } });

        rerender({ ...idle, messages: waitingOn("call-1"), settings: { chatInputToastEnabled: false } });

        expect(toastWarning).not.toHaveBeenCalled();
    });
});

describe("useChatRunToasts: a run's outcome", () => {
    it("shows a failed toast, not a finished one, when the stream ends on an errored reply", () => {
        const erroredReply: Props["messages"] = [
            { parts: [{ text: "hello", type: "text" }], role: "user" },
            { parts: [], role: "assistant", status: "error" },
        ];
        const { rerender } = setup({ ...idle, settings: {} });

        finishRun(rerender, { ...idle, messages: erroredReply, settings: {} });

        expect(toastSuccess).not.toHaveBeenCalled();
        expect(toastError).toHaveBeenCalledTimes(1);
    });

    it("suppresses the failed toast for an errored reply when the failed toggle is off, and still shows nothing finished", () => {
        const erroredReply: Props["messages"] = [{ parts: [], role: "assistant", status: "error" }];
        const { rerender } = setup({ ...idle, settings: { chatFailedToastEnabled: false } });

        finishRun(rerender, { ...idle, messages: erroredReply, settings: { chatFailedToastEnabled: false } });

        expect(toastError).not.toHaveBeenCalled();
        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it("shows a finished toast when a browser-local reply ends", () => {
        const { rerender } = setup({ ...idle, settings: {} });

        rerender({ ...idle, activeStreamId: "local-browser-reply", settings: {} });
        rerender({ ...idle, activeStreamId: null, settings: {} });

        expect(toastSuccess).toHaveBeenCalledTimes(1);
    });
});

describe("useChatRunToasts: settling a run", () => {
    const streamingReply: Props["messages"] = [{ parts: [], role: "assistant", status: "streaming" }];
    const erroredReply: Props["messages"] = [{ parts: [], role: "assistant", status: "error" }];

    it("shows the finished toast when only an older turn's approval is still waiting", () => {
        const stale = waitingOn("stale-call");
        const { rerender } = setup({ ...idle, messages: stale, settings: {} });

        finishRun(rerender, { ...idle, messages: stale, settings: {} });

        expect(toastSuccess).toHaveBeenCalledTimes(1);
    });

    it("waits for the reply to settle before deciding the outcome", () => {
        const { rerender } = setup({ ...idle, settings: {} });

        rerender({ ...idle, activeStreamId: "stream-1", messages: streamingReply, settings: {} });
        rerender({ ...idle, activeStreamId: null, messages: streamingReply, settings: {} });

        expect(toastSuccess).not.toHaveBeenCalled();

        rerender({ ...idle, activeStreamId: null, messages: erroredReply, settings: {} });

        expect(toastError).toHaveBeenCalledTimes(1);
        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it("decides a finished run once the settle window passes, even if the reply stays streaming", () => {
        vi.useFakeTimers();

        try {
            const { rerender } = setup({ ...idle, settings: {} });

            rerender({ ...idle, activeStreamId: "stream-1", messages: streamingReply, settings: {} });
            rerender({ ...idle, activeStreamId: null, messages: streamingReply, settings: {} });

            expect(toastSuccess).not.toHaveBeenCalled();

            vi.advanceTimersByTime(2000);

            expect(toastSuccess).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("decides a settling run from its own state when a new run starts in the same thread", () => {
        vi.useFakeTimers();

        try {
            const { rerender } = setup({ ...idle, settings: {} });

            rerender({ ...idle, activeStreamId: "stream-1", messages: streamingReply, settings: {} });
            rerender({ ...idle, activeStreamId: null, messages: streamingReply, settings: {} });
            rerender({ ...idle, activeStreamId: "stream-2", messages: erroredReply, settings: {} });

            expect(toastSuccess).toHaveBeenCalledTimes(1);
            expect(toastError).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not announce a finish when an approval pauses the run and a continuation starts", () => {
        const paused: Props["messages"] = [
            {
                id: "m1",
                parts: [{ state: "approval-requested", toolCallId: "pause-call", type: "tool-shell" }],
                role: "assistant",
                status: "streaming",
            },
        ];
        const { rerender } = setup({ ...idle, settings: {} });

        rerender({ ...idle, activeStreamId: "stream-1", messages: streamingReply, settings: {} });
        rerender({ ...idle, activeStreamId: null, messages: paused, settings: {} });
        rerender({ ...idle, activeStreamId: "stream-2", messages: paused, settings: {} });

        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it("counts an edited reply that streams before its stream id is known as one run", () => {
        const { rerender } = setup({ ...idle, settings: {} });

        rerender({ ...idle, activeStreamId: THREAD_REPLY_RUN, messages: streamingReply, settings: {} });
        rerender({ ...idle, activeStreamId: "stream-9", messages: streamingReply, settings: {} });

        expect(toastSuccess).not.toHaveBeenCalled();

        rerender({ ...idle, activeStreamId: null, messages: [{ parts: [], role: "assistant" }], settings: {} });

        expect(toastSuccess).toHaveBeenCalledTimes(1);
    });

    it("keeps a run going while its reply still streams after its stream ends", () => {
        const { rerender } = setup({ ...idle, settings: {} });

        rerender({ ...idle, activeStreamId: "stream-1", messages: streamingReply, settings: {} });
        rerender({ ...idle, activeStreamId: THREAD_REPLY_RUN, messages: streamingReply, settings: {} });

        expect(toastSuccess).not.toHaveBeenCalled();

        rerender({ ...idle, activeStreamId: null, messages: [{ parts: [], role: "assistant" }], settings: {} });

        expect(toastSuccess).toHaveBeenCalledTimes(1);
    });

    it("does not hand another thread's stream to a reply still streaming in this thread", () => {
        const { rerender } = setup({ ...idle, settings: {} });

        rerender({ ...idle, activeStreamId: THREAD_REPLY_RUN, messages: streamingReply, settings: {} });
        rerender({ ...idle, activeStreamId: null, messages: [], settings: {}, threadId: "thread-2" });
        rerender({ ...idle, activeStreamId: "stream-b", messages: [], settings: {}, threadId: "thread-2" });
        rerender({
            ...idle,
            activeStreamId: null,
            messages: [{ parts: [], role: "assistant" }],
            settings: {},
            threadId: "thread-2",
        });

        expect(toastSuccess).toHaveBeenCalledTimes(1);
    });

    it("does not classify a run that ended in another thread", () => {
        vi.useFakeTimers();

        try {
            const { rerender } = setup({ ...idle, settings: {} });

            rerender({ ...idle, activeStreamId: "stream-1", messages: streamingReply, settings: {} });
            rerender({ ...idle, activeStreamId: null, messages: streamingReply, settings: {} });
            rerender({ ...idle, activeStreamId: null, messages: erroredReply, settings: {}, threadId: "thread-2" });
            vi.advanceTimersByTime(2000);

            expect(toastError).not.toHaveBeenCalled();
            expect(toastSuccess).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("shows one failed toast, not a finished one, when a local reply errors as its stream ends", () => {
        const { rerender } = setup({ ...idle, settings: {} });

        rerender({ ...idle, activeStreamId: "local-browser-reply", settings: {} });
        rerender({ ...idle, activeStreamId: null, error: toAppError(new Error("Reply failed")), settings: {} });

        expect(toastError).toHaveBeenCalledTimes(1);
        expect(toastSuccess).not.toHaveBeenCalled();
    });
});

describe("useChatRunToasts: the other toasts still show", () => {
    it("shows the failed and needs-input toasts while the finished toggle is off", () => {
        const { rerender } = setup({ ...idle, settings: { chatFinishedToastEnabled: false } });

        failRun(rerender, { ...idle, settings: { chatFinishedToastEnabled: false } });
        rerender({ ...idle, error: null, messages: waitingOn("call-2"), settings: { chatFinishedToastEnabled: false } });

        expect(toastError).toHaveBeenCalledTimes(1);
        expect(toastWarning).toHaveBeenCalledTimes(1);
        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it("shows the finished and needs-input toasts while the failed toggle is off", () => {
        const { rerender } = setup({ ...idle, settings: { chatFailedToastEnabled: false } });

        finishRun(rerender, { ...idle, settings: { chatFailedToastEnabled: false } });
        rerender({ ...idle, messages: waitingOn("call-3"), settings: { chatFailedToastEnabled: false } });

        expect(toastSuccess).toHaveBeenCalledTimes(1);
        expect(toastWarning).toHaveBeenCalledTimes(1);
        expect(toastError).not.toHaveBeenCalled();
    });

    it("shows the finished and failed toasts while the needs-input toggle is off", () => {
        const { rerender } = setup({ ...idle, settings: { chatInputToastEnabled: false } });

        rerender({ ...idle, messages: waitingOn("call-4"), settings: { chatInputToastEnabled: false } });
        finishRun(rerender, { ...idle, messages: waitingOn("call-4"), settings: { chatInputToastEnabled: false } });

        // The run ended with its call still waiting: no finished toast, but the failed one (not waiting) still shows.
        failRun(rerender, { ...idle, settings: { chatInputToastEnabled: false } });

        expect(toastWarning).not.toHaveBeenCalled();
        expect(toastError).toHaveBeenCalledTimes(1);
    });

    it("does not announce older history that loads above the newest message", () => {
        const newest: Props["messages"] = [{ id: "m5", parts: [{ text: "hi", type: "text" }], role: "user" }];
        const older: Props["messages"] = [
            { id: "m1", parts: [{ state: "approval-requested", toolCallId: "old-call", type: "tool-shell" }], role: "assistant" },
        ];
        const { rerender } = setup({ ...idle, messages: newest, settings: {} });

        rerender({ ...idle, messages: [...older, ...newest], settings: {} });

        expect(toastWarning).not.toHaveBeenCalled();
    });

    it("announces a call that starts waiting after the newest message", () => {
        const newest: Props["messages"] = [{ id: "m5", parts: [{ text: "hi", type: "text" }], role: "user" }];
        const later: Props["messages"] = [
            { id: "m6", parts: [{ state: "approval-requested", toolCallId: "new-call", type: "tool-shell" }], role: "assistant" },
        ];
        const { rerender } = setup({ ...idle, messages: newest, settings: {} });

        rerender({ ...idle, messages: [...newest, ...later], settings: {} });

        expect(toastWarning).toHaveBeenCalledTimes(1);
    });

    it("announces a call that appears inside the newest message while it streams", () => {
        const streamingNewest: Props["messages"] = [{ id: "m5", parts: [{ text: "hi", type: "text" }], role: "assistant" }];
        const { rerender } = setup({ ...idle, messages: streamingNewest, settings: {} });

        rerender({
            ...idle,
            messages: [
                {
                    id: "m5",
                    parts: [
                        { text: "hi", type: "text" },
                        { state: "approval-requested", toolCallId: "in-reply", type: "tool-shell" },
                    ],
                    role: "assistant",
                },
            ],
            settings: {},
        });

        expect(toastWarning).toHaveBeenCalledTimes(1);
    });

    it("does not announce a call again when it reappears in a reloaded snapshot", () => {
        const newest: Props["messages"] = [{ id: "m5", parts: [{ text: "hi", type: "text" }], role: "user" }];
        const withCall: Props["messages"] = [
            ...newest,
            { id: "m6", parts: [{ state: "approval-requested", toolCallId: "again-call", type: "tool-shell" }], role: "assistant" },
        ];
        const { rerender } = setup({ ...idle, messages: newest, settings: {} });

        rerender({ ...idle, messages: withCall, settings: {} });
        rerender({ ...idle, messages: newest, settings: {} });
        rerender({ ...idle, messages: withCall, settings: {} });

        expect(toastWarning).toHaveBeenCalledTimes(1);
    });

    it("announces a new call that reuses an earlier tool call id", () => {
        const newest: Props["messages"] = [{ id: "m5", parts: [{ text: "hi", type: "text" }], role: "user" }];
        const first: Props["messages"] = [
            ...newest,
            { id: "m6", parts: [{ state: "approval-requested", toolCallId: "call_0", type: "tool-shell" }], role: "assistant" },
        ];
        const second: Props["messages"] = [
            ...first,
            { id: "m7", parts: [{ state: "approval-requested", toolCallId: "call_0", type: "tool-shell" }], role: "assistant" },
        ];
        const { rerender } = setup({ ...idle, messages: newest, settings: {} });

        rerender({ ...idle, messages: first, settings: {} });
        rerender({ ...idle, messages: second, settings: {} });

        expect(toastWarning).toHaveBeenCalledTimes(2);
    });

    it("does not announce a stream seen before the thread's messages are ready", () => {
        const { rerender } = setup({ ...idle, messagesReady: false, settings: {} });

        rerender({ ...idle, activeStreamId: "cached-stream", messagesReady: false, settings: {} });
        rerender({ ...idle, activeStreamId: null, messagesReady: true, settings: {} });

        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it("does not announce a stream already running when the thread opens", () => {
        const withReply: Props["messages"] = [...userMessage, { parts: [], role: "assistant" }];
        const { rerender } = setup({ ...idle, activeStreamId: "open-stream", messages: withReply, settings: {} });

        rerender({ ...idle, activeStreamId: null, messages: withReply, settings: {} });

        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it("announces the first reply of a new chat even when its stream is live at the first observation", () => {
        const { rerender } = setup({ ...idle, activeStreamId: null, messages: userMessage, threadId: undefined, settings: {} });

        rerender({ ...idle, activeStreamId: "new-chat-stream", messages: userMessage, threadId: "thread-new", settings: {} });
        rerender({ ...idle, activeStreamId: null, messages: userMessage, threadId: "thread-new", settings: {} });

        expect(toastSuccess).toHaveBeenCalledTimes(1);
    });

    it("announces a local reply that began in a new chat and ended once the chat had its thread", () => {
        const { rerender } = setup({ ...idle, activeStreamId: null, messages: userMessage, threadId: undefined, settings: {} });

        rerender({
            ...idle,
            activeStreamId: LOCAL_BROWSER_REPLY_RUN,
            messages: userMessage,
            messagesReady: false,
            threadId: undefined,
            settings: {},
        });
        rerender({ ...idle, activeStreamId: null, messages: userMessage, threadId: "thread-new", settings: {} });

        expect(toastSuccess).toHaveBeenCalledTimes(1);
    });

    it("shows no toast while the settings are still loading", () => {
        const { rerender } = setup({ ...idle, settings: undefined });

        finishRun(rerender, { ...idle, settings: undefined });

        expect(toastSuccess).not.toHaveBeenCalled();
    });

    it("does not announce a new thread's calls that load after a thread switch", () => {
        const oldList = waitingOn("call-a");
        const { rerender } = setup({ ...idle, messages: oldList, settings: {} });

        rerender({ ...idle, messages: oldList, settings: {}, threadId: "thread-2" });
        rerender({ ...idle, messages: waitingOn("call-b"), settings: {}, threadId: "thread-2" });

        expect(toastWarning).not.toHaveBeenCalled();
    });

    it("does not announce a call that is waiting when a thread finishes loading", () => {
        const { rerender } = setup({ ...idle, messages: [], messagesReady: false, settings: {} });

        rerender({ ...idle, messages: waitingOn("call-open"), messagesReady: true, settings: {} });

        expect(toastWarning).not.toHaveBeenCalled();
    });

    it("does not announce older calls that arrive with the rest of a partial history", () => {
        const { rerender } = setup({ ...idle, messages: userMessage, messagesReady: false, settings: {} });

        rerender({ ...idle, messages: waitingOn("old-call"), messagesReady: true, settings: {} });

        expect(toastWarning).not.toHaveBeenCalled();
    });

    it("announces a call that arrives after the thread's first populated snapshot", () => {
        const { rerender } = setup({ ...idle, messages: [], settings: {} });

        rerender({ ...idle, messages: userMessage, settings: {} });
        rerender({ ...idle, messages: waitingOn("call-late"), settings: {} });

        expect(toastWarning).toHaveBeenCalledTimes(1);
    });

    it("announces nothing for a call already waiting when the thread opens", () => {
        setup({ ...idle, messages: waitingOn("call-open") });

        expect(toastWarning).not.toHaveBeenCalled();
    });

    it("shows all three toasts when every toggle is absent (the default)", () => {
        const { rerender } = setup({ ...idle, settings: {} });

        finishRun(rerender, { ...idle, settings: {} });
        failRun(rerender, { ...idle, settings: {} });
        rerender({ ...idle, error: null, messages: waitingOn("call-5"), settings: {} });

        expect(toastSuccess).toHaveBeenCalledTimes(1);
        expect(toastError).toHaveBeenCalledTimes(1);
        expect(toastWarning).toHaveBeenCalledTimes(1);
    });
});

describe("useChatRunToasts: a side chat", () => {
    const side: Props = { ...idle, isSideChat: true };

    it("says it is the side chat whose reply finished or failed", () => {
        finishRun(setup(side).rerender, side);

        expect(toastSuccess).toHaveBeenCalledExactlyOnceWith("Side chat reply ready");

        failRun(setup(side).rerender, side);

        expect(toastError).toHaveBeenCalledExactlyOnceWith("Side chat failed");
    });

    it("stays behind the same toggles", () => {
        const off = { ...side, settings: { chatFailedToastEnabled: false, chatFinishedToastEnabled: false } };

        finishRun(setup(off).rerender, off);
        failRun(setup(off).rerender, off);

        expect(toastSuccess).not.toHaveBeenCalled();
        expect(toastError).not.toHaveBeenCalled();
    });
});
