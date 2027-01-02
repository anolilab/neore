// @vitest-environment jsdom
/** A verdict or a merge moves a pull request between the lists: each of them marks the queue's reads as old. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

const { answer } = vi.hoisted(() => {
    return { answer: vi.fn() };
});

vi.mock("@neore/backend/api", () => {
    const actions = new Proxy({}, { get: (_target, name) => String(name) });

    return { api: { source_control: { merge_functions: actions, review_functions: actions, stack_merge_functions: actions } } };
});
vi.mock("@neore/client-runtime", () => {
    return { isValidationRefusal: () => false, LIVE_META_KEY: "live" };
});
vi.mock("@/lib/lunora/crpc", () => {
    return { createLunoraActionQueryOptions: vi.fn(), useAction: () => answer, useCRPC: vi.fn(), useLunora: vi.fn() };
});
vi.mock("./session-live", () => {
    return { isSessionAccount: () => true, isSessionUnder: () => true };
});
vi.mock("./use-develop", () => {
    return { DEVELOP_QUERY_ROOT: "develop", READ: { retry: false }, useDevelopUser: () => "u" };
});

const { useChecksAndMergeActions, useStackMergeActions } = await import("./use-merge");
const { useReviewActions } = await import("./use-review");

const address = { number: 7, repository: "octo/hello" };
const expected = { baseBranch: "main", baseSha: "base", headSha: "head" };
const LISTS = ["develop", "u", "inbox", "needsMyReview", null];
const FACTS = ["develop", "u", "queue-facts", "mine", null];

const setup = <T,>(use: () => T) => {
    const client = new QueryClient();

    client.setQueryData(LISTS, { pages: [] });
    client.setQueryData(FACTS, []);

    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);

    return { client, view: renderHook(use, { wrapper }) };
};

const marked = (client: QueryClient) => [LISTS, FACTS].map((key) => client.getQueryState(key)?.isInvalidated);

describe("what marks the queue's reads as old", () => {
    it("an approval", async () => {
        answer.mockResolvedValue({ status: "ok" });

        const { client, view } = setup(() => useReviewActions(address));

        await act(async () => {
            await view.result.current.approve.mutateAsync({ confirmedBy: "u", expected, grant: 1 });
        });

        expect(marked(client)).toEqual([true, true]);
    });

    it("a submitted review, which is also a request for changes", async () => {
        answer.mockResolvedValue({ status: "ok" });

        const { client, view } = setup(() => useReviewActions(address));

        await act(async () => {
            await view.result.current.submit.mutateAsync({ confirmedBy: "u", expected, grant: 1, stillOpen: () => true });
        });

        expect(marked(client)).toEqual([true, true]);
    });

    it("a merge, and an auto-merge", async () => {
        answer.mockResolvedValue({ status: "ok" });

        const { client, view } = setup(() => useChecksAndMergeActions(address));

        await act(async () => {
            await view.result.current.autoMerge.mutateAsync({ enabled: true, expected, headSha: "head", method: "squash" });
        });
        expect(marked(client)).toEqual([true, true]);

        client.setQueryData(LISTS, { pages: [] });
        client.setQueryData(FACTS, []);

        await act(async () => {
            await view.result.current.merge.mutateAsync({ expected, headSha: "head", method: "squash" });
        });
        expect(marked(client)).toEqual([true, true]);
    });

    it("a stack merge, and the reading of where it stands once it is done", async () => {
        answer.mockResolvedValue({ status: "ok" });

        const { client, view } = setup(() => useStackMergeActions(address));

        await act(async () => {
            await view.result.current.merge.mutateAsync({ expected: { ...expected, pullRequests: [], stackNumber: 7 }, method: "squash" });
        });
        expect(marked(client)).toEqual([true, true]);

        client.setQueryData(LISTS, { pages: [] });
        client.setQueryData(FACTS, []);

        await act(async () => {
            await view.result.current.result.mutateAsync({ pullRequests: [], uuid: "x" });
        });
        expect(marked(client)).toEqual([true, true]);
    });
});
