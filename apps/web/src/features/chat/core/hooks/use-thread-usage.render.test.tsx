// @vitest-environment jsdom

/** The meter's total: the first page's usage, the older rows' on top, and nothing left over of a chat that shrank to one page. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { FC, PropsWithChildren } from "react";
import { describe, expect, it, vi } from "vitest";

const tokens = (totalTokens: number) => {
    return { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens };
};

const harness = vi.hoisted(() => {
    return { composite: undefined as unknown, usage: vi.fn() };
});

vi.mock("@neore/backend/api", () => {
    return { api: { agent: { threads: { getThreadUsage: "getThreadUsage" } } } };
});

vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");
    const options = (name: string, read: () => unknown) => (args: unknown) =>
        args === skipToken ? { queryFn: skipToken, queryKey: [name, "skipped"] } : { queryFn: async () => read(), queryKey: ["lunora", name, args] };

    return {
        useCRPC: () => {
            return {
                agent: { threads: { getThreadUsage: { queryOptions: options("usage", () => undefined) } } },
                chat: { composite: { getThreadWithData: { queryOptions: options("composite", () => harness.composite) } } },
            };
        },
        useLunora: () => {
            return { query: harness.usage };
        },
        useLunoraAuth: () => {
            return { isAuthenticated: true, isLoading: false };
        },
    };
});

const { default: useThreadUsage } = await import("./use-thread-usage");

describe(useThreadUsage, () => {
    it("adds the older rows, and drops them once the chat fits its first page", async () => {
        harness.composite = { messages: { continueCursor: "c1", isDone: false }, usage: tokens(10) };
        harness.usage.mockResolvedValue({ ...tokens(90), continueCursor: null, isDone: true, newestMessageId: "m9", reachedCounted: false });

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const wrapper: FC<PropsWithChildren> = ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
        const { result } = renderHook(() => useThreadUsage("thread-1"), { wrapper });

        await waitFor(() => {
            expect(result.current?.totalTokens).toBe(100);
        });

        harness.composite = { messages: { continueCursor: null, isDone: true }, usage: tokens(7) };
        await queryClient.invalidateQueries({ queryKey: ["lunora", "composite"] });

        await waitFor(() => {
            expect(result.current?.totalTokens).toBe(7);
        });
    });
});
