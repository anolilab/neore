/**
 * The header shows what blocks a linked open pull request, with one action per problem; the action only writes a
 * prompt into the thread's composer.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import PullRequestFixes from "./pull-request-fixes";

const { prefill, refetch, resolve, status } = vi.hoisted(() => {
    return {
        prefill: vi.fn(),
        refetch: vi.fn(),
        resolve: vi.fn(async () => {
            return { status: "ok" };
        }),
        status: { current: {} as { data?: Record<string, unknown>; isError?: boolean; isFetching?: boolean } },
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ value }: { value: number }) => String(value),
        useLingui: () => {
            return { i18n: { _: (descriptor: { id?: string }) => descriptor.id ?? "" }, t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) => {
            return { id: "message" in strings ? strings.message : String.raw({ raw: strings }, ...values) };
        },
        plural: (_count: number, forms: { other: string }) => forms.other,
    };
});

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer: prefill };
});

vi.mock("../lib/use-develop", () => {
    return {
        usePullRequestStatus: () => {
            return { isError: false, isFetching: false, refetch, ...status.current };
        },
    };
});

vi.mock("../lib/use-review", () => {
    return {
        useReviewActions: () => {
            return { reply: { mutateAsync: vi.fn() }, resolve: { isPending: false, mutateAsync: resolve } };
        },
    };
});

const open = (overrides: Record<string, unknown>) => {
    status.current = {
        data: {
            baseBranch: "main",
            changeRequests: [],
            changeRequestsMore: 0,
            conflicting: false,
            failingChecks: [],
            failingChecksMore: 0,
            headBranch: "feat/x",
            headSha: "a".repeat(40),
            hostLabel: "Host",
            number: 7,
            repository: "octo/hello",
            state: "open",
            status: "ok",
            title: "Add x",
            unlistedChecks: 0,
            unresolvedDiscussions: [],
            unresolvedDiscussionsMore: 0,
            unresolvedDiscussionsUnread: false,
            url: "https://github.com/octo/hello/pull/7",
            ...overrides,
        },
    };
};

const renderFixes = () => render(<PullRequestFixes address={{ number: 7, repository: "octo/hello" }} threadId="thread-1" />);

describe(PullRequestFixes, () => {
    beforeEach(() => {
        prefill.mockReset();
        refetch.mockReset();
        // The popover positions itself with a ResizeObserver, which jsdom lacks.
        vi.stubGlobal(
            "ResizeObserver",
            class {
                public disconnect = vi.fn();

                public observe = vi.fn();

                public unobserve = vi.fn();
            },
        );
    });

    it("shows nothing while loading, for a pull request with no problems, a merged one, or one reading again cannot help", () => {
        for (const data of [undefined, { state: "merged", status: "ok" }, { status: "not_connected" }, { status: "forbidden" }]) {
            status.current = { data };

            const { unmount } = renderFixes();

            expect(screen.queryByRole("button")).toBeNull();

            unmount();
        }

        open({});

        renderFixes();

        expect(screen.queryByRole("button")).toBeNull();
    });

    it("lists each problem with its action, and an action only fills the composer", async () => {
        open({ changeRequests: [{ authorLogin: "rev", body: "Rename it.", bodyTruncated: false }], conflicting: true, failingChecks: ["lint"] });
        renderFixes();

        fireEvent.click(screen.getByRole("button", { name: "Problems on octo/hello#7: 3" }));

        expect(await screen.findByText("Failing checks: lint")).toBeDefined();
        // Opening the list reads the state again: an action's prompt is built from what blocks it now.
        expect(refetch).toHaveBeenCalledTimes(1);
        expect(screen.getByText("Conflicts with main")).toBeDefined();
        expect(screen.getByText("Changes requested by rev")).toBeDefined();

        expect(screen.getByRole("button", { name: "Fix checks" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Address review" })).toBeDefined();

        fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));

        expect(prefill).toHaveBeenCalledTimes(1);
        expect(prefill).toHaveBeenCalledWith(
            "thread-1",
            expect.stringContaining("Resolve the merge conflicts between pull request octo/hello#7"),
            "Merge conflicts · octo/hello#7",
        );
    });

    it("lists an unresolved comment with the review, and resolves it without leaving the chat", async () => {
        const comment = {
            authorLogin: "ann",
            body: "Cap the cache.",
            bodyTruncated: false,
            canReply: true,
            canResolve: true,
            commentId: "c1",
            id: "d1",
            replies: 0,
        };

        open({ unresolvedDiscussions: [comment] });
        renderFixes();

        fireEvent.click(screen.getByRole("button", { name: "Problems on octo/hello#7: 1" }));

        expect(await screen.findByText("Unresolved comments by ann")).toBeDefined();
        expect(screen.getByRole("button", { name: "Reply" })).toBeDefined();

        refetch.mockReset();
        fireEvent.click(screen.getByRole("button", { name: "Resolve" }));

        await waitFor(() => expect(refetch).toHaveBeenCalledTimes(1));

        expect(resolve).toHaveBeenCalledWith({ resolved: true, threadId: "d1" });
    });

    it("keeps the actions unavailable while the read started by opening the list runs", async () => {
        open({ conflicting: true });
        status.current = { ...status.current, isFetching: true };
        renderFixes();

        fireEvent.click(screen.getByRole("button", { name: "Problems on octo/hello#7: 1" }));

        const action = await screen.findByRole("button", { name: "Resolve conflicts" });

        expect(action.getAttribute("aria-disabled")).toBe("true");

        fireEvent.click(action);

        expect(prefill).not.toHaveBeenCalled();
    });

    it("says a read failed, with a retry, instead of looking like a pull request with nothing in its way", () => {
        for (const current of [{ data: { status: "rate_limited" } }, { data: { status: "host_error" } }, { isError: true }]) {
            status.current = current;

            const { unmount } = renderFixes();

            fireEvent.click(screen.getByRole("button", { name: "Could not read what blocks octo/hello#7. Try again" }));

            expect(refetch).toHaveBeenCalledTimes(1);

            refetch.mockReset();
            unmount();
        }
    });

    it("offers no retry for a cached failure in a view that does not read the host, since a retry there would read nothing", () => {
        for (const current of [{ data: { status: "rate_limited" } }, { data: { status: "host_error" } }, { isError: true }]) {
            status.current = current;

            const { unmount } = render(<PullRequestFixes address={{ number: 7, repository: "octo/hello" }} readStatus={false} threadId="thread-1" />);

            expect(screen.queryByRole("button")).toBeNull();

            unmount();
        }
    });

    it("does not reopen the list by itself once the chip went away and came back", async () => {
        open({ conflicting: true });

        const { rerender } = renderFixes();

        fireEvent.click(screen.getByRole("button", { name: "Problems on octo/hello#7: 1" }));

        expect(await screen.findByText("Conflicts with main")).toBeDefined();

        open({});
        rerender(<PullRequestFixes address={{ number: 7, repository: "octo/hello" }} threadId="thread-1" />);
        open({ conflicting: true });
        rerender(<PullRequestFixes address={{ number: 7, repository: "octo/hello" }} threadId="thread-1" />);

        expect(screen.getByRole("button", { name: "Problems on octo/hello#7: 1" })).toBeDefined();
        expect(screen.queryByText("Conflicts with main")).toBeNull();
    });

    // eslint-disable-next-line testing-library/no-node-access -- where focus lands is what these assert
    const focused = () => document.activeElement;

    it("moves focus to the pull request's link when a read clears the focused chip", () => {
        const returnFocusTo = createRef<HTMLAnchorElement>();
        const view = () => (
            <>
                <a href="#pr" ref={returnFocusTo}>
                    octo/hello#7
                </a>
                <PullRequestFixes address={{ number: 7, repository: "octo/hello" }} returnFocusTo={returnFocusTo} threadId="thread-1" />
            </>
        );

        open({ conflicting: true });

        const { rerender } = render(view());

        screen.getByRole("button", { name: "Problems on octo/hello#7: 1" }).focus();
        open({});
        rerender(view());

        expect(focused()).toBe(screen.getByRole("link", { name: "octo/hello#7" }));
    });

    it("moves focus from a retry that worked to the chip that replaced it", () => {
        status.current = { data: { status: "host_error" } };

        const { rerender } = renderFixes();

        screen.getByRole("button", { name: "Could not read what blocks octo/hello#7. Try again" }).focus();
        open({ conflicting: true });
        rerender(<PullRequestFixes address={{ number: 7, repository: "octo/hello" }} threadId="thread-1" />);

        expect(focused()).toBe(screen.getByRole("button", { name: "Problems on octo/hello#7: 1" }));
    });

    it("keeps focus in the open list, on its heading, when a read removes the focused action", async () => {
        open({ conflicting: true, failingChecks: ["lint"] });

        const { rerender } = renderFixes();

        fireEvent.click(screen.getByRole("button", { name: "Problems on octo/hello#7: 2" }));
        const action = await screen.findByRole("button", { name: "Fix checks" });

        action.focus();
        open({ conflicting: true });
        rerender(<PullRequestFixes address={{ number: 7, repository: "octo/hello" }} threadId="thread-1" />);

        expect(focused()).toBe(screen.getByText("What blocks octo/hello#7"));
    });
});
