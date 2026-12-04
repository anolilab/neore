// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, renderHook, waitFor } from "@testing-library/react";
import type { FC, ReactNode } from "react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSplitLayoutStore } from "./split-layout-store";
import { TabThreadReaders, useTabInfo } from "./tab-info";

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
    return { listed: [] as Record<string, unknown>[], reads: {} as Record<string, unknown> };
});

vi.mock("@/features/chat/core/hooks/use-all-threads-data", () => {
    return {
        default: () => {
            return { hasMore: false, lunora: harness.listed };
        },
    };
});

vi.mock("@/features/chat/sharing/use-thread-shard", () => {
    return { useThreadShard: () => true };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    functions: {
                        getThread: {
                            queryOptions: (args: { threadId: string }) => {
                                return { queryFn: async () => harness.reads[args.threadId] ?? null, queryKey: ["getThread", args.threadId] };
                            },
                        },
                    },
                },
            };
        },
    };
});

const Wrapper: FC<{ children: ReactNode }> = ({ children }) => {
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));

    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

const open = (...ids: string[]) =>
    useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 0, tabs: ids }], sizes: {} }, tabThreads: {}, titles: {} });

describe("tab info", () => {
    beforeEach(() => {
        harness.listed = [];
        harness.reads = {};
    });

    afterEach(() => {
        cleanup();
    });

    it("takes the title and status of a chat the sidebar lists", () => {
        harness.listed = [{ _id: "a", status: "running", title: "Plan the launch" }];
        open("a");

        const { result } = renderHook(() => useTabInfo(), { wrapper: Wrapper });

        expect(result.current.a).toEqual({ status: "running", suffix: undefined, title: "Plan the launch" });
    });

    it("reads a chat the sidebar does not list, then shows its title and status", async () => {
        harness.reads = { b: { awaitingInput: "question", status: "active", title: "Shared plan" } };
        open("b");

        const { result } = renderHook(() => useTabInfo(), {
            wrapper: ({ children }) => (
                <Wrapper>
                    <TabThreadReaders />
                    {children}
                </Wrapper>
            ),
        });

        expect(result.current.b?.title).toBe("Chat");
        await waitFor(() => expect(result.current.b).toEqual({ status: "question", suffix: undefined, title: "Shared plan" }));
    });

    it("shows the placeholder for a locked chat, never its title", async () => {
        harness.reads = { c: { lockedAt: 5, status: "active", title: "Secret plans" } };
        open("c");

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

    it("prunes a tab whose chat no longer exists, except the chat in the address", async () => {
        harness.reads = {};
        open("d", "e");
        vi.spyOn(useSplitLayoutStore.persist, "hasHydrated").mockReturnValue(true);

        render(<TabThreadReaders routeThreadId="e" />, { wrapper: Wrapper });

        await waitFor(() => expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toEqual(["e"]));
    });
});
