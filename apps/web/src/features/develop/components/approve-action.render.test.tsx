/** Approving from the header: who is offered it, that it takes two presses, and that it never sends a review already started. */

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ApproveAction from "./approve-action";

const HEAD = "a".repeat(40);

const state = vi.hoisted(() => {
    return {
        draft: null as { body: string; comments: { id: string }[]; submitting: boolean; verdict: string | null } | null | undefined,
        setReview: vi.fn(async (_input: unknown) => {
            return { status: "ok" };
        }),
        submit: vi.fn(async (_input: unknown): Promise<{ reason?: string; reviewUrl?: string | null; status: string }> => {
            return { reviewUrl: null, status: "ok" };
        }),
        viewer: { login: "me", verdict: "none" } as { login: string; verdict: string } | null,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@neore/backend/source-control/capabilities", () => {
    return { isHostCapabilityAvailable: () => true };
});

vi.mock("../lib/use-review", () => {
    return {
        useDraftMutations: () => {
            return { setReview: { mutateAsync: state.setReview } };
        },
        useReviewActions: () => {
            return { submit: { mutateAsync: state.submit } };
        },
        useReviewDraft: () => {
            return { data: state.draft };
        },
        useReviewStanding: () => {
            return { data: { status: "ok", viewer: state.viewer }, isError: false };
        },
    };
});

vi.mock("../lib/session-live", () => {
    return { isSessionUnder: () => true };
});

vi.mock("../lib/use-develop", () => {
    return { useDevelopGrant: () => 0, useDevelopUser: () => "user" };
});

const onFinishReview = vi.fn();

const element = (props: Partial<Parameters<typeof ApproveAction>[0]> = {}) => (
    <ApproveAction
        address={{ number: 7, repository: "octo/hello" }}
        authorLogin="ann"
        baseBranch="main"
        baseSha="base"
        capabilities={{} as never}
        hasTypedSummary={false}
        headSha={HEAD}
        hostLabel="GitHub"
        onFinishReview={onFinishReview}
        stale={false}
        {...props}
    />
);

const button = (name: string) => screen.queryByRole("button", { name });

beforeEach(() => {
    state.draft = null;
    state.viewer = { login: "me", verdict: "none" };
    state.setReview.mockClear();
    state.submit.mockClear();
    onFinishReview.mockClear();
});

describe("approving from the header", () => {
    it("asks once, then posts an approval of the version on screen", async () => {
        const user = userEvent.setup();

        render(element());
        await user.click(screen.getByRole("button", { name: "Approve" }));
        expect(state.setReview).not.toHaveBeenCalled();

        await user.click(screen.getByRole("button", { name: "Confirm approval" }));

        await waitFor(() => expect(state.submit).toHaveBeenCalledTimes(1));
        expect(state.setReview.mock.lastCall?.[0]).toMatchObject({ body: "", commitId: HEAD, verdict: "approve" });
        expect(state.submit.mock.lastCall?.[0]).toMatchObject({ confirmedBy: "user", expected: { baseBranch: "main", baseSha: "base", headSha: HEAD } });
    });

    it("forgets the first press once the focus leaves the button", async () => {
        const user = userEvent.setup();

        render(element());
        await user.click(screen.getByRole("button", { name: "Approve" }));
        await user.tab();

        expect(button("Approve")).not.toBeNull();
        expect(state.setReview).not.toHaveBeenCalled();
    });

    it.each([
        ["the author", { login: "Ann", verdict: "none" }],
        ["a person the host did not name", null],
        ["a person whose earlier verdict cannot be read", { login: "me", verdict: "unknown" }],
    ])("is not offered to %s", (_name, viewer) => {
        state.viewer = viewer;
        render(element());

        expect(screen.queryByRole("button")).toBeNull();
    });

    it("shows an approval that stands, and offers it again once it is of an earlier version", () => {
        state.viewer = { login: "me", verdict: "approved" };

        const { rerender } = render(element());

        expect(screen.getByText("Approved by you")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();

        state.viewer = { login: "me", verdict: "earlier_approval" };
        rerender(element());
        expect(button("Approve")).not.toBeNull();
    });

    it.each([
        ["comments", { body: "", comments: [{ id: "c" }], submitting: false, verdict: null }, false],
        ["a summary", { body: "Nearly", comments: [], submitting: false, verdict: null }, false],
        ["another verdict", { body: "", comments: [], submitting: false, verdict: "request_changes" }, false],
        ["a summary not saved yet", null, true],
    ])("leads to the review panel when a review with %s was started", async (_name, draft, hasTypedSummary) => {
        state.draft = draft;
        render(element({ hasTypedSummary }));

        expect(button("Approve")).toBeNull();
        await userEvent.setup().click(screen.getByRole("button", { name: "Finish review" }));
        expect(onFinishReview).toHaveBeenCalledTimes(1);
        expect(state.submit).not.toHaveBeenCalled();
    });

    it("says why nothing was posted, and does not post when the page went stale meanwhile", async () => {
        const user = userEvent.setup();
        const saving: { finish?: (value: { status: string }) => void } = {};

        state.setReview.mockImplementationOnce(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- not in the library this project is typed against
                await new Promise((resolve) => {
                    saving.finish = resolve;
                }),
        );

        const { rerender } = render(element());

        await user.click(screen.getByRole("button", { name: "Approve" }));
        await user.click(screen.getByRole("button", { name: "Confirm approval" }));
        await waitFor(() => expect(state.setReview).toHaveBeenCalled());
        rerender(element({ stale: true }));
        await act(async () => saving.finish?.({ status: "ok" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).not.toBe("");
        expect(state.submit).not.toHaveBeenCalled();
    });
});
