// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mutationFn } = vi.hoisted(() => {
    return {
        mutationFn: vi.fn(async () => {
            return { commentId: "c1", revision: 1, status: "ok" };
        }),
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const options = () => {
        return { mutationFn };
    };

    return {
        useAction: () => vi.fn(),
        useCRPC: () => {
            return {
                source_control: {
                    review_drafts: {
                        deleteDraftComment: { mutationOptions: options },
                        discardReviewDraft: { mutationOptions: options },
                        getReviewDraft: { queryOptions: vi.fn() },
                        saveDraftComment: { mutationOptions: options },
                        setDraftReview: { mutationOptions: options },
                    },
                },
            };
        },
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { source_control: { review_functions: {} } } };
});

vi.mock("./session-live", () => {
    return { isSessionAccount: () => true, isSessionUnder: () => true };
});

vi.mock("./use-develop", () => {
    return { DEVELOP_QUERY_ROOT: "develop", useDevelopUser: () => "user" };
});

const { useDraftMutations } = await import("./use-review");

describe("a line comment save while the browser is offline", () => {
    afterEach(() => {
        onlineManager.setOnline(true);
        mutationFn.mockClear();
    });

    it("is not paused to be replayed on reconnect, where the comparison it was written against can have moved on", async () => {
        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => useDraftMutations(), { wrapper });

        onlineManager.setOnline(false);
        await result.current.saveComment.mutateAsync({
            body: "x",
            commitId: "a",
            line: 1,
            number: 1,
            path: "a.ts",
            repository: "o/r",
            side: "old",
            startLine: null,
        } as never);

        expect(mutationFn).toHaveBeenCalledTimes(1);
    });
});
