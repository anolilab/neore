// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { setViewed } = vi.hoisted(() => {
    return { setViewed: vi.fn() };
});

vi.mock("@neore/backend/api", () => {
    return { api: { source_control: { review_functions: { setFileViewed: "setFileViewed" } } } };
});
vi.mock("@/lib/lunora/crpc", () => {
    return { useAction: () => setViewed, useCRPC: vi.fn() };
});
vi.mock("./use-develop", () => {
    return { DEVELOP_QUERY_ROOT: "develop", useDevelopUser: () => "user" };
});

const { useReviewActions } = await import("./use-review");

const address = { number: 7, repository: "octo/hello" };
const seen = { baseBranch: "main", baseSha: "s", headSha: "a".repeat(40) };

const mount = () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useReviewActions(address), { wrapper });

    return { invalidate, view };
};

describe("setViewed against the comparison the reviewer saw", () => {
    beforeEach(() => {
        setViewed.mockReset();
    });

    it("reads the pull request header again when the host refuses the mark because the comparison moved (a retarget that kept the head), so merging waits for it", async () => {
        setViewed.mockResolvedValueOnce({ reason: "The pull request changed since this diff was shown. Refresh and try again.", status: "rejected" });

        const { invalidate, view } = mount();

        await act(async () => {
            await view.result.current.setViewed.mutateAsync({ expected: seen, path: "a.ts", viewed: true });
        });

        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
        // The marks are read again too, as before.
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "viewed", address] });
    });

    it("leaves the header alone when the mark was applied", async () => {
        setViewed.mockResolvedValueOnce({ status: "ok" });

        const { invalidate, view } = mount();

        await act(async () => {
            await view.result.current.setViewed.mutateAsync({ expected: seen, path: "a.ts", viewed: true });
        });

        expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "viewed", address] });
    });
});
