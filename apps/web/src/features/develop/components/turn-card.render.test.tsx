/** The card says whose turn it is and what is in the way; a row that could not be read says so and keeps it from reading as clear. */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Ref } from "react";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TurnCardHandle } from "./turn-card";
import TurnCard from "./turn-card";

const { prefill, reads, refresh, startWork } = vi.hoisted(() => {
    return {
        prefill: vi.fn(),
        reads: { checks: {}, comparison: {}, draft: {}, findings: {}, guide: {}, merge: {}, standing: {}, status: {} } as Record<string, unknown>,
        refresh: vi.fn(),
        startWork: vi.fn(),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
        "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return {
                i18n: {
                    _: (message: unknown) => String((message as { id?: string }).id ?? (message as { message?: string }).message ?? message),
                    locale: "en",
                },
                t: text,
            };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        // What the prompt of an agent is made of: the message keeps its values.
        msg: (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) => {
            return { id: "message" in strings ? strings.message : String.raw({ raw: strings }, ...values) };
        },
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)),
    };
});

vi.mock("../lib/use-develop", () => {
    return {
        useBranchComparison: () => reads.comparison,
        usePullRequestChecks: () => reads.checks,
        usePullRequestStatus: () => {
            return { refetch: async () => await reads.status };
        },
    };
});

vi.mock("../lib/use-guide", () => {
    return { useGuide: () => reads.guide };
});

vi.mock("../lib/use-start-work", () => {
    return {
        useStartWork: () => {
            return { error: null, isPending: false, run: startWork };
        },
    };
});

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer: prefill };
});

// What is open among Neore's findings and the threads and comments left on the host is counted once, by the page's provider; its own tests read the sources.
vi.mock("../lib/findings-context", () => {
    return { useFoundFindings: () => reads.findings };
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
    return { useReviewDraft: () => reads.draft, useReviewStanding: () => reads.standing };
});

// The card lends the merge its action row only while merging is the next thing to do.
vi.mock("./merge-panel", async () => {
    const { createPortal } = await import("react-dom");

    return {
        default: ({ actionSlot, primary }: { actionSlot: HTMLElement | null; primary: string | null }) =>
            actionSlot === null
                ? null
                : createPortal(
                      <button data-primary={String(primary)} type="button">
                          Squash and merge
                      </button>,
                      actionSlot,
                  ),
    };
});

vi.mock("./review-panel", () => {
    return { default: () => <textarea aria-label="Summary" /> };
});

vi.mock("./work-on-pull-request", () => {
    return { default: () => <p>Chats list</p> };
});

