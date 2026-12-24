/**
 * `/fork` forks at the last finished reply, tells every refusal (its own and the server's) in a toast and reports it as not
 * forked, so the composer keeps the draft; a second press while a fork is out sends nothing.
 */
import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";

import useForkChat from "./use-fork-chat";

const harness = vi.hoisted(() => {
    return { createBranch: vi.fn(), proof: undefined as string | undefined };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), info: vi.fn() } };
});

vi.mock("@neore/client-runtime", () => {
    return { useUnlockProof: () => harness.proof };
});

vi.mock("@/features/chat/core/hooks/use-thread-manager", () => {
    return {
        useThreadManager: () => {
            return { createBranch: harness.createBranch };
        },
    };
});

vi.mock("@/features/chat/core/utils/thread-id", () => {
    return { getValidThreadId: (threadId: string | undefined) => (threadId === "default" ? undefined : threadId) };
});

const REPLY = { id: "reply-3", index: 2 };

type State = Parameters<typeof useForkChat>[0];

const READY: State = { isOwner: true, target: REPLY, threadId: "thread-1" };
const BARE = { hasFiles: false, isStreaming: false, text: "/fork" };

afterEach(() => {
    harness.createBranch.mockReset();
    harness.proof = undefined;
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.info).mockClear();
});

describe("useForkChat", () => {
    it("forks the chat at its last finished reply, with the unlock proof of a locked chat", async () => {
        expect.assertions(3);

        harness.createBranch.mockResolvedValue("branch-1");
        harness.proof = "proof-1";

        const { result } = renderHook(() => useForkChat(READY));
        let forked: boolean | undefined;

        await act(async () => {
            forked = await result.current.fork(BARE);
        });

        expect(forked).toBe(true);
        expect(harness.createBranch).toHaveBeenCalledExactlyOnceWith("thread-1", 2, undefined, "reply-3", "proof-1");
        expect(toast.error).not.toHaveBeenCalled();
    });

    it.each([
        ["a new chat", { threadId: undefined }, BARE, "Send a message first. There is nothing to fork yet."],
        ["a chat with no finished reply", { target: null }, BARE, "There is no finished reply to fork from yet."],
        ["a chat that is not the person's", { isOwner: false }, BARE, "Only the owner of a chat can fork it."],
        ["files attached to the draft", {}, { hasFiles: true, isStreaming: false, text: "/fork" }, "/fork takes no files. Remove them to fork this chat."],
        ["a reply that is still streaming", {}, { hasFiles: false, isStreaming: true, text: "/fork" }, "Wait for the reply to finish, then try again."],
        [
            "text after the command",
            {},
            { hasFiles: false, isStreaming: false, text: "/fork try another way" },
            "/fork takes no text after it. Remove the text to fork this chat.",
        ],
    ])(
        "does not fork %s, and says why",
        async (_label: string, state: Partial<State>, call: { hasFiles: boolean; isStreaming: boolean; text: string }, message: string) => {
            expect.assertions(3);

            const { result } = renderHook(() => useForkChat({ ...READY, ...state }));
            let forked: boolean | undefined;

            await act(async () => {
                forked = await result.current.fork(call);
            });

            expect(forked).toBe(false);
            expect(harness.createBranch).not.toHaveBeenCalled();
            expect(toast.info).toHaveBeenCalledExactlyOnceWith(message);
        },
    );

    it.each([
        [{ code: "FORBIDDEN" }, "Only the owner of a chat can fork it."],
        [{ code: "THREAD_LOCKED" }, "Unlock this chat to fork it."],
        [{ code: "CONFLICT" }, "This chat cannot be forked."],
        [{ code: "TOO_MANY_REQUESTS" }, "Too many forks in a short while. Try again in a minute."],
        [new Error("offline"), "Could not fork the chat. Try again."],
    ])("tells the server's refusal %j and reports no fork, so the draft stays", async (error: unknown, message: string) => {
        expect.assertions(3);

        harness.createBranch.mockRejectedValue(error);

        const { result } = renderHook(() => useForkChat(READY));
        let forked: boolean | undefined;

        await act(async () => {
            forked = await result.current.fork(BARE);
        });

        expect(forked).toBe(false);
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
        expect(harness.createBranch).toHaveBeenCalledOnce();
    });

    it("sends nothing for a second press while the first fork is out, and forks again once it is done", async () => {
        expect.assertions(4);

        let finish: (id: string) => void = () => {};

        harness.createBranch.mockImplementationOnce(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the configured Node range (22.0) predates it
                await new Promise<string>((resolve) => {
                    finish = resolve;
                }),
        );

        const { result } = renderHook(() => useForkChat(READY));
        let first: Promise<boolean> | undefined;
        let second: boolean | undefined;

        await act(async () => {
            first = result.current.fork(BARE);
            second = await result.current.fork(BARE);
        });

        expect(second).toBe(false);
        expect(harness.createBranch).toHaveBeenCalledOnce();

        harness.createBranch.mockResolvedValue("branch-2");

        await act(async () => {
            finish("branch-1");
            await first;
        });

        await act(async () => {
            await result.current.fork(BARE);
        });

        expect(harness.createBranch).toHaveBeenCalledTimes(2);
        expect(toast.error).not.toHaveBeenCalled();
    });
});
