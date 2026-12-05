// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import type { FC, ReactNode } from "react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSplitLayoutStore } from "./split-layout-store";
import { ActiveTabSync, busyTabsOf, LockedTabSync, TabThreadReaders, useTabInfo } from "./tab-info";

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

const harness = vi.hoisted(() => {
    return {
        chatThread: { thread: undefined as unknown, threadId: "b" },
        auth: { isAuthenticated: true, isLoading: false },
        listed: [] as Record<string, unknown>[],
        temporary: [] as Record<string, unknown>[],
        loaded: true,
        client: undefined as QueryClient | undefined,
        failReads: false,
        retried: 0,
        sharedChat: false,
        retry: (async () => false) as () => Promise<boolean>,
        retrySucceeds: false,
        readsAfterRetry: {} as Record<string, unknown>,
        fetched: [] as string[],
        queryArgs: [] as unknown[],
        reads: {} as Record<string, unknown>,
        shardFailed: false,
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return { useChatThread: () => harness.chatThread };
});

vi.mock("@/features/chat/core/hooks/use-all-threads-data", () => {
    return {
        default: () => {
            return { hasMore: false, isLoaded: harness.loaded, lunora: harness.listed, temporary: harness.temporary };
        },
    };
});

vi.mock("@/features/chat/sharing/use-thread-shard", () => {
    return {
        useRetryShardLookup: () => harness.retry,
        useThreadShardState: () => {
            return { failed: harness.shardFailed, ready: true };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useLunoraAuth: () => harness.auth,
        useCRPC: () => {
            return {
                chat: {
                    functions: {
                        getThread: {
                            queryOptions: (args: { threadId: string }, options?: unknown) => {
                                harness.queryArgs.push(options);

                                // The owner's shard is part of the key once it is registered, as it is in the real options; a shared chat is
                                // not found on the own shard.
                                const isOnOwnerShard = harness.retried > 0 && harness.retrySucceeds;

                                return {
                                    queryFn: async () => {
                                        harness.fetched.push(args.threadId);

                                        if (harness.failReads) {
                                            throw new Error("offline");
                                        }

                                        return harness.sharedChat && !isOnOwnerShard ? null : (harness.reads[args.threadId] ?? null);
                                    },
                                    queryKey: isOnOwnerShard ? ["getThread", args.threadId, "owner"] : ["getThread", args.threadId],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

/** Lets everything already queued run, without a timer. */
const settle = (): Promise<void> =>
    act(async () => {
        await Promise.resolve();
    });

const Wrapper: FC<{ children: ReactNode }> = ({ children }) => {
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));

    useEffect(() => {
        harness.client = client;
    }, [client]);

    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

const open = (...ids: string[]) =>
    useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 0, tabs: ids }], sizes: {} }, tabThreads: {}, titles: {} });

describe("tab info", () => {
    beforeEach(() => {
        harness.auth = { isAuthenticated: true, isLoading: false };
        harness.listed = [];
        harness.loaded = true;
        harness.reads = {};
        harness.shardFailed = false;
        harness.fetched = [];
        harness.failReads = false;
        harness.retried = 0;
        harness.client = undefined;
        harness.temporary = [];
        harness.sharedChat = false;
        // What a successful retry of the owner lookup does: the shard is registered, and the chat is found there.
        harness.retry = async () => {
            harness.retried += 1;
            harness.shardFailed = !harness.retrySucceeds;

            if (harness.retrySucceeds) {
                harness.reads = harness.readsAfterRetry;
            }

            return harness.retrySucceeds;
        };
        harness.retrySucceeds = false;
    });

    afterEach(() => {
        cleanup();
    });

    it("takes the title and status of a chat the sidebar lists", () => {
        harness.listed = [{ _id: "a", status: "running", title: "Plan the launch" }];
        open("a");

        const { result } = renderHook(() => useTabInfo(), { wrapper: Wrapper });

        expect(result.current.a).toEqual({ isListed: true, status: "running", suffix: undefined, title: "Plan the launch" });
    });

    it("reads a chat the sidebar does not list, then shows its title and status", async () => {
        harness.reads = { b: { awaitingInput: "question", status: "active", title: "Shared plan" } };
        open("shown", "b");

        const { result } = renderHook(() => useTabInfo(), {
            wrapper: ({ children }) => (
                <Wrapper>
                    <TabThreadReaders />
                    {children}
                </Wrapper>
            ),
        });

        expect(result.current.b?.title).toBe("Chat");
        await waitFor(() => expect(result.current.b).toEqual({ isListed: false, status: "question", suffix: undefined, title: "Shared plan" }));
    });

    it("reads an unlisted chat one-shot, not through a live subscription slot", async () => {
        harness.reads = { b: { status: "active", title: "Shared plan" } };
        harness.queryArgs = [];
        open("shown", "b");

        renderHook(() => useTabInfo(), {
            wrapper: ({ children }) => (
                <Wrapper>
                    <TabThreadReaders />
                    {children}
                </Wrapper>
            ),
        });

        await waitFor(() => expect(harness.queryArgs.length).toBeGreaterThan(0));
        expect(harness.queryArgs.every((options) => (options as { live?: boolean }).live === false)).toBe(true);
    });

    it("leaves a chat that is observed live alone: a pane's active chat and the chat in the address", async () => {
        harness.reads = { b: { title: "B" }, c: { title: "C" }, d: { title: "D" } };
        open("shown", "b", "c", "d");

        render(<TabThreadReaders routeThreadId="b" />, { wrapper: Wrapper });

        // Only c and d are read; a one-shot read of the active chat or the routed one would switch off their live subscription.
        await waitFor(() => expect(harness.fetched.toSorted((a, b) => a.localeCompare(b))).toEqual(["c", "d"]));
        expect(harness.queryArgs.every((options) => (options as { live?: boolean }).live === false)).toBe(true);
    });

    it("follows the mounted chat once a background tab is shown: its title and status change live", () => {
        harness.chatThread = { thread: { status: "active", title: "Read in the background" }, threadId: "b" };
        useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 1, tabs: ["a", "b"] }], sizes: {} }, tabThreads: {}, titles: {} });
        useSplitLayoutStore.getState().setTabThread("b", { status: "active", title: "Read in the background" });

        const { result, rerender } = renderHook(() => useTabInfo(), {
            wrapper: ({ children }) => (
                <Wrapper>
                    <ActiveTabSync />
                    {children}
                </Wrapper>
            ),
        });

        expect(result.current.b).toMatchObject({ title: "Read in the background" });

        harness.chatThread = { thread: { awaitingInput: "question", status: "running", title: "Renamed while open" }, threadId: "b" };
        rerender();

        expect(result.current.b).toMatchObject({ status: "running", title: "Renamed while open" });

        harness.chatThread = { thread: { awaitingInput: "question", status: "active", title: "Renamed while open" }, threadId: "b" };
        rerender();

        expect(result.current.b?.status).toBe("question");
    });

    it("shows the placeholder for an open chat that gets locked, though its title was known a moment before", () => {
        harness.chatThread = { thread: { status: "active", title: "Secret plans" }, threadId: "b" };
        useSplitLayoutStore.setState({
            layout: { focus: 0, panes: [{ active: 1, tabs: ["a", "b"] }], sizes: {} },
            tabThreads: {},
            titles: { b: "Secret plans" },
        });

        const { result, rerender } = renderHook(() => useTabInfo(), {
            wrapper: ({ children }) => (
                <Wrapper>
                    <ActiveTabSync />
                    {children}
                </Wrapper>
            ),
        });

        expect(result.current.b?.title).toBe("Secret plans");

        // The gate now refuses the chat: its provider (and the sync inside it) is gone, and the gate files the lock instead.
        render(<LockedTabSync threadId="b" />, { wrapper: Wrapper });
        rerender();

        expect(result.current.b?.title).toBe("Locked chat");
    });

    it("reads under a key of its own, so a live observer of the chat's key is never opted out", async () => {
        harness.reads = { b: { status: "active", title: "Shared plan" } };
        open("shown", "b");

        render(<TabThreadReaders />, { wrapper: Wrapper });

        await waitFor(() => expect(harness.fetched).toEqual(["b"]));

        const cache = (harness.client as QueryClient).getQueryCache();

        expect(cache.find({ exact: true, queryKey: ["getThread", "b"] })).toBeUndefined();
        expect(cache.find({ exact: true, queryKey: ["getThread", "b", "tab-reader"] })).toBeDefined();
    });

    it("keeps the title but drops the status when a poll fails after an earlier success", async () => {
        harness.reads = { b: { awaitingInput: "question", status: "running", title: "Shared plan" } };
        open("shown", "b");

        const { result } = renderHook(() => useTabInfo(), {
            wrapper: ({ children }) => (
                <Wrapper>
                    <TabThreadReaders />
                    {children}
                </Wrapper>
            ),
        });

        await waitFor(() => expect(result.current.b?.status).toBe("running"));

        harness.failReads = true;
        await act(async () => {
            await (harness.client as QueryClient).invalidateQueries();
        });

        await waitFor(() => expect(result.current.b?.status).toBeUndefined());
        expect(result.current.b?.title).toBe("Shared plan");
        // A failed poll is not a deleted chat.
        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toEqual(["shown", "b"]);
    });

    it("names a shared tab once a retry of the owner lookup succeeds, by rebuilding the read on the owner's shard", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });

        try {
            // Before the owner is known the read goes to the own shard, where the shared chat is not found.
            harness.shardFailed = true;
            harness.sharedChat = true;
            harness.reads = {};
            open("shown", "b");

            const { result } = renderHook(() => useTabInfo(), {
                wrapper: ({ children }) => (
                    <Wrapper>
                        <TabThreadReaders />
                        {children}
                    </Wrapper>
                ),
            });

            await waitFor(() => expect(harness.fetched).toEqual(["b"]));
            expect(result.current.b?.title).toBe("Chat");

            // The owner is found: the chat is there on its shard.
            harness.retrySucceeds = true;
            harness.readsAfterRetry = { b: { status: "running", title: "Shared plan" } };
            await act(async () => {
                await vi.advanceTimersByTimeAsync(30_000);
            });

            await waitFor(() => expect(result.current.b).toMatchObject({ status: "running", title: "Shared plan" }));
            expect(harness.retried).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("carries what a pane saw into the tab's background read, so a remount starts from the newest data", async () => {
        harness.chatThread = { thread: { status: "running", title: "Renamed while open" }, threadId: "b" };
        useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 1, tabs: ["a", "b"] }], sizes: {} }, tabThreads: {}, titles: {} });

        const { rerender } = renderHook(() => useTabInfo(), {
            wrapper: ({ children }) => (
                <Wrapper>
                    <ActiveTabSync />
                    {children}
                </Wrapper>
            ),
        });

        await waitFor(() => expect(harness.client).toBeDefined());

        const cache = harness.client as QueryClient;

        cache.setQueryData(["getThread", "b", "tab-reader"], { status: "active", title: "Read before it was shown" });
        harness.chatThread = { thread: { status: "finish", title: "Renamed while open, then done" }, threadId: "b" };
        rerender();

        await waitFor(() =>
            expect(cache.getQueryData(["getThread", "b", "tab-reader"])).toMatchObject({
                status: "finish",
                title: "Renamed while open, then done",
            }),
        );
    });

    it("treats a temporary chat as listed: its title and status come from the sidebar, and it is not read", async () => {
        harness.temporary = [{ _id: "temp", status: "active", title: "A temporary chat" }];
        open("shown", "temp");

        const { result } = renderHook(() => useTabInfo(), {
            wrapper: ({ children }) => (
                <Wrapper>
                    <TabThreadReaders />
                    {children}
                </Wrapper>
            ),
        });

        await settle();

        expect(result.current.temp).toMatchObject({ isListed: true, title: "A temporary chat" });
        expect(harness.fetched).toEqual([]);
    });

    it("schedules no further lookup once the reader is gone, even if an attempt was still on its way", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });

        try {
            harness.shardFailed = true;
            harness.sharedChat = true;
            open("shown", "b");

            // The first attempt is awaited by hand: the reader is unmounted while it is on its way.
            let finishAttempt: (resolved: boolean) => void = () => {};

            harness.retry = () => {
                harness.retried += 1;

                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's lib
                return new Promise<boolean>((resolve) => {
                    finishAttempt = resolve;
                });
            };

            const { unmount } = render(<TabThreadReaders />, { wrapper: Wrapper });

            await act(async () => {
                await vi.advanceTimersByTimeAsync(30_000);
            });
            expect(harness.retried).toBe(1);

            unmount();
            await act(async () => {
                finishAttempt(false);
                await vi.advanceTimersByTimeAsync(10 * 60_000);
            });

            expect(harness.retried).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("counts a chat as busy unless the thread list knows it is idle", () => {
        const info = {
            a: { isListed: true, title: "Listed and idle" },
            b: { isListed: true, status: "running" as const, title: "Listed and running" },
            c: { title: "Off the sidebar, status unknown" },
            d: { isListed: true, title: "Listed with a draft" },
        };

        expect(busyTabsOf(info, (id) => id === "d")).toEqual({ b: "Listed and running", c: "Off the sidebar, status unknown", d: "Listed with a draft" });
    });

    it("shows the placeholder for a locked chat, never its title", async () => {
        harness.reads = { c: { lockedAt: 5, status: "active", title: "Secret plans" } };
        open("shown", "c");

        const { result } = renderHook(() => useTabInfo(), {
            wrapper: ({ children }) => (
                <Wrapper>
                    <TabThreadReaders />
                    {children}
                </Wrapper>
            ),
        });

        await waitFor(() => expect(useSplitLayoutStore.getState().tabThreads.c).toBeDefined());
        expect(result.current.c?.title).toBe("Locked chat");
    });

    it("shows a rename made in the sidebar over the title a pane reported before it unmounted", () => {
        harness.listed = [{ _id: "a", title: "Old name" }];
        open("a");
        useSplitLayoutStore.getState().setTitle("a", "Old name");

        const { result, rerender } = renderHook(() => useTabInfo(), { wrapper: Wrapper });

        expect(result.current.a?.title).toBe("Old name");

        harness.listed = [{ _id: "a", title: "New name" }];
        rerender();

        expect(result.current.a?.title).toBe("New name");
    });

    it("uses what a pane reported only for a chat nothing else knows", () => {
        open("a");
        useSplitLayoutStore.getState().setTitle("a", "From the pane");

        const { result } = renderHook(() => useTabInfo(), { wrapper: Wrapper });

        expect(result.current.a?.title).toBe("From the pane");

        useSplitLayoutStore.getState().clearTitle("a");
        const { result: after } = renderHook(() => useTabInfo(), { wrapper: Wrapper });

        expect(after.current.a?.title).toBe("Chat");
    });

    it("tells two tabs apart by the resolved titles", () => {
        harness.listed = [
            { _id: "aaaa", title: "Same" },
            { _id: "bbbb", title: "Same" },
        ];
        open("aaaa", "bbbb");

        const { result } = renderHook(() => useTabInfo(), { wrapper: Wrapper });

        expect(result.current.aaaa?.suffix).toBe("#aaaa");
        expect(result.current.bbbb?.suffix).toBe("#bbbb");
    });

    it("prunes nothing on a cold load: no read before the session and the list are in", async () => {
        harness.reads = {};
        open("d", "e");
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);

        harness.auth = { isAuthenticated: false, isLoading: true };
        const { rerender } = render(<TabThreadReaders />, { wrapper: Wrapper });

        await settle();
        expect(harness.fetched).toEqual([]);
        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toEqual(["d", "e"]);

        harness.auth = { isAuthenticated: true, isLoading: false };
        harness.loaded = false;
        rerender(<TabThreadReaders />);

        await settle();
        expect(harness.fetched).toEqual([]);
        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toEqual(["d", "e"]);
    });

    it("keeps a shared chat's tab when the shard lookup failed, since the read went to the wrong shard", async () => {
        harness.reads = {};
        harness.shardFailed = true;
        open("shown", "d", "e");
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);

        render(<TabThreadReaders />, { wrapper: Wrapper });

        // Both reads have answered null: the only thing left to see is whether either tab was pruned.
        await waitFor(() => expect(harness.fetched.toSorted((a, b) => a.localeCompare(b))).toEqual(["d", "e"]));
        await settle();
        expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toEqual(["shown", "d", "e"]);
    });

    it("prunes a background tab whose chat no longer exists", async () => {
        harness.reads = {};
        open("shown", "d", "e");
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);

        render(<TabThreadReaders />, { wrapper: Wrapper });

        await waitFor(() => expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toEqual(["shown"]));
    });
});
