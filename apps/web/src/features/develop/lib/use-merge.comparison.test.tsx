// @vitest-environment jsdom
/** The merge status belongs to one comparison: after a push the earlier answer is a placeholder until the host gives the new one. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

const { read } = vi.hoisted(() => {
    return { read: vi.fn() };
});

vi.mock("@neore/backend/api", () => {
    return { api: { source_control: { merge_functions: { getMergeStatus: "getMergeStatus" } } } };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        createLunoraActionQueryOptions: () => {
            return { queryFn: read };
        },
        useAction: vi.fn(),
        useLunora: vi.fn(),
    };
});
vi.mock("./use-develop", () => {
    return { DEVELOP_QUERY_ROOT: "develop", READ: { retry: false }, useDevelopUser: () => "user" };
});

const { useMergeStatus } = await import("./use-merge");

const comparison = { baseBranch: "main", baseSha: "base", headSha: "one" };

describe("useMergeStatus", () => {
    it("never answers for a new head, or for another pull request, with what it read before", async () => {
        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        read.mockResolvedValueOnce({ state: "clean", status: "ok" });

        const view = renderHook(({ headSha, number }) => useMergeStatus({ number, repository: "octo/hello" }, { ...comparison, headSha }, true), {
            initialProps: { headSha: "one", number: 7 },
            wrapper,
        });

        await waitFor(() => expect(view.result.current).toMatchObject({ data: { state: "clean" }, isPlaceholderData: false }));

        read.mockResolvedValue({ state: "conflicting", status: "ok" });
        view.rerender({ headSha: "two", number: 7 });

        expect(view.result.current.isPlaceholderData).toBe(true);

        await waitFor(() => expect(view.result.current).toMatchObject({ data: { state: "conflicting" }, isPlaceholderData: false }));

        view.rerender({ headSha: "one", number: 8 });

        expect(view.result.current.data).toBeUndefined();
    });
});
