// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { discardOptions, mutationFn, saveOptions } = vi.hoisted(() => {
    return {
        // Records the options the discard asks Lunora for.
        discardOptions: vi.fn(),
        mutationFn: vi.fn(async () => {
            return { commentId: "c1", revision: 1, status: "ok" };
        }),
        // Records the options the line-comment save asks Lunora for.
        saveOptions: vi.fn(),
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
                        discardReviewDraft: {
                            mutationOptions: (...args: unknown[]) => {
                                discardOptions(...args);

                                return options();
                            },
                        },
                        getReviewDraft: { queryOptions: vi.fn() },
                        saveDraftComment: {
                            mutationOptions: (...args: unknown[]) => {
                                saveOptions(...args);

                                return options();
                            },
                        },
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

    it("asks Lunora not to queue the write, so an offline save fails at once and the composer is editable again", () => {
        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => useDraftMutations(), { wrapper });

        expect(saveOptions).toHaveBeenCalledWith(undefined, { onlineOnly: true });
    });

    it("sends a discard through the reconnect replay barrier, so it runs after a save a reload restored", () => {
        const client = new QueryClient();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

        renderHook(() => useDraftMutations(), { wrapper });

        expect(discardOptions).toHaveBeenCalled();
        expect(discardOptions.mock.calls.every((call) => call[1] === undefined)).toBe(true);
    });
});
