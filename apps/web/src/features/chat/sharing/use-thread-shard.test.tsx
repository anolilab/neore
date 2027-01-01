// @vitest-environment jsdom

import { isThreadShardKnown, resetShardRegistry } from "@neore/client-runtime";
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { useCRPC } from "@/lib/lunora/crpc";

import { hasShardLookupFailed, isListedThread, useRetryShardLookup, useThreadShardState } from "./use-thread-shard";

vi.mock("@/lib/lunora/crpc", () => {
    return { useCRPC: vi.fn() };
});

const listKey = ["lunora", "chat_composite:getThreadListData", '{"paginationOpts":{"cursor":null,"numItems":50}}', null];

const cachedList = (data: unknown): QueryClient => {
    const queryClient = new QueryClient();

    queryClient.setQueryData(listKey, data);

    return queryClient;
};

describe(isListedThread, () => {
    it("finds a thread in the cached list's threads", () => {
        expect(isListedThread(cachedList({ threads: { page: [{ _id: "t1" }] } }), "t1")).toBe(true);
    });

    it("finds a temporary chat, which the list keeps apart from the threads", () => {
        expect(isListedThread(cachedList({ temporaryThreads: { page: [{ _id: "temp" }] }, threads: { page: [{ _id: "t1" }] } }), "temp")).toBe(true);
    });

    it("does not find a thread the list does not hold", () => {
        expect(isListedThread(cachedList({ threads: { page: [{ _id: "t1" }] } }), "shared")).toBe(false);
        expect(isListedThread(new QueryClient(), "t1")).toBe(false);
    });
});

describe("a failed owner-shard lookup", () => {
    const failing = (): void => {
        vi.mocked(useCRPC).mockReturnValue({
            chat: {
                sharing: {
                    resolveThreadShard: {
                        queryOptions: (args: unknown) =>
                            args === skipToken
                                ? { queryFn: skipToken, queryKey: ["resolve", "skipped"] }
                                : {
                                      queryFn: async () => {
                                          throw new Error("offline");
                                      },
                                      queryKey: ["resolve", args],
                                  },
                    },
                },
            },
        } as never);
    };

    const Wrapper = ({ children }: { children: ReactNode }) => {
        const [client] = useState(() => new QueryClient());

        return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    };

    it("stays failed across re-renders, which skip the query once the shard is settled as own, and for a second reader", async () => {
        failing();

        const { rerender, result } = renderHook(() => useThreadShardState("lookup-failed-chat"), { wrapper: Wrapper });

        await waitFor(() => expect(result.current.failed).toBe(true));
        rerender();
        rerender();

        expect(result.current.failed).toBe(true);
        expect(hasShardLookupFailed("lookup-failed-chat")).toBe(true);

        const { result: secondResult } = renderHook(() => useThreadShardState("lookup-failed-chat"), { wrapper: Wrapper });

        expect(secondResult.current).toEqual({ failed: true, ready: true });
    });

    it("is forgotten once a retry of the lookup answers, and a later not-found can be believed", async () => {
        failing();

        const { result } = renderHook(() => useThreadShardState("retry-chat"), { wrapper: Wrapper });

        await waitFor(() => expect(result.current.failed).toBe(true));

        vi.mocked(useCRPC).mockReturnValue({
            chat: {
                sharing: {
                    resolveThreadShard: {
                        queryOptions: (args: unknown) => {
                            return { queryFn: async () => "owner-1", queryKey: ["resolve-again", args] };
                        },
                    },
                },
            },
        } as never);

        const { result: retry } = renderHook(() => useRetryShardLookup("retry-chat"), { wrapper: Wrapper });

        await expect(retry.current()).resolves.toBe(true);
        expect(hasShardLookupFailed("retry-chat")).toBe(false);
    });

    it("drops a retry that resolves after an account switch, so it never refills the next account's registry", async () => {
        failing();

        const { result } = renderHook(() => useThreadShardState("late-chat"), { wrapper: Wrapper });

        await waitFor(() => expect(result.current.failed).toBe(true));

        let answer: (owner: string) => void = () => {};

        vi.mocked(useCRPC).mockReturnValue({
            chat: {
                sharing: {
                    resolveThreadShard: {
                        queryOptions: (args: unknown) => {
                            return {
                                queryFn: () =>
                                    // `Promise.withResolvers` is not in this project's lib.
                                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
                                    new Promise<string>((resolve) => {
                                        answer = resolve;
                                    }),
                                queryKey: ["resolve-late", args],
                            };
                        },
                    },
                },
            },
        } as never);

        const { result: retry } = renderHook(() => useRetryShardLookup("late-chat"), { wrapper: Wrapper });
        const pending = retry.current();

        // The account changes while the lookup is on its way, and the registry is reset for the next one.
        resetShardRegistry();
        await waitFor(() => expect(typeof answer).toBe("function"));
        answer("old-account-owner");

        await expect(pending).resolves.toBe(false);
        expect(isThreadShardKnown("late-chat")).toBe(false);
    });

    it("makes the next account run its own lookup instead of reusing the answer cached for the one before", async () => {
        let calls = 0;
        const client = new QueryClient();
        const Shared = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

        vi.mocked(useCRPC).mockReturnValue({
            chat: {
                sharing: {
                    resolveThreadShard: {
                        queryOptions: (args: unknown) => {
                            return {
                                queryFn: async () => {
                                    calls += 1;

                                    return calls === 1 ? "old-account-owner" : "new-account-owner";
                                },
                                queryKey: ["resolve-shared", args],
                            };
                        },
                    },
                },
            },
        } as never);

        const { result: oldResult, unmount } = renderHook(() => useThreadShardState("shared-after-switch"), { wrapper: Shared });

        await waitFor(() => expect(oldResult.current.ready).toBe(true));
        expect(calls).toBe(1);
        unmount();

        // The account changes: the registry is reset, and the same chat is asked about again.
        resetShardRegistry();

        const { result: nextResult } = renderHook(() => useThreadShardState("shared-after-switch"), { wrapper: Shared });

        await waitFor(() => expect(calls).toBe(2));
        await waitFor(() => expect(nextResult.current.ready).toBe(true));
    });
});