vi.mock("./approve-action", () => {
    return { default: () => <button type="button">Approve</button> };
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

const ALL_CLEAR_TEXT = /All required checks passed\. No findings are open\. 2 approvals\. No conflicts, and up to date with main\./u;
const NOT_APPROVED = /No one has approved this yet\./u;
const TWO_APPROVALS = /2 approvals\./u;
const NOT_READ_YET = /Neore has not read this pull request yet\. No comments are open\./u;
const WORTH_A_LOOK = /Worth a look/u;
const READ_ONE_OF_THREE = /You have read 1 of 3 steps\./u;
const EARLIER_READING = /read an earlier commit, not this one/u;
const PART_READING = /in the 9 of 12 files that were read/u;
const COMPUTER_READING = /Which files were read is not known/u;
const NO_FINDINGS_OPEN = /No findings are open\./u;
const HOST_RULES = /Host has rules this pull request does not meet yet\. Nobody has approved it yet\./u;
const openTab = vi.fn<(tab: string, startAt?: number) => void>();

const card = (props: {
    asked?: string[];
    capabilities?: unknown;
    draft?: boolean;
    isCompact?: boolean;
    ref?: Ref<TurnCardHandle>;
    requestNoun?: string;
    stale?: boolean;
    tabs?: ReadonlyArray<string>;
    unconfirmed?: boolean;
}) => (
    <TurnCard
        address={{ number: 7, repository: "octo/hello" }}
        asked={props.asked ?? []}
        authorLogin="octo"
        baseBranch="main"
        baseSha="base1"
        capabilities={(props.capabilities ?? capabilities) as never}
        draft={props.draft ?? false}
        headBranch="feat/cache"
        headSha={"a".repeat(40)}
        hostLabel="Host"
        isCompact={props.isCompact ?? false}
        mergeState="clean"
        onEditReviewers={() => undefined}
        onOpenTab={(tab, startAt) => {
            if (!(props.tabs ?? ["checks", "files", "findings", "guide"]).includes(tab)) {
                return undefined;
            }

            return () => (startAt === undefined ? openTab(tab) : openTab(tab, startAt));
        }}
        pullUrl="https://host.example/octo/hello/pull/7"
        ref={props.ref}
        requestNoun={props.requestNoun ?? "pull request"}
        stale={props.stale ?? false}
        state="open"
        summary={[null, () => undefined]}
        unconfirmed={props.unconfirmed ?? false}
    />
);
const renderCard = (props: Parameters<typeof card>[0] = {}) => render(card(props));

/** What `useFindings` answers: every source read, nothing open, and a reading of the change. */
const findingsRead = (
    more: { open?: { count: number; mustFix: number; state: string }; reading?: unknown; sources?: Record<string, string> } = {},
): Record<string, unknown> => {
    return {
        open: { count: 0, mustFix: 0, state: "known" },
        reading: { headSha: "a".repeat(40), leftOut: 0, readCount: 12, total: 12, unread: [] },
        shelves: { dismissed: [], open: [], settled: [], sinceLastPush: 0 },
        sources: { discussions: "off", store: "ready", threads: "ready" },
        ...more,
    };
};

const row = (label: string) => screen.getAllByRole("listitem").find((item) => within(item).queryByText(label) !== null) as HTMLElement;

const say = () => screen.getByRole("heading", { level: 3 }).textContent;

const asAuthor = () => {
    reads.standing = answered({
        approvals: 1,
        changesRequested: 0,
        complete: true,
        earlierApprovals: 0,
        undatedApprovals: 0,
        viewer: { login: "octo", verdict: "none" },
    });
};

const isOutline = (button: HTMLElement) => !button.className.includes("bg-primary ");

const withVerdicts = {
    groups: {
        ...(capabilities as { groups: object }).groups,
        review: { read: NATIVE, verdictApprove: NATIVE, verdictComment: NATIVE },
    },
};

describe("TurnCard", () => {
    beforeEach(() => {
        openTab.mockClear();
        prefill.mockClear();
        refresh.mockClear();
        startWork.mockReset();
        reads.checks = answered({ checks: [{ required: true }], rollup });
        reads.comparison = answered({ behindBy: 0 });
        reads.draft = { data: null };
        reads.findings = findingsRead();
        reads.guide = { data: null };
        reads.merge = answered({ state: "clean" });
        reads.status = { data: undefined };
        reads.standing = answered({ approvals: 2, changesRequested: 0, complete: true, earlierApprovals: 0, undatedApprovals: 0, viewer: null });
    });

    it("calls a pull request clear when every row was read and nothing holds it, with the merge filled and the reasons under it", () => {
        renderCard();

        expect(say()).toBe("Nothing is in the way");
        expect(screen.getByText(ALL_CLEAR_TEXT)).toBeTruthy();
        expect(screen.getByRole("button", { name: "Squash and merge" }).dataset.primary).toBe("merge");
    });

    it.each([
        ["checks", "Checks", "Could not read the checks."],
        ["standing", "Reviews", "Could not read the reviews."],
        ["merge", "Base branch", "Could not read whether this merges cleanly into main."],
        ["comparison", "Base branch", "No conflicts. Could not read how far this is behind main."],
    ])("says when the %s read was refused, and is then not clear", (read, label, text) => {
        reads[read] = REFUSED;

        renderCard();

        expect(within(row(label)).getByText(text)).toBeTruthy();
        expect(say()).toBe("Not known whether this can merge");
        expect(screen.getByRole("button", { name: "Read them again" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Squash and merge" })).toBeNull();
    });

    it.each([
        [
            "never read",
            { open: { count: 0, mustFix: 0, state: "unknown" }, sources: { store: "ready", threads: "failed" } },
            "Could not read the review threads.",
        ],
        [
            "read in part, and none found",
            { open: { count: 0, mustFix: 0, state: "unknown" }, sources: { store: "ready", threads: "partial" } },
            "Only the first of the review threads were read.",
        ],
    ])("is not clear while the review threads were %s, and the findings row says so, not the reviews row", (_name, read, text) => {
        reads.findings = findingsRead(read);

        renderCard();

        expect(within(row("Findings")).getByText(text)).toBeTruthy();
        expect(screen.getByText(TWO_APPROVALS)).toBeTruthy();
        expect(say()).toBe("Not known whether this can merge");
    });

    it("keeps what it found when a source failed, says at least, and offers to read again instead of the merge", () => {
        reads.findings = findingsRead({ open: { count: 2, mustFix: 0, state: "at_least" }, sources: { store: "ready", threads: "partial" } });
        asAuthor();

        renderCard();

        expect(within(row("Findings")).getByText("At least 2 are open. Only the first of the review threads were read.")).toBeTruthy();
        expect(say()).toBe("Not known whether this can merge");
        expect(screen.getByRole("button", { name: "Read them again" })).toBeTruthy();
    });

    it("says that Neore has not read the change, without holding the merge", () => {
        reads.findings = findingsRead({ reading: null });

        renderCard();

        expect(screen.getByText(NOT_READ_YET)).toBeTruthy();
        expect(say()).toBe("Nothing is in the way");
    });

    it("does not present an approval of an earlier commit as one of this commit", () => {
        reads.standing = answered({ approvals: 0, changesRequested: 0, complete: true, earlierApprovals: 1, undatedApprovals: 0, viewer: null });

        renderCard();

        expect(within(row("Reviews")).getByText("1 approval on an earlier commit.")).toBeTruthy();
        expect(within(row("Reviews")).getByText(WORTH_A_LOOK)).toBeTruthy();
        expect(say()).toBe("1 thing is worth a look");
        // Nothing holds the merge: it stays the next thing to do.
        expect(screen.getByRole("button", { name: "Squash and merge" }).dataset.primary).toBe("merge");
    });

    it.each(["checks", "standing", "merge", "comparison"])("answers nothing from the %s it read before, once reading them again has failed", (read) => {
        reads[read] = { ...(reads[read] as object), isError: true };

        renderCard();

        expect(say()).toBe("Not known whether this can merge");
    });

    it("counts the open threads and comments once, in the findings row, and the reviews row speaks of verdicts only", () => {
        reads.findings = findingsRead({ open: { count: 1, mustFix: 0, state: "known" } });

        renderCard();

        expect(within(row("Findings")).getByText("1 is open.")).toBeTruthy();
        expect(screen.getByText(TWO_APPROVALS)).toBeTruthy();
        expect(say()).toBe("1 thing is worth a look");
    });

    it("says that the commit of an approval is not known, instead of calling it an earlier one", () => {
        reads.standing = answered({ approvals: 0, changesRequested: 0, complete: true, earlierApprovals: 0, undatedApprovals: 1, viewer: null });

        renderCard();

        expect(within(row("Reviews")).getByText("1 approval, but for which commit is not known.")).toBeTruthy();
    });

    it("says that no one has approved yet as a note that does not hold the merge", () => {
        reads.standing = answered({ approvals: 0, changesRequested: 0, complete: true, earlierApprovals: 0, undatedApprovals: 0, viewer: null });

        renderCard();

        expect(say()).toBe("Nothing is in the way");
        expect(screen.getByText(NOT_APPROVED)).toBeTruthy();
    });

    it("reads everything again on demand", async () => {
        const user = userEvent.setup();

        renderCard();
        await user.click(screen.getByRole("button", { name: "Refresh" }));

        expect(refresh).toHaveBeenCalledOnce();
    });

    it("has no reviews row on a host that does not offer the read, and can be clear without it", () => {
        reads.standing = { data: undefined, isError: false, isPending: true };

        renderCard({ capabilities: { groups: {} } });

        expect(screen.queryByText("Reviews")).toBeNull();
        expect(say()).toBe("Nothing is in the way");
    });

    it("stays clear through a refresh in the background, and waits only for the answer about a new comparison", () => {
        const { rerender } = renderCard();

        reads.merge = { ...(reads.merge as object), isFetching: true };
        rerender(card({ stale: true }));

        expect(say()).toBe("Nothing is in the way");

        reads.merge = { ...(reads.merge as object), isPlaceholderData: true };
        rerender(card({ stale: true }));

        expect(say()).toBe("Reading what holds this pull request…");

        reads.merge = answered({ state: "clean" });
        rerender(card({ stale: true, unconfirmed: true }));

        expect(say()).toBe("Not known whether this can merge");
        expect(within(row("This page")).getByText("What you see may be out of date.")).toBeTruthy();
    });

    it("counts what was read, leads each row to where it is handled, and makes the first of them the next action", async () => {
        const user = userEvent.setup();

        reads.checks = answered({ checks: [{ required: true }], rollup: { ...rollup, failing: 2, optionalFailing: 1, state: "failing" } });
        reads.merge = answered({ state: "conflicting" });
        reads.standing = answered({ approvals: 1, changesRequested: 1, complete: true, earlierApprovals: 0, undatedApprovals: 0, viewer: null });
        reads.standing = answered({
            approvals: 1,
            changesRequested: 1,
            complete: true,
            earlierApprovals: 0,
            undatedApprovals: 0,
            viewer: { login: "octo", verdict: "none" },
        });

        renderCard();

        expect(say()).toBe("3 things are in the way");
        expect(within(row("Checks")).getByText("2 required checks are failing · 1 optional check failed.")).toBeTruthy();
        expect(within(row("Reviews")).getByText("1 reviewer asks for changes. 1 approval.")).toBeTruthy();
        expect(isOutline(screen.getByRole("button", { name: "Fix the failing checks with an agent" }))).toBe(false);

        await user.click(within(row("Checks")).getByRole("button", { name: "Open checks" }));
        await user.click(within(row("Reviews")).getByRole("button", { name: "Open review" }));

        expect(openTab.mock.calls).toEqual([["checks"], ["files"]]);
        expect(within(row("Base branch")).getByRole("link", { name: "Resolve on Host" }).getAttribute("href")).toBe("https://host.example/octo/hello/pull/7");
        expect(screen.queryByRole("button", { name: "Squash and merge" })).toBeNull();
    });

    it("leads the findings row to the findings tab", async () => {
        const user = userEvent.setup();

        asAuthor();
        reads.findings = findingsRead({ open: { count: 4, mustFix: 1, state: "known" } });
        renderCard();

        expect(say()).toBe("1 thing is in the way");
        expect(within(row("Findings")).getByText("4 are open. 1 of them must be fixed.")).toBeTruthy();

        await user.click(within(row("Findings")).getByRole("button", { name: "Open findings" }));

        expect(openTab).toHaveBeenCalledWith("findings");
    });

    it("starts work and puts the prompt into that chat's composer with the agent, never sending it", async () => {
        const user = userEvent.setup();

        reads.checks = answered({ checks: [{ required: true }], rollup: { ...rollup, failing: 1, state: "failing" } });
        // What the host says is in the way, read again at the moment of the press.
        reads.status = {
            data: {
                baseBranch: "main",
                changeRequests: [],
                changeRequestsMore: 0,
                conflicting: false,
                failingChecks: ["ci"],
                failingChecksMore: 0,
                headBranch: "feat/cache",
                number: 7,
                repository: "octo/hello",
                state: "open",
                status: "ok",
                title: "Add a cache",
                unlistedChecks: 0,
                unresolvedDiscussions: [],
                unresolvedDiscussionsMore: 0,
                unresolvedDiscussionsUnread: false,
                url: "https://host.example/octo/hello/pull/7",
            },
        };
        asAuthor();
        startWork.mockImplementation(async (before: (threadId: string) => Promise<void>) => await before("thread-1"));

        renderCard({ requestNoun: "merge request" });
        await user.click(screen.getByRole("button", { name: "Fix the failing checks with an agent" }));

        await waitFor(() => expect(startWork).toHaveBeenCalledOnce());
        // The word for the change is the host's, as the page was given it.
        expect(prefill).toHaveBeenCalledWith("thread-1", expect.stringContaining("Fix the failing checks on merge request octo/hello#7."), expect.any(String));
    });

    it("is one line beside a tab with work of its own, keeps its parts mounted, and opens on request", async () => {
        const user = userEvent.setup();

        reads.checks = answered({ checks: [{ required: true }], rollup: { ...rollup, failing: 1, state: "failing" } });

        renderCard({ capabilities: withVerdicts, isCompact: true });

        expect(say()).toBe("1 thing is in the way");
        expect(screen.queryByRole("button", { name: "Open checks" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Your review" })).toBeNull();
        expect(screen.getByLabelText("Summary")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Details" }));

        expect(screen.getAllByRole("button", { name: "Open checks" }).length).toBeGreaterThan(0);
        expect(screen.getByRole("button", { name: "Your review" })).toBeTruthy();
    });

    it.each([
        ["a reading of another commit", { reading: { headSha: "b".repeat(40), leftOut: 0, readCount: 12, total: 12, unread: [] } }, EARLIER_READING],
        [
            "a reading of part of the files",
            { reading: { headSha: "a".repeat(40), leftOut: 0, readCount: 9, total: 12, unread: [{ path: "x", state: "cut" }] } },
            PART_READING,
        ],
        ["a reading on a computer", { reading: { headSha: "a".repeat(40), leftOut: 0, readCount: null, total: 0, unread: [] } }, COMPUTER_READING],
    ])("does not call %s fine, but a note that says what it covered", (_name, read, text) => {
        reads.findings = findingsRead(read);

        renderCard();

        expect(screen.getByText(text)).toBeTruthy();
        expect(screen.queryByText("No findings are open.")).toBeNull();
    });

    it("counts files left out on purpose as read", () => {
        reads.findings = findingsRead({
            reading: {
                headSha: "a".repeat(40),
                leftOut: 0,
                readCount: 10,
                total: 12,
                unread: [
                    { path: "a", state: "mechanical" },
                    { path: "b", state: "mechanical" },
                ],
            },
        });

        renderCard();

        expect(screen.getByText(NO_FINDINGS_OPEN)).toBeTruthy();
    });

    it("names the host's rules when it holds the merge, and says apart that nobody has approved", () => {
        reads.merge = answered({ state: "blocked" });
        reads.standing = answered({ approvals: 0, changesRequested: 0, complete: true, earlierApprovals: 0, undatedApprovals: 0, viewer: null });

        renderCard();

        expect(say()).toBe("Waiting for Host's rules");
        expect(screen.getByText(HOST_RULES)).toBeTruthy();
    });

    it("keeps the filled button for no one while the card is one line, with its details open too", async () => {
        const user = userEvent.setup();

        renderCard({ isCompact: true });
        await user.click(screen.getByRole("button", { name: "Details" }));

        expect(screen.getByRole("button", { name: "Squash and merge" }).dataset.primary).toBe("null");
    });

    it("opens the review where the page asks for it, and takes focus there, even when the card is one line", async () => {
        const handle = createRef<TurnCardHandle>();

        renderCard({ capabilities: withVerdicts, isCompact: true, ref: handle });

        const box = screen.getByLabelText("Summary", { selector: "textarea" });

        // eslint-disable-next-line testing-library/no-node-access -- the part's `hidden` attribute is read off an ancestor
        expect(box.closest("[hidden]")).not.toBeNull();

        act(() => handle.current?.openReview());

        // eslint-disable-next-line testing-library/no-node-access -- the part's `hidden` attribute is read off an ancestor
        expect(box.closest("[hidden]")).toBeNull();
        expect(document.activeElement?.contains(box)).toBe(true);
    });

    describe("for a reviewer", () => {
        const asReviewer = (verdict = "none") => {
            reads.standing = answered({
                approvals: 0,
                changesRequested: 0,
                complete: true,
                earlierApprovals: 0,
                undatedApprovals: 0,
                viewer: { login: "rev", verdict },
            });
        };

        it("says whose turn it is, and leads to the guide or the files", async () => {
            const user = userEvent.setup();

            asReviewer();
            reads.checks = answered({ checks: [{ required: true }], rollup: { ...rollup, failing: 1, state: "failing" } });

            const { unmount } = renderCard({ asked: ["rev"], capabilities: withVerdicts });

            expect(say()).toBe("octo waits for your review");
            expect(screen.getByText("1 other thing is in the way, for octo.")).toBeTruthy();
            await user.click(screen.getByRole("button", { name: "Read the files" }));
            expect(openTab).toHaveBeenCalledWith("files");
            unmount();

            renderCard({ capabilities: withVerdicts });

            expect(say()).toBe("You have not reviewed this version yet");
        });

        it("goes on with the next step of a guide for this head, and says how far the reader is", async () => {
            const user = userEvent.setup();

            asReviewer();
            reads.guide = {
                data: {
                    freshness: "current",
                    guide: { headSha: "a".repeat(40), readStops: ["s1"], status: "ready", stops: [{ id: "s1" }, { id: "s2" }, { id: "s3" }] },
                },
            };

            renderCard({ asked: ["rev"], capabilities: withVerdicts });

            expect(screen.getByText(READ_ONE_OF_THREE)).toBeTruthy();
            await user.click(screen.getByRole("button", { name: "Go on with step 2" }));
            // The guide opens at the step the button names.
            expect(openTab).toHaveBeenCalledWith("guide", 2);
        });

        it.each([
            ["changes_requested", "You asked for changes"],
            ["earlier_approval", "You approved an earlier version, not this one"],
            ["earlier_changes_requested", "New commits since you asked for changes"],
            ["unknown", "Not known whether you reviewed this version"],
        ])("says what the reader's own %s means for this version", (verdict, text) => {
            asReviewer(verdict);

            renderCard({ asked: ["rev"], capabilities: withVerdicts });

            expect(say()).toBe(text);
        });

        it("keeps the review panel mounted while it is shut, opens it, and moves focus to it", async () => {
            const user = userEvent.setup();

            asReviewer();

            renderCard({ asked: ["rev"], capabilities: withVerdicts });

            const box = screen.getByLabelText("Summary", { selector: "textarea" });

            // The part is hidden, not unmounted: that is what the test is about.
            // eslint-disable-next-line testing-library/no-node-access -- the part's `hidden` attribute is read off an ancestor
            expect(box.closest("[hidden]")).not.toBeNull();

            // repo-rule-disable-next-line fire-event-for-user-input -- the part is hidden, so a person cannot type into the box yet
            fireEvent.change(box, { target: { value: "kept" } });
            await user.click(screen.getByRole("button", { name: "Finish my review" }));

            // eslint-disable-next-line testing-library/no-node-access -- the part's `hidden` attribute is read off an ancestor
            await waitFor(() => expect(box.closest("[hidden]")).toBeNull());
            expect((screen.getByLabelText("Summary") as HTMLTextAreaElement).value).toBe("kept");

            await waitFor(() => expect(document.activeElement?.contains(box)).toBe(true));
            // While the review is open its submit is the filled button: the next action steps back.
            expect(isOutline(screen.getByRole("button", { name: "Read the files" }))).toBe(true);
        });
    });
});
