// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { session, setViewed, submitReview } = vi.hoisted(() => {
    return { session: { account: "user", grant: 0 }, setViewed: vi.fn(), submitReview: vi.fn() };
});

vi.mock("@neore/backend/api", () => {
    return { api: { source_control: { review_functions: { setFileViewed: "setFileViewed", submitReview: "submitReview" } } } };
});
vi.mock("@/lib/lunora/crpc", () => {
    return { useAction: (reference: string) => (reference === "submitReview" ? submitReview : setViewed), useCRPC: vi.fn() };
});
vi.mock("./session-live", () => {
    return {
        isSessionAccount: (account: string | undefined) => account === session.account,
        isSessionUnder: (account: string | undefined, grant: number) => account === session.account && grant === session.grant,
    };
});
vi.mock("./use-develop", () => {
    return {
        DEVELOP_QUERY_ROOT: "develop",
        useDevelopUser: () => "user",
    };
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

describe("submit refused by the server's input check", () => {
    beforeEach(() => {
        submitReview.mockReset();
        session.account = "user";
        session.grant = 0;
    });

    it.each([
        ["another account has signed in", { account: "other", grant: 0 }, "account_changed"],
        ["the grant of the same account has ended", { account: "user", grant: 1 }, "grant_ended"],
    ])("sends nothing, and answers a refusal, when %s between the confirmation and the dispatch of a paused post", async (_name, now, status) => {
        // The panel checked the account and grant when it confirmed; the mutation ran later.
        session.account = now.account;
        session.grant = now.grant;

        const { view } = mount();
        let outcome: unknown;

        await act(async () => {
            outcome = await view.result.current.submit.mutateAsync({ confirmedBy: "user", expected: seen, grant: 0, stillOpen: () => true });
        });

        expect(outcome).toMatchObject({ status });
        expect(submitReview).not.toHaveBeenCalled();
    });

    it.each(["BAD_REQUEST", "VALIDATION_ERROR"])("answers a %s as a refusal, not a post to check on the host, and reads the header again", async (code) => {
        // A tab from before the comparison was required sends none: the server throws before it claims the draft or calls the host.
        submitReview.mockRejectedValueOnce(Object.assign(new Error("expected is required"), { code }));

        const { invalidate, view } = mount();
        let outcome: unknown;

        await act(async () => {
            outcome = await view.result.current.submit.mutateAsync({ confirmedBy: "user", expected: seen, grant: 0, stillOpen: () => true });
        });

        expect(outcome).toEqual({ reason: null, status: "rejected" });
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user", "pull", address] });
    });

    it("still throws any other failure: the host may have taken the review", async () => {
        submitReview.mockRejectedValueOnce(new Error("connection lost"));

        const { view } = mount();

        await act(async () => {
            await expect(view.result.current.submit.mutateAsync({ confirmedBy: "user", expected: seen, grant: 0, stillOpen: () => true })).rejects.toThrow(
                "connection lost",
            );
        });
    });

    it("sends the account that confirmed the review along with the comparison", async () => {
        submitReview.mockResolvedValueOnce({ reviewUrl: null, status: "ok" });

        const { view } = mount();

        await act(async () => {
            await view.result.current.submit.mutateAsync({ confirmedBy: "user", expected: seen, grant: 0, stillOpen: () => true });
        });

        expect(submitReview).toHaveBeenCalledWith({ ...address, confirmedBy: "user", expected: seen });
    });

    it("sends nothing when the panel that confirmed the review is gone by the time a post paused offline resumes", async () => {
        let open = true;

        onlineManager.setOnline(false);

        try {
            const { view } = mount();
            let outcome: unknown;

            await act(async () => {
                outcome = view.result.current.submit.mutateAsync({ confirmedBy: "user", expected: seen, grant: 0, stillOpen: () => open });
                await Promise.resolve();
            });

            // The reviewer leaves the panel while the browser is still offline, then the connection returns.
            open = false;
            await act(async () => {
                onlineManager.setOnline(true);
                outcome = await outcome;
            });

            expect(outcome).toMatchObject({ status: "panel_closed" });
            expect(submitReview).not.toHaveBeenCalled();
        } finally {
            onlineManager.setOnline(true);
        }
    });
});
