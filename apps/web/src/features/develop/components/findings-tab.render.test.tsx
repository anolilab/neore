/* eslint-disable testing-library/no-node-access -- focus is read off the document */
/** The findings tab: the shelves, the code drawn once with only its hunk open, the dismissal, and the keys. */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Sources, Store, StoreFinding } from "../lib/findings";
import { openCountOf, shelvesOf } from "../lib/findings";
import FindingsTab from "./findings-tab";

const HEAD = "a".repeat(40);
const PATCH = ["@@ -1,2 +1,3 @@", " a", "-b", "+b2", "+c", "@@ -20,2 +21,3 @@", " d", "-e", "+e2", "+f"].join("\n");

const { actions, diff, found, start } = vi.hoisted(() => {
    return {
        actions: { dismissFinding: vi.fn(), dismissThread: vi.fn(), reopenFinding: vi.fn(), undoThread: vi.fn(), addToReview: vi.fn() },
        diff: vi.fn(),
        found: { current: {} as Record<string, unknown> },
        start: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
        "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { _: (message: unknown) => String((message as { message?: string }).message ?? message), locale: "en" }, t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)) };
});

vi.mock("@neore/backend/source-control/capabilities", () => {
    return { isHostCapabilityAvailable: () => true };
});

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer: vi.fn() };
});

vi.mock("../lib/use-findings", () => {
    return {
        useFindings: () => {
            return { ...found.current, ...actions };
        },
    };
});

vi.mock("../lib/use-guide", () => {
    return {
        useGuide: () => {
            return { data: null };
        },
    };
});

vi.mock("../lib/use-start-work", () => {
    return {
        useStartWork: () => {
            return { error: null, isPending: false, run: start };
        },
    };
});

vi.mock("../lib/use-file-text", () => {
    return {
        useFileText: () => {
            return {};
        },
    };
});

vi.mock("../lib/use-is-side-by-side", () => {
    return { useIsSideBySide: () => false };
});

vi.mock("../lib/use-request-noun", () => {
    return {
        useRequestWords: () => {
            return { requestNoun: "pull request" };
        },
    };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { write: (result: { status: string }) => `Refused: ${result.status}` };
        },
    };
});

vi.mock("../lib/use-review", () => {
    return {
        useReviewActions: () => {
            return { reply: { mutateAsync: vi.fn() } };
        },
    };
});

const DRAFT = { body: "Mine", id: "draft-1", line: 2, path: "src/a.ts", side: "new", startLine: null };

vi.mock("../lib/use-reviewed-files", () => {
    return {
        fileKeyOf: (file: { path: string }) => file.path,
        useReviewedFiles: () => {
            return {
                draft: { data: null },
                draftCommitId: HEAD,
                draftGroups: { byFile: new Map([["src/a.ts", [DRAFT]]]), stray: [] },
                files: { data: {}, failure: undefined, hasNextPage: false, isFetchingNextPage: false },
                listed: [{ additions: 2, deletions: 1, patch: PATCH, path: "src/a.ts" }],
                pageOf: new Map(),
                patchBase: "main",
                patchBaseSha: "base",
                patchSha: HEAD,
                reviewable: true,
                reviewCommitId: undefined,
            };
        },
    };
});

vi.mock("./review-diff", () => {
    return {
        default: (props: unknown) => {
            diff(props);

            return <p>code</p>;
        },
    };
});

vi.mock("./comment-item", () => {
    return { default: ({ comment }: { comment: { body: string } }) => <p>{comment.body}</p> };
});

vi.mock("./comment-composer", () => {
    return { default: () => <textarea aria-label="Reply" /> };
});

const finding = (id: string, more: Partial<StoreFinding> = {}): StoreFinding => {
    return {
        arrival: "first",
        body: `Body of ${id}.`,
        firstSeenAt: 1000,
        firstSeenSha: HEAD,
        id,
        inReview: false,
        lastReadSha: HEAD,
        line: 22,
        path: "src/a.ts",
        severity: "should_fix",
        side: "new",
        startLine: null,
        state: "open",
        title: `Title ${id}`,
        ...more,
    };
};

const thread = {
    canResolve: true,
    canUnresolve: true,
    comments: [{ authorLogin: "ada", body: "Please rename this.", createdAt: 5, id: "c1" }],
    id: "t1",
    isOutdated: false,
    isResolved: false,
    line: 2,
    path: "src/a.ts",
    side: "new" as const,
    startLine: null,
};

const READY: Sources = { discussions: "off", store: "ready", threads: "ready" };

const give = (findings: StoreFinding[], threads: (typeof thread)[] = []) => {
    const store: Store = {
        findings,
        reading: {
            at: 1,
            headSha: HEAD,
            leftOut: 0,
            previousHeadSha: null,
            readCount: 3,
            source: "cloud",
            total: 5,
            unread: [{ path: "x.png", state: "no_diff" }],
        },
        threads: [],
    };
    const shelves = shelvesOf({ discussions: [], fallbackTitle: "Comment", store, threads: threads as never });

    found.current = { discussions: [], open: openCountOf(shelves, READY), reading: store.reading, shelves, sources: READY, store, threads };
};

const view = () => (
    <FindingsTab
        address={{ number: 7, repository: "octo/hello" }}
        baseBranch="main"
        baseSha="base"
        capabilities={{} as never}
        headBranch="feat"
        headSha={HEAD}
        hostLabel="Host"
        onOpenFile={vi.fn()}
        onOpenGuide={vi.fn()}
        pullUrl="https://host.example/octo/hello/pull/7"
        requestNoun="pull request"
        showDiff
        stores={undefined as never}
    />
);

