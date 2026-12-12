/**
 * Each commit row offers a copy-link action that puts the host's own commit page on the clipboard.
 */

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CommitsTab from "./commits-tab";

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const COPY_LINK = /Copy link/;

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other) };
});

const { fetchNextPage, read, refetch } = vi.hoisted(() => {
    return {
        fetchNextPage: vi.fn(),
        read: { denial: undefined as string | undefined, fetching: false, nextPageError: false, pending: false, pages: undefined as unknown[] | undefined },
        refetch: vi.fn(),
    };
});

vi.mock("../lib/use-develop", () => {
    return {
        usePullRequestCommits: () => {
            return {
                data: {
                    pages: read.pages ?? [{ commits: [{ authorName: "Ada", committedAt: 0, message: "Fix it\n\nBody", sha: SHA }], status: "ok" }],
                },
                denial: read.denial,
                fetchNextPage,
                hasNextPage: false,
                isError: read.nextPageError,
                isFetchNextPageError: read.nextPageError,
                isFetching: read.fetching,
                isPending: read.pending,
                refetch,
            };
        },
    };
});

const COPY_COMMIT = { name: "Copy link to commit a1b2c3d" };

const renderTab = () =>
    render(
        <CommitsTab
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            commitLimit={250}
            headSha={"a".repeat(40)}
            hostLabel="GitHub"
            leftOut={0}
            pullUrl="https://github.com/octo/hello/pull/7"
        />,
    );

const clickCopy = async () => {
    fireEvent.click(screen.getByRole("button", COPY_COMMIT));
    // The clipboard write settles after a few microtasks; let the state it sets land.
    await act(async () => {
        await Promise.resolve();
    });
};

describe("CommitsTab copy link", () => {
    beforeEach(() => {
        // The copy result is set two animation frames after the write; this test is not about frames, so they pass at once.
        vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
            callback();

            return 0;
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("copies the commit page on the pull request's own host", async () => {
        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

        renderTab();
        await clickCopy();

        expect(writeText).toHaveBeenCalledWith(`https://github.com/octo/hello/commit/${SHA}`);
        expect(screen.getByRole("status").textContent).toBe("Link copied");
    });

    it("offers no copy action when the pull request address has no known shape", () => {
        render(
            <CommitsTab
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                commitLimit={250}
                headSha={"a".repeat(40)}
                hostLabel="GitHub"
                leftOut={0}
                pullUrl="https://example.test/x"
            />,
        );

        expect(screen.queryByRole("button", { name: COPY_LINK })).toBeNull();
    });

    it("offers no copy action, and keeps no commit row, when a later page was refused for access", () => {
        read.pages = [{ commits: [{ authorName: "Ada", committedAt: 0, message: "Fix it", sha: SHA }], status: "ok" }, { status: "forbidden" }];

        try {
            renderTab();

            expect(screen.queryByRole("button", COPY_COMMIT)).toBeNull();
            expect(screen.queryByText("Fix it")).toBeNull();
        } finally {
            read.pages = undefined;
        }
    });

    it("offers Try again when the first page failed and no commit is listed", () => {
        read.pages = [{ status: "host_error" }];

        try {
            renderTab();

            expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
        } finally {
            read.pages = undefined;
        }
    });

    it("shows the sign-in notice, and no commit row or copy action, when a later page threw that the session expired", () => {
        read.denial = "signed_out";

        try {
            renderTab();

            expect(screen.getByText("Your session has expired")).toBeTruthy();
            expect(screen.queryByRole("button", COPY_COMMIT)).toBeNull();
            expect(screen.queryByText("Fix it")).toBeNull();
        } finally {
            read.denial = undefined;
        }
    });

    it("asks for the missing next page on Try again after a next-page request threw, and refreshes from page one after a failed refresh", () => {
        fetchNextPage.mockClear();
        refetch.mockClear();
        read.nextPageError = true;

        try {
            const { unmount } = renderTab();

            fireEvent.click(screen.getByRole("button", { name: "Try again" }));

            expect(fetchNextPage).toHaveBeenCalledTimes(1);
            expect(refetch).not.toHaveBeenCalled();
            unmount();

            read.nextPageError = false;
            read.pages = [{ status: "host_error" }];
            renderTab();
            fireEvent.click(screen.getByRole("button", { name: "Try again" }));

            expect(refetch).toHaveBeenCalledTimes(1);
            expect(fetchNextPage).toHaveBeenCalledTimes(1);
        } finally {
            read.nextPageError = false;
            read.pages = undefined;
        }
    });

    it("moves focus to the commits panel when the list is replaced by a loading state while a copy button holds it", () => {
        const { rerender } = renderTab();

        screen.getByRole("button", COPY_COMMIT).focus();

        // eslint-disable-next-line testing-library/no-node-access -- where focus is, is what is asserted
        expect(document.activeElement).toBe(screen.getByRole("button", COPY_COMMIT));

        read.pending = true;

        try {
            rerender(
                <CommitsTab
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    commitLimit={250}
                    headSha={"b".repeat(40)}
                    hostLabel="GitHub"
                    leftOut={0}
                    pullUrl="https://github.com/octo/hello/pull/7"
                />,
            );

            /* eslint-disable testing-library/no-node-access -- where focus is, is what is asserted */
            expect(document.activeElement).not.toBe(document.body);
            expect(within(document.activeElement as HTMLElement).getByRole("status")).toBeTruthy();
            /* eslint-enable testing-library/no-node-access */
        } finally {
            read.pending = false;
        }
    });

    it("moves focus to the panel when a retry that succeeds takes the focused Try again button away", () => {
        read.pages = [{ status: "host_error" }];

        try {
            const { rerender } = renderTab();

            screen.getByRole("button", { name: "Try again" }).focus();

            read.pages = [{ commits: [{ authorName: "Ada", committedAt: 0, message: "Fix it", sha: SHA }], status: "ok" }];
            rerender(
                <CommitsTab
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    commitLimit={250}
                    headSha={"a".repeat(40)}
                    hostLabel="GitHub"
                    leftOut={0}
                    pullUrl="https://github.com/octo/hello/pull/7"
                />,
            );

            // eslint-disable-next-line testing-library/no-node-access -- where focus is, is what is asserted
            expect(document.activeElement).not.toBe(document.body);
        } finally {
            read.pages = undefined;
        }
    });

    it("keeps keyboard focus on Try again while the retry reads, instead of disabling the button it sits on", () => {
        read.pages = [{ status: "host_error" }];

        try {
            const { rerender } = renderTab();
            const retry = screen.getByRole("button", { name: "Try again" });

            retry.focus();

            read.fetching = true;
            rerender(
                <CommitsTab
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    commitLimit={250}
                    headSha={"a".repeat(40)}
                    hostLabel="GitHub"
                    leftOut={0}
                    pullUrl="https://github.com/octo/hello/pull/7"
                />,
            );

            const running = screen.getByRole("button", { name: "Try again" });

            // The same button, still focused; not disabled for real, and busy.
            expect(running).toBe(retry);
            expect(running.hasAttribute("disabled")).toBe(false);
            expect(running.getAttribute("aria-busy")).toBe("true");
            // eslint-disable-next-line testing-library/no-node-access -- where focus is, is what is asserted
            expect(document.activeElement).toBe(running);
        } finally {
            read.fetching = false;
            read.pages = undefined;
        }
    });
});
