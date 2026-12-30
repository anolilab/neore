/** A row that could not be read says so and keeps the card from reading as ready; each row leads to where it is handled. */

import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ReadinessCard from "./readiness-card";

const { fetchNextPage, reads, refresh } = vi.hoisted(() => {
    return {
        fetchNextPage: vi.fn(),
        reads: { checks: {}, comparison: {}, discussions: {}, merge: {}, standing: {}, threads: {} } as Record<string, unknown>,
        refresh: vi.fn(),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
        "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)) };
});

vi.mock("../lib/use-develop", () => {
    return { useBranchComparison: () => reads.comparison, usePullRequestChecks: () => reads.checks };
});

vi.mock("../lib/use-conversation", () => {
    return { useDiscussions: () => reads.discussions };
});

vi.mock("../lib/use-refresh-readiness", () => {
    return {
        useRefreshReadiness: () => {
            return { isRefreshing: false, refresh };
        },
    };
});

vi.mock("../lib/use-merge", () => {
    return { useMergeStatus: () => reads.merge };
});

vi.mock("../lib/use-review", () => {
    return { useReviewStanding: () => reads.standing, useReviewThreads: () => reads.threads };
});

vi.mock("./merge-panel", () => {
    return { default: () => <button type="button">Squash and merge</button> };
});

const NATIVE = { degradation: "none", supported: true };
const capabilities = {
    groups: { checks: { requiredState: NATIVE }, merge: { now: NATIVE }, pullRequest: { checks: NATIVE }, review: { read: NATIVE } },
} as never;

const answered = (data: Record<string, unknown>) => {
    return { data: { status: "ok", ...data }, isError: false, isFetching: false, isPending: false };
};

const REFUSED = { data: { status: "rate_limited" }, isError: false, isFetching: false, isPending: false };

const rollup = { complete: true, failing: 0, optionalFailing: 0, pending: 0, state: "passing", waiting: [] };

const openTab = vi.fn<(tab: string) => void>();

const card = (props: { capabilities?: unknown; draft?: boolean; stale?: boolean; tabs?: ReadonlyArray<string>; unconfirmed?: boolean }) => (
    <ReadinessCard
        address={{ number: 7, repository: "octo/hello" }}
        baseBranch="main"
        baseSha="base1"
        capabilities={(props.capabilities ?? capabilities) as never}
        draft={props.draft ?? false}
        headBranch="feat/cache"
        headSha={"a".repeat(40)}
        hostLabel="Host"
        mergeState="clean"
        onOpenTab={(tab) => ((props.tabs ?? ["checks", "files"]).includes(tab) ? () => openTab(tab) : undefined)}
        pullUrl="https://host.example/octo/hello/pull/7"
        requestNoun="pull request"
        stale={props.stale ?? false}
        unconfirmed={props.unconfirmed ?? false}
    />
);
const renderCard = (props: Parameters<typeof card>[0] = {}) => render(card(props));

const threadPages = (...pages: ReadonlyArray<Record<string, unknown>>) => {
    return { data: { pages }, fetchNextPage, hasNextPage: false, isError: false, isFetchingNextPage: false, isPending: false };
};

const row = (label: string) => screen.getAllByRole("listitem").find((item) => within(item).queryByText(label) !== null) as HTMLElement;

describe("ReadinessCard", () => {
    beforeEach(() => {
        fetchNextPage.mockClear();
        openTab.mockClear();
        refresh.mockClear();
        reads.checks = answered({ checks: [{ required: true }], rollup });
        reads.discussions = threadPages();
        reads.comparison = answered({ behindBy: 0 });
        reads.merge = answered({ state: "clean" });
        reads.standing = answered({ approvals: 2, changesRequested: 0, complete: true, earlierApprovals: 0, undatedApprovals: 0 });
        reads.threads = threadPages({ hasMore: false, status: "ok", threads: [] });
    });

    it("calls a pull request ready when every row was read and nothing holds it, with the merge at the foot", () => {
        renderCard();

        const region = screen.getByRole("region", { name: "Ready to merge?" });

        expect(within(region).getByRole("status").textContent).toBe("Nothing in the way");
        expect(within(row("Checks")).getByText("All required checks passed.")).toBeTruthy();
        expect(within(row("Reviews")).getByText("2 approvals.")).toBeTruthy();
        expect(within(row("Base branch")).getByText("No conflicts, and up to date with main.")).toBeTruthy();
        expect(within(region).getByRole("button", { name: "Squash and merge" })).toBeTruthy();
    });

    it.each([
        ["checks", "Checks", "Could not read the checks."],
        ["standing", "Reviews", "Could not read the reviews."],
        ["merge", "Base branch", "Could not read whether this merges cleanly into main."],
        ["comparison", "Base branch", "No conflicts. Could not read how far this is behind main."],
    ])("says when the %s read was refused, and is then not ready", (read, label, text) => {
        reads[read] = REFUSED;

        renderCard();

        expect(within(row(label)).getByText(text)).toBeTruthy();
        expect(screen.getByRole("status").textContent).toBe("Not everything could be read");
    });

    it.each([
        ["never read", { data: undefined, hasNextPage: false, isError: true, isPending: false }, "2 approvals. Could not read the review threads."],
        ["read in part", threadPages({ hasMore: true, status: "ok", threads: [] }), "2 approvals. Only the first review threads were read."],
    ])("is not ready while the review threads were %s", (_name, threads, text) => {
        reads.threads = threads;

        renderCard();

        expect(within(row("Reviews")).getByText(text)).toBeTruthy();
        expect(screen.getByRole("status").textContent).toBe("Not everything could be read");
    });

    it("does not present an approval of an earlier commit as one of this commit", () => {
        reads.standing = answered({ approvals: 0, changesRequested: 0, complete: true, earlierApprovals: 1, undatedApprovals: 0 });

        renderCard();

        expect(within(row("Reviews")).getByText("1 approval on an earlier commit.")).toBeTruthy();
        expect(screen.getByRole("status").textContent).toBe("Worth a look");
    });

    it.each(["checks", "standing", "threads", "merge", "comparison"])(
        "answers nothing from the %s it read before, once reading them again has failed",
        (read) => {
            reads[read] = { ...(reads[read] as object), isError: true };

            renderCard();

            expect(screen.getByRole("status").textContent).toBe("Not everything could be read");
        },
    );

    it("reads the threads to their end before it answers for them", () => {
        reads.threads = { ...threadPages({ hasMore: true, status: "ok", threads: [] }), hasNextPage: true };

        renderCard();

        expect(fetchNextPage).toHaveBeenCalledWith({ cancelRefetch: false });
        expect(within(row("Reviews")).getByText("Reading the reviews…")).toBeTruthy();
        expect(screen.getByRole("status").textContent).toBe("Waiting for the latest state");
    });

    it("counts an open comment on the whole change where the host tracks those, and no plain remark", () => {
        const discussions = [
            { isResolvable: true, isResolved: false },
            { isResolvable: true, isResolved: true },
            { isResolvable: false, isResolved: false },
        ];
        const tracked = { groups: { ...(capabilities as { groups: object }).groups, review: { read: NATIVE, resolveDiscussions: NATIVE } } };

        reads.discussions = threadPages({ discussions, hasMore: false, status: "ok" });

        const { unmount } = renderCard({ capabilities: tracked });

        expect(within(row("Reviews")).getByText("2 approvals. 1 unresolved thread.")).toBeTruthy();
        expect(screen.getByRole("status").textContent).toBe("Worth a look");
        unmount();

        // GitHub's comments there stand for themselves: they are not read for the card.
        renderCard();

        expect(within(row("Reviews")).getByText("2 approvals.")).toBeTruthy();
    });

    it("says that the commit of an approval is not known, instead of calling it an earlier one", () => {
        reads.standing = answered({ approvals: 0, changesRequested: 0, complete: true, earlierApprovals: 0, undatedApprovals: 1 });

        renderCard();

        expect(within(row("Reviews")).getByText("1 approval, but for which commit is not known.")).toBeTruthy();
        expect(screen.getByRole("status").textContent).toBe("Worth a look");
    });

    it("reads everything again on demand", () => {
        renderCard();
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

        expect(refresh).toHaveBeenCalledOnce();
    });

    it("has no reviews row on a host that does not offer the read, and can be ready without it", () => {
        reads.standing = { data: undefined, isError: false, isPending: true };
        reads.threads = reads.standing;

        renderCard({ capabilities: { groups: {} } });

        expect(screen.queryByText("Reviews")).toBeNull();
        expect(screen.getByRole("status").textContent).toBe("Nothing in the way");
    });

    it("stays ready through a refresh in the background, and waits only for the answer about a new comparison", () => {
        const { rerender } = renderCard();

        reads.merge = { ...(reads.merge as object), isFetching: true };
        rerender(card({ stale: true }));

        expect(screen.getByRole("status").textContent).toBe("Nothing in the way");

        reads.merge = { ...(reads.merge as object), isPlaceholderData: true };
        rerender(card({ stale: true }));

        expect(screen.getByRole("status").textContent).toBe("Waiting for the latest state");

        reads.merge = answered({ state: "clean" });
        rerender(card({ stale: true, unconfirmed: true }));

        expect(screen.getByRole("status").textContent).toBe("Not everything could be read");
    });

    it("leads from each row to where it is handled", () => {
        reads.checks = answered({ checks: [{ required: true }], rollup: { ...rollup, failing: 2, optionalFailing: 1, state: "failing" } });
        reads.merge = answered({ state: "conflicting" });
        reads.standing = answered({ approvals: 1, changesRequested: 1, complete: true, earlierApprovals: 0, undatedApprovals: 0 });
        reads.threads = threadPages({ hasMore: true, status: "ok", threads: [{ isResolved: false }] });

        renderCard();

        expect(screen.getByRole("status").textContent).toBe("Not ready");
        expect(within(row("Checks")).getByText("2 required checks are failing · 1 optional check failed.")).toBeTruthy();
        expect(within(row("Reviews")).getByText("1 reviewer asks for changes. 1 approval. At least 1 unresolved thread.")).toBeTruthy();

        fireEvent.click(within(row("Checks")).getByRole("button", { name: "Open checks" }));
        fireEvent.click(within(row("Reviews")).getByRole("button", { name: "Open review" }));

        expect(openTab.mock.calls).toEqual([["checks"], ["files"]]);
        expect(within(row("Base branch")).getByRole("link", { name: "Resolve on Host" }).getAttribute("href")).toBe("https://host.example/octo/hello/pull/7");
    });

    it("shows a draft's rows without a merge, and offers no tab the host does not have", () => {
        renderCard({ draft: true, tabs: [] });

        expect(screen.getByRole("status").textContent).toBe("Not ready yet");
        expect(screen.getByText("This pull request is still a draft.")).toBeTruthy();
        expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Refresh"]);
    });
});