beforeEach(() => {
    diff.mockClear();
    start.mockReset();

    for (const mock of Object.values(actions)) {
        mock.mockReset();
    }

    actions.dismissFinding.mockResolvedValue("dismissed");
    actions.reopenFinding.mockResolvedValue("open");
});

const PATTERN_0 = /Title a/u;
const PATTERN_1 = /Title b/u;
const PATTERN_2 = /3 of 5 files were read, up to commit aaaaaaa\. 2 were not\./u;
const PATTERN_3 = /another commit than the one this was read at/u;
const PATTERN_4 = /Dismiss…/u;
const PATTERN_5 = /comes back/u;
const PATTERN_6 = /Note for yourself/u;
const PATTERN_7 = /Your reply was posted, but the thread could not be closed\./u;

describe("FindingsTab", () => {
    it("opens the first finding, draws its code with the whole patch and only its hunk open, and says what was read", () => {
        give([finding("a"), finding("b", { severity: "minor" })]);
        render(view());

        expect(screen.getByRole("button", { name: PATTERN_0 }).getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByRole("button", { name: PATTERN_1 }).getAttribute("aria-expanded")).toBe("false");
        expect(screen.getByText(PATTERN_2)).toBeTruthy();

        const props = diff.mock.calls[0]?.[0] as { part: { hunks: Set<number>; isFirst: boolean }; patch: string; threads: unknown[] } & {
            draftComments: unknown[];
        };

        // A comment added on this code shows under its line.
        expect(props.draftComments).toEqual([DRAFT]);
        expect(props.patch).toBe(PATCH);
        expect([...props.part.hunks]).toEqual([5]);
        expect(props.part.isFirst).toBe(false);
        expect(props.threads).toEqual([]);
    });

    it("shows a thread's comment once, in the row, and its code without the thread", () => {
        give([], [thread]);
        render(view());

        expect(screen.getAllByText("Please rename this.")).toHaveLength(2);
        expect((diff.mock.calls[0]?.[0] as { threads: unknown[] }).threads).toEqual([]);
    });

    it("shows no code for a finding read at another commit, and says so", () => {
        give([finding("a", { lastReadSha: "b".repeat(40) })]);
        render(view());

        expect(diff).not.toHaveBeenCalled();
        expect(screen.getByText(PATTERN_3)).toBeTruthy();
        expect(screen.getByText("not read again since bbbbbbb")).toBeTruthy();
    });

    it("dismisses with a reason and says that only the person sees it, then puts Undo in focus", async () => {
        give([finding("a")]);
        render(view());

        fireEvent.click(screen.getByRole("button", { name: PATTERN_4 }));

        expect(screen.getByText("Only you see this.")).toBeTruthy();
        expect(screen.queryByText(PATTERN_5)).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Dismiss it" }));

        await waitFor(() => expect(actions.dismissFinding).toHaveBeenCalledWith("a", "not_a_problem", ""));
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Undo" })));
    });

    it("shows the reply that will be posted for a thread, before it is sent", () => {
        give([], [thread]);
        render(view());

        fireEvent.click(screen.getByRole("button", { name: PATTERN_4 }));

        expect(screen.getByText("Your reason is posted as a reply and the thread is closed.")).toBeTruthy();
        expect(screen.getByText("This is not a problem here.")).toBeTruthy();
    });

    it("moves with J and K, asks why with D, and leaves the keys to a field", () => {
        give([finding("a"), finding("b")]);
        render(view());

        const first = screen.getByRole("button", { name: PATTERN_0 });
        const second = screen.getByRole("button", { name: PATTERN_1 });

        first.focus();
        fireEvent.keyDown(first, { key: "j" });

        expect(second.getAttribute("aria-expanded")).toBe("true");
        expect(document.activeElement).toBe(second);

        fireEvent.keyDown(second, { key: "k" });
        expect(document.activeElement).toBe(first);

        fireEvent.keyDown(first, { key: "d" });
        expect(screen.getByText("Why is this not to be fixed here?")).toBeTruthy();

        const note = screen.getByRole("textbox", { name: PATTERN_6 });

        fireEvent.keyDown(note, { key: "j" });
        fireEvent.keyDown(note, { key: "f" });

        expect(start).not.toHaveBeenCalled();
        expect(document.activeElement).not.toBe(second);
    });

    it("acts with F on the finding it moved to, and leaves a modified press alone", async () => {
        give([finding("a")]);
        render(view());

        const first = screen.getByRole("button", { name: PATTERN_0 });

        fireEvent.keyDown(first, { ctrlKey: true, key: "f" });
        expect(start).not.toHaveBeenCalled();

        fireEvent.keyDown(first, { key: "f" });
        await waitFor(() => expect(start).toHaveBeenCalledOnce());
    });

    it("says that a resolve failed after the reply, and offers to close the thread again", async () => {
        give([], [thread]);
        actions.dismissThread.mockResolvedValue({ kind: "failed", reason: null, stage: "resolve", status: "host_error" });
        render(view());

        fireEvent.click(screen.getByRole("button", { name: PATTERN_4 }));
        fireEvent.click(screen.getByRole("button", { name: "Dismiss it" }));

        const alert = await screen.findByRole("alert");

        expect(within(alert).getByText(PATTERN_7)).toBeTruthy();
        expect(within(alert).getByRole("button", { name: "Close it again" })).toBeTruthy();
    });

    it("says nothing was posted when the reply itself was refused", async () => {
        give([], [thread]);
        actions.dismissThread.mockResolvedValue({ kind: "failed", reason: null, stage: "reply", status: "forbidden" });
        render(view());

        fireEvent.click(screen.getByRole("button", { name: PATTERN_4 }));
        fireEvent.click(screen.getByRole("button", { name: "Dismiss it" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Nothing was posted. Refused: forbidden");
    });
});
