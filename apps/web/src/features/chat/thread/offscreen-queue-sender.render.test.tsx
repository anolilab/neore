// @vitest-environment jsdom

import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { registerQueueRunner } from "@/features/chat/core/stores/queue-runner-registry";
import { forgetThisVisit } from "@/features/chat/core/stores/this-visit-queue";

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
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-1" } }, refetch: vi.fn() };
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
vi.mock("@/features/chat/split/composer-drafts", () => {
    return { draftGeneration: () => 1, peekParkedModelState: () => undefined };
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
        getThread.mockResolvedValue({ model: "chat/model", status: "active" });
        usePromptQueueStore.setState({ offlineHolds: {}, queues: {} });
        forgetThisVisit();
    });

    afterEach(() => {
        vi.restoreAllMocks();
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
        getThread.mockResolvedValue({ lastRunFailedAt: 1_700_000_000_000, model: "chat/model", status: "active" });
        setStream("thread-a", null);

        render(<OffscreenQueueSender />);

        await waitFor(() => {
            expect(usePromptQueueStore.getState().queues["thread-a"]?.paused).toBe(true);
        });
        expect(sendMessage).not.toHaveBeenCalled();
        expect(usePromptQueueStore.getState().queues["thread-a"]?.items).toHaveLength(1);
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
