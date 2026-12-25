// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { usePullRequestActions } from "./use-pull-request-actions";

const { action } = vi.hoisted(() => {
    return { action: vi.fn() };
});

vi.mock("@neore/backend/api", () => {
    return {
        api: {
            source_control: {
                pull_request_actions: { changeLabelsAndReviewers: "labels", editPullRequest: "edit", revertPullRequest: "revert", setMaintainerEdits: "edits" },
            },
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return { useAction: () => action };
});
vi.mock("./use-develop", () => {
    return { DEVELOP_QUERY_ROOT: "develop", useDevelopUser: () => "user" };
});

describe("usePullRequestActions", () => {
    it("never retries a write that failed: a second send could act twice on the host", async () => {
        action.mockReset();
        action.mockRejectedValue(new Error("connection lost"));

        // The client retries mutations by default here, so only an explicit `retry: 0` on the writes keeps them to one send.
        const client = new QueryClient({ defaultOptions: { mutations: { retry: 3, retryDelay: 0 } } });
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestActions({ number: 7, repository: "octo/hello" } as never), { wrapper });

        await expect(result.current.revert.mutateAsync()).rejects.toThrow("connection lost");
        await expect(
            result.current.labelsAndReviewers.mutateAsync({ addLabels: ["bug"], addReviewers: [], removeLabels: [], removeReviewers: [] }),
        ).rejects.toThrow("connection lost");

        expect(action).toHaveBeenCalledTimes(2);
    });

    it("reads the pull request again when the host refuses an edit, so the next Save names the comparison the host has now", async () => {
        action.mockReset();
        action.mockResolvedValueOnce({ reason: "The pull request changed since this diff was shown.", status: "rejected" });
        action.mockResolvedValueOnce({ status: "changed" });

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries").mockResolvedValue();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestActions({ number: 7, repository: "octo/hello" } as never), { wrapper });

        await result.current.edit.mutateAsync({ title: "New" });

        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", { number: 7, repository: "octo/hello" }] });

        invalidate.mockClear();
        await result.current.edit.mutateAsync({ title: "New" });

        // An answer that the text changed wrote nothing and is no refusal of the comparison: it is refreshed as before.
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", { number: 7, repository: "octo/hello" }] });
    });

    it("does not read the pull request again when the server refused the edit before any host call", async () => {
        action.mockReset();
        action.mockRejectedValueOnce(Object.assign(new Error("bad"), { code: "BAD_REQUEST" }));

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries").mockResolvedValue();
        const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
        const { result } = renderHook(() => usePullRequestActions({ number: 7, repository: "octo/hello" } as never), { wrapper });

        await expect(result.current.edit.mutateAsync({ title: "New" })).rejects.toThrow("bad");
        expect(invalidate).not.toHaveBeenCalled();
    });
});
