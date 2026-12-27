// @vitest-environment jsdom

import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useModelStore } from "@/features/chat/core/stores/model-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { registerQueueRunner } from "@/features/chat/core/stores/queue-runner-registry";
import { forgetThisVisit } from "@/features/chat/core/stores/this-visit-queue";
import { useGoalComposer } from "@/features/chat/goal/goal-store";

import OffscreenQueueSender from "./offscreen-queue-sender";

/** What each chat's active stream answers now: `undefined` while loading, `null` for none, a record while a reply runs. */
const streams = vi.hoisted(() => {
    return { answers: new Map<string, unknown>(), at: 0, queried: [] as string[][] };
});
const sendMessage = vi.hoisted(() => vi.fn());
const getThread = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-query", () => {
    return {
        useIsMutating: () => 0,
        useQueries: ({ queries }: { queries: { threadId: string }[] }) => {
            streams.queried.push(queries.map((query) => query.threadId));

            return queries.map((query) => {
                return { data: streams.answers.get(query.threadId), dataUpdatedAt: streams.at };
            });
        },
        useQueryClient: () => {
            return { isMutating: () => 0 };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => vi.fn() };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    streaming: {
                        getActiveStreamForThread: {
                            queryOptions: (args: { threadId: string }) => {
                                return { threadId: args.threadId };
                            },
                        },
                    },
                },
            };
        },
        useLunora: () => {
            return { getAuthToken: () => "token", query: getThread };
        },
    };
});
/** Who is signed in. */
const auth = vi.hoisted(() => {
    return { user: { id: "user-1" } as { id: string } | undefined };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: auth.user }, refetch: vi.fn() };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { language: "en" } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-invite-only", () => {
    return {
        default: () => {
            return { mustSignIn: false };
        },
    };
});
vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => false };
});
vi.mock("@/features/connection/hooks/use-connection", () => {
    return { useConnectionView: () => "online" };
});
vi.mock("@/features/chat/core/context/send-message", () => {
    return { runSendMessage: sendMessage };
});
/** The session's generation: it moves on a sign-out or an account switch. */
const session = vi.hoisted(() => {
    return { generation: 1 };
});

/** What a split view has parked under each chat, and who is told when it changes. */
const parked = vi.hoisted(() => {
    return { listeners: new Set<() => void>(), state: undefined as unknown };
});

vi.mock("@/features/chat/split/composer-drafts", () => {
    return {
        draftGeneration: () => session.generation,
        peekParkedModelState: () => parked.state,
        subscribeParkedModelStates: (listener: () => void) => {
            parked.listeners.add(listener);

            return () => {
                parked.listeners.delete(listener);
            };
        },
    };
});
vi.mock("./composer-permission-mode", () => {
    return { PERMISSION_MODE_SAVE_KEY: "thread-permission-mode-save", permissionModeSaveKey: (id: string) => ["thread-permission-mode-save", id] };
});

const queue = (threadId: string, text: string, { thisVisit = true }: { thisVisit?: boolean } = {}): void => {
    usePromptQueueStore.getState().enqueue(threadId, { attachments: [], text }, { thisVisit });
};

const setStream = (threadId: string, answer: unknown): void => {
    streams.answers.set(threadId, answer);
    streams.at += 1;
};

