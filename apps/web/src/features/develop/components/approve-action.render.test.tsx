/** Approving from the header: who is offered it, that it takes two presses, and that it never sends a review already started. */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ApproveAction from "./approve-action";

const HEAD = "a".repeat(40);

const state = vi.hoisted(() => {
    return {
        draft: null as { body: string; comments: { id: string }[]; submitting: boolean; verdict: string | null } | null | undefined,
        approve: vi.fn(async (_input: unknown): Promise<{ reason?: string; reviewUrl?: string | null; status: string }> => {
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
        useReviewActions: () => {
            return { approve: { mutateAsync: state.approve } };
        },
        useReviewDraft: () => {
            return { data: state.draft };
        },
        useReviewStanding: () => {
            return { data: { status: "ok", viewer: state.viewer }, isError: false };
        },
    };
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
    state.approve.mockClear();
    onFinishReview.mockClear();
});

describe("approving from the header", () => {
    it("asks once, then posts an approval of the version on screen", async () => {
        const user = userEvent.setup();

        render(element());
        await user.click(screen.getByRole("button", { name: "Approve" }));
        expect(state.approve).not.toHaveBeenCalled();

        await user.click(screen.getByRole("button", { name: "Confirm approval" }));

        await waitFor(() => expect(state.approve).toHaveBeenCalledTimes(1));
        expect(state.approve.mock.lastCall?.[0]).toMatchObject({ confirmedBy: "user", expected: { baseBranch: "main", baseSha: "base", headSha: HEAD } });
    });

    it("does not take a double-click for the confirmation, and takes a key press for it", async () => {
        const user = userEvent.setup();

        render(element());
        await user.dblClick(screen.getByRole("button", { name: "Approve" }));
        expect(state.approve).not.toHaveBeenCalled();

        await user.keyboard("{Enter}");
        await waitFor(() => expect(state.approve).toHaveBeenCalledTimes(1));
    });

    it("forgets the first press once the focus leaves the button", async () => {
        const user = userEvent.setup();

        render(element());
        await user.click(screen.getByRole("button", { name: "Approve" }));
        await user.tab();

        expect(button("Approve")).not.toBeNull();
        expect(state.approve).not.toHaveBeenCalled();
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
        expect(state.approve).not.toHaveBeenCalled();
    });

    it("says why nothing was posted when the server knows of a review this page does not", async () => {
        const user = userEvent.setup();

        state.approve.mockResolvedValueOnce({ status: "review_started" });
        render(element());
        await user.click(screen.getByRole("button", { name: "Approve" }));
        await user.click(screen.getByRole("button", { name: "Confirm approval" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("under way");
    });
});