describe("the tab-wide sender", () => {
    beforeEach(() => {
        streams.answers.clear();
        // Every answer is newer than the watch: an idle one counts as the reply's end, so what holds a send is the sender's own rules.
        streams.at = Date.now() + 60_000;
        streams.queried = [];
        sendMessage.mockReset();
        sendMessage.mockResolvedValue({ refused: false, started: true });
        getThread.mockReset();
        getThread.mockResolvedValue({ model: "chat/model", status: "active", userId: "user-1" });
        usePromptQueueStore.setState({ offlineHolds: {}, queues: {} });
        forgetThisVisit();
        parked.state = undefined;
        parked.listeners.clear();
        session.generation = 1;
        auth.user = { id: "user-1" };
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        useGoalComposer.setState({ enabled: false });
        useModelStore.setState({ pendingSettings: undefined, selectedModel: "", selectedModelThreadId: undefined, userChangedModel: false });
    });

    it("sends a message queued in this visit once its reply has ended while its chat is not on screen, and only once", async () => {
        queue("thread-a", "after the reply");
        setStream("thread-a", { streamId: "s1" });

        const view = render(<OffscreenQueueSender />);

        expect(sendMessage).not.toHaveBeenCalled();

        setStream("thread-a", null);
        view.rerender(<OffscreenQueueSender />);

        await waitFor(() => {
            expect(sendMessage).toHaveBeenCalledTimes(1);
        });
        expect(sendMessage.mock.calls[0]?.[1]).toBe("after the reply");
        expect(sendMessage.mock.calls[0]?.[3]).toMatchObject({ background: true });
        expect(usePromptQueueStore.getState().queues["thread-a"]?.items).toHaveLength(0);

        // Rendering again changes nothing: the reply's end is one event.
        view.rerender(<OffscreenQueueSender />);
        await act(async () => {
            await Promise.resolve();
        });

        expect(sendMessage).toHaveBeenCalledTimes(1);
    });

    it("takes a chat over when its composer unmounts, and not before: the handoff has one sender at a time", async () => {
        queue("thread-a", "after the reply");

        const unregister = registerQueueRunner("thread-a");

        setStream("thread-a", null);

        const view = render(<OffscreenQueueSender />);

        await act(async () => {
            await Promise.resolve();
        });

        expect(sendMessage).not.toHaveBeenCalled();

        // The person left the chat: its composer unmounts, and the reply has ended meanwhile.
        act(() => {
            unregister();
        });
        view.rerender(<OffscreenQueueSender />);

        await waitFor(() => {
            expect(sendMessage).toHaveBeenCalledTimes(1);
        });
        expect(sendMessage.mock.calls[0]?.[3]).toMatchObject({ background: true, clientMessageId: expect.any(String) });
    });

    it("pauses instead of sending when the reply failed, though the chat's row is back to active a second later", async () => {
        queue("thread-a", "after the reply");
        getThread.mockResolvedValue({ lastRunFailedAt: 1_700_000_000_000, model: "chat/model", status: "active", userId: "user-1" });
        setStream("thread-a", null);

        render(<OffscreenQueueSender />);

        await waitFor(() => {
            expect(usePromptQueueStore.getState().queues["thread-a"]?.paused).toBe(true);
        });
        expect(sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-a"]?.items).toHaveLength(1);
    });

    it("sends a message held for an armed goal as soon as the goal is disarmed", async () => {
        queue("thread-a", "after the reply");
        useGoalComposer.setState({ enabled: true });
        setStream("thread-a", null);

        render(<OffscreenQueueSender />);
        await act(async () => {
            await Promise.resolve();
        });

        expect(sendMessage).not.toHaveBeenCalled();

        act(() => {
            useGoalComposer.setState({ enabled: false });
        });

        await waitFor(() => {
            expect(sendMessage).toHaveBeenCalledTimes(1);
        });
    });

    it("sends a message held for the chat's unsent model pick once the pick is gone", async () => {
        queue("thread-a", "after the reply");
        useModelStore.setState({ selectedModel: "picked/model", selectedModelThreadId: "thread-a", userChangedModel: true });
        setStream("thread-a", null);

        render(<OffscreenQueueSender />);
        await act(async () => {
            await Promise.resolve();
        });

        expect(sendMessage).not.toHaveBeenCalled();

        // Another chat is loaded into the store, which drops the pick.
        act(() => {
            useModelStore.setState({ selectedModel: "chat/model", selectedModelThreadId: "thread-b", userChangedModel: false });
        });

        await waitFor(() => {
            expect(sendMessage).toHaveBeenCalledTimes(1);
        });
    });

    it("does not hold a message for a pick that was already sent: the chat's row names that model", async () => {
        queue("thread-a", "after the reply");
        useModelStore.setState({ selectedModel: "chat/model", selectedModelThreadId: "thread-a", userChangedModel: true });
        setStream("thread-a", null);

        render(<OffscreenQueueSender />);

        await waitFor(() => {
            expect(sendMessage).toHaveBeenCalledTimes(1);
        });
    });

    it("sends a message held for what a split view parked under the chat once that is taken", async () => {
        queue("thread-a", "after the reply");
        parked.state = { model: "parked/model", userChangedMode: false, userChangedModel: true };
        setStream("thread-a", null);

        render(<OffscreenQueueSender />);
        await act(async () => {
            await Promise.resolve();
        });

        expect(sendMessage).not.toHaveBeenCalled();

        act(() => {
            parked.state = undefined;

            for (const listener of parked.listeners) {
                listener();
            }
        });

        await waitFor(() => {
            expect(sendMessage).toHaveBeenCalledTimes(1);
        });
    });

    it("keeps asking a chat whose row stays running between rounds of a goal: each new reply starts the count over", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        queue("thread-a", "after the reply");
        getThread.mockResolvedValue({ model: "chat/model", status: "running", userId: "user-1" });

        const advance = async (ms: number): Promise<void> => {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(ms);
            });
        };

        setStream("thread-a", { streamId: "round-1" });

        const view = render(<OffscreenQueueSender />);

        setStream("thread-a", null);
        view.rerender(<OffscreenQueueSender />);

        // The first round: the first read and its three retries, then the sender leaves it.
        await advance(1600);
        await advance(1600);
        await advance(1600);
        await advance(1600);

        const afterFirstRound = getThread.mock.calls.length;

        expect(afterFirstRound).toBe(4);

        // The second round starts and ends: the count starts over, so the row is asked again.
        setStream("thread-a", { streamId: "round-2" });
        view.rerender(<OffscreenQueueSender />);
        setStream("thread-a", null);
        view.rerender(<OffscreenQueueSender />);
        await advance(1600);
        await advance(1600);

        expect(getThread.mock.calls.length).toBeGreaterThan(afterFirstRound + 1);
        expect(sendMessage).not.toHaveBeenCalled();
    });

    it("does not send in a chat that is not the signed-in person's own, and leaves it until the chat is open", async () => {
        queue("thread-a", "after the reply");
        getThread.mockResolvedValue({ model: "chat/model", status: "active", userId: "someone-else" });
        setStream("thread-a", null);

        const view = render(<OffscreenQueueSender />);

        await waitFor(() => {
            expect(getThread).toHaveBeenCalledTimes(1);
        });
        view.rerender(<OffscreenQueueSender />);
        await act(async () => {
            await Promise.resolve();
        });

        // A lasting hold: the chat is not read again, and it no longer takes one of the watched places.
        expect(getThread).toHaveBeenCalledTimes(1);
        expect(sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-a"]?.items).toHaveLength(1);
    });

    it("does not make a lasting hold of a chat's owner it cannot know: nobody is signed in to the sender", async () => {
        queue("thread-a", "after the reply");
        auth.user = undefined;
        setStream("thread-a", null);

        const view = render(<OffscreenQueueSender />);

        await waitFor(() => {
            expect(getThread).toHaveBeenCalledTimes(1);
        });
        view.rerender(<OffscreenQueueSender />);
        await act(async () => {
            await Promise.resolve();
        });

        // Still watched: the hold is not recorded as lasting, so the chat keeps its place until a person is signed in.
        expect(streams.queried.at(-1)).toStrictEqual(["thread-a"]);
        expect(sendMessage).not.toHaveBeenCalled();
    });

    it("asks a chat again when its own wait is over, though the clock was set back meanwhile", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        queue("thread-a", "after the reply");
        getThread.mockResolvedValue({ model: "chat/model", status: "running", userId: "user-1" });
        setStream("thread-a", null);
        render(<OffscreenQueueSender />);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(10);
        });

        expect(getThread).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.now() - 10 * 60_000);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1600);
        });

        expect(getThread.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it("forgets the chats a lasting hold keeps it from when the session changes", async () => {
        queue("thread-a", "after the reply");
        getThread.mockResolvedValue({ model: "chat/model", runner: "host", status: "active", userId: "user-1" });
        setStream("thread-a", null);

        const view = render(<OffscreenQueueSender />);

        // The hold is found, and the chat leaves the watch.
        await waitFor(() => {
            expect(streams.queried.at(-1)).toStrictEqual([]);
        });
        expect(getThread).toHaveBeenCalledTimes(1);

        // Another account signs in: what held the first one's chat says nothing about this one's.
        session.generation = 2;
        view.rerender(<OffscreenQueueSender />);

        await waitFor(() => {
            expect(getThread).toHaveBeenCalledTimes(2);
        });
    });

    it("keeps one retry timer per chat: a long wait for one chat does not cancel another's short one", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        queue("thread-b", "after the reply");
        queue("thread-a", "after the reply");
        getThread.mockImplementation(async (_reference: unknown, arguments_: { threadId: string }) => {
            if (arguments_.threadId === "thread-a") {
                throw new Error("socket closed");
            }

            return { model: "chat/model", status: "running", userId: "user-1" };
        });
        setStream("thread-b", null);
        setStream("thread-a", null);
        render(<OffscreenQueueSender />);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1600);
        });

        // Chat B was asked again after its own 1.5 s, though chat A had asked for a longer wait after it.
        const askedFor = (id: string): number => getThread.mock.calls.filter(([, arguments_]) => (arguments_ as { threadId: string }).threadId === id).length;

        expect(askedFor("thread-b")).toBeGreaterThanOrEqual(2);
        expect(askedFor("thread-a")).toBe(1);
    });

    it("keeps a reply that is only waiting (a rate limit pauses it, it does not end it) from sending", async () => {
        queue("thread-a", "after the reply");
        setStream("thread-a", { pause: { kind: "rate-limit" }, streamId: "s1" });

        render(<OffscreenQueueSender />);
        await act(async () => {
            await Promise.resolve();
        });

        expect(sendMessage).not.toHaveBeenCalled();
    });

    it("sends nothing for a chat whose composer is mounted: that composer runs its queue", async () => {
        queue("thread-a", "after the reply");

        const unregister = registerQueueRunner("thread-a");

        setStream("thread-a", null);
        render(<OffscreenQueueSender />);
        await act(async () => {
            await Promise.resolve();
        });

        expect(sendMessage).not.toHaveBeenCalled();
        expect(streams.queried.every((ids) => !ids.includes("thread-a"))).toBe(true);
        unregister();
    });

    it("sends nothing for a queue from an earlier visit", async () => {
        queue("thread-a", "queued before a reload", { thisVisit: false });
        setStream("thread-a", null);

        render(<OffscreenQueueSender />);
        await act(async () => {
            await Promise.resolve();
        });

        expect(sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-a"]?.items).toHaveLength(1);
    });

    it("watches at most three chats at a time, oldest queue first", () => {
        for (const id of ["thread-1", "thread-2", "thread-3", "thread-4"]) {
            queue(id, `queued in ${id}`);
            setStream(id, { streamId: id });
        }

        render(<OffscreenQueueSender />);

        expect(streams.queried.at(-1)).toStrictEqual(["thread-1", "thread-2", "thread-3"]);
    });

    it("pauses a queue whose send did not start, with the message back at its head", async () => {
        queue("thread-a", "after the reply");
        // The first answer after the watch began says there is no reply: it ended while the person was leaving.
        setStream("thread-a", null);
        sendMessage.mockResolvedValue({ failure: "no connection", refused: false, started: false });

        render(<OffscreenQueueSender />);

        await waitFor(() => {
            expect(usePromptQueueStore.getState().queues["thread-a"]?.paused).toBe(true);
        });
        expect(usePromptQueueStore.getState().queues["thread-a"]?.items.map((item) => item.text)).toStrictEqual(["after the reply"]);
    });
});
