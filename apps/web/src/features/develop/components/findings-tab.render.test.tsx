/* eslint-disable testing-library/no-node-access -- focus is read off the document */
/** The findings tab: the shelves, the code drawn once with only its hunk open, the dismissal, and the keys. */

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Sources, Store, StoreFinding } from "../lib/findings";
import { openCountOf, shelvesOf } from "../lib/findings";
import FindingsTab, { FindingsLabel } from "./findings-tab";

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

vi.mock("../lib/findings-context", () => {
    return {
        useFoundFindings: () => {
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
                threadGroups: { byFile: new Map(), stray: [] },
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

const give = (findings: StoreFinding[], threads: (typeof thread)[] = [], previousHeadSha: string | null = null, recorded: Store["threads"] = []) => {
    const store: Store = {
        findings,
        reading: {
            at: 1,
            headSha: HEAD,
            leftOut: 0,
            previousHeadSha,
            readCount: 3,
            source: "cloud",
            total: 5,
            unread: [{ path: "x.png", state: "no_diff" }],
        },
        threads: recorded,
    };
    const shelves = shelvesOf({ discussions: [], fallbackTitle: "Comment", store, threads: threads as never });

    found.current = { discussions: [], open: openCountOf(shelves, READY), reading: store.reading, shelves, sources: READY, store, threads };
};

const view = (headSha = HEAD) => (
    <FindingsTab
        address={{ number: 7, repository: "octo/hello" }}
        baseBranch="main"
        baseSha="base"
        capabilities={{} as never}
        headBranch="feat"
        headSha={headSha}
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

const TITLE_A = /Title a/u;
const TITLE_B = /Title b/u;
const FILES_READ = /3 of 5 files were read, up to commit aaaaaaa\. 2 were not\./u;
const OTHER_COMMIT = /another commit than the one this was read at/u;
const DISMISS_BUTTON = /Dismiss…/u;
const COMES_BACK = /comes back/u;
const NOTE_FIELD = /Note for yourself/u;

describe("FindingsLabel", () => {
    it("shows no 0 before the first reading, and counts once there is something to count", () => {
        give([]);

        const { container, rerender } = render(<FindingsLabel />);

        expect(container.textContent).toBe("Findings 0, 0 open");

        found.current = { ...found.current, reading: null };
        rerender(<FindingsLabel />);

        expect(container.textContent).toBe("Findings");

        give([], [thread]);
        found.current = { ...found.current, reading: null };
        rerender(<FindingsLabel />);

        expect(container.textContent).toBe("Findings 1, 1 open");
    });
});

describe("FindingsTab", () => {
    it("says how many are new since the last push, and not once another push has come since the reading", () => {
        give([finding("a", { arrival: "new" })], [], "earlier");

        const { rerender } = render(view());

        expect(screen.getByText("1 is new since the last push")).toBeTruthy();

        rerender(view("c".repeat(40)));

        expect(screen.queryByText("1 is new since the last push")).toBeNull();
    });

    it("opens the first finding, draws its code with the whole patch and only its hunk open, and says what was read", () => {
        give([finding("a"), finding("b", { severity: "minor" })]);
        render(view());

        expect(screen.getByRole("button", { name: TITLE_A }).getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByRole("button", { name: TITLE_B }).getAttribute("aria-expanded")).toBe("false");
        expect(screen.getByText(FILES_READ)).toBeTruthy();

        const props = diff.mock.calls[0]?.[0] as {
            draftComments: unknown[];
        } & { part: { hunks: Set<number>; isFirst: boolean }; patch: string; threads: unknown[] };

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
        expect(screen.getByText(OTHER_COMMIT)).toBeTruthy();
        expect(screen.getByText("not read again since bbbbbbb")).toBeTruthy();
    });

    it("dismisses with a reason and says that only the person sees it, then puts Undo in focus", async () => {
        const user = userEvent.setup();

        give([finding("a")]);
        render(view());

        await user.click(screen.getByRole("button", { name: DISMISS_BUTTON }));

        expect(screen.getByText("Only you see this.")).toBeTruthy();
        expect(screen.queryByText(COMES_BACK)).toBeNull();

        await user.click(screen.getByRole("button", { name: "Dismiss it" }));

        await waitFor(() => expect(actions.dismissFinding).toHaveBeenCalledWith("a", "not_a_problem", ""));
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Undo" })));
    });

    it("shows the reply that will be posted for a thread, before it is sent", async () => {
        const user = userEvent.setup();

        give([], [thread]);
        render(view());

        await user.click(screen.getByRole("button", { name: DISMISS_BUTTON }));

        expect(screen.getByText("Your reason is posted as a reply and the thread is closed.")).toBeTruthy();
        expect(screen.getByText("This is not a problem here.")).toBeTruthy();
    });

    it("moves with J and K, asks why with D, and leaves the keys to a field", async () => {
        const user = userEvent.setup();

        give([finding("a"), finding("b")]);
        render(view());

        const first = screen.getByRole("button", { name: TITLE_A });
        const second = screen.getByRole("button", { name: TITLE_B });

        first.focus();
        await user.keyboard("j");

        expect(second.getAttribute("aria-expanded")).toBe("true");
        // Only one finding is open at a time.
        expect(first.getAttribute("aria-expanded")).toBe("false");
        expect(second.getAttribute("aria-current")).toBe("true");
        expect(first.getAttribute("aria-current")).toBeNull();
        expect(document.activeElement).toBe(second);

        await user.keyboard("k");
        expect(document.activeElement).toBe(first);

        await user.keyboard("d");
        expect(screen.getByText("Why is this not to be fixed here?")).toBeTruthy();

        const note = screen.getByRole("textbox", { name: NOTE_FIELD });

        note.focus();
        await user.keyboard("jf");

        expect(start).not.toHaveBeenCalled();
        expect(document.activeElement).not.toBe(second);
    });

    it("puts focus on the first reason when the form opens, and back on the row when it is cancelled", async () => {
        const user = userEvent.setup();

        give([finding("a")]);
        render(view());

        await user.click(screen.getByRole("button", { name: DISMISS_BUTTON }));
        expect(document.activeElement).toBe(screen.getAllByRole("radio")[0]);
        expect(screen.getByRole("radiogroup", { name: "Why is this not to be fixed here?" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Keep it open" }));
        expect(document.activeElement).toBe(screen.getByRole("button", { name: TITLE_A }));
    });

    it("leaves F, R and D alone outside a row, and hears them on the panel of the tab", async () => {
        const user = userEvent.setup();

        give([finding("a")]);
        render(
            <div aria-label="Findings" data-view="findings" role="tabpanel" tabIndex={-1}>
                {view()}
            </div>,
        );

        screen.getByRole("button", { name: "Which ones?" }).focus();
        await user.keyboard("fd");

        expect(start).not.toHaveBeenCalled();
        expect(screen.queryByText("Why is this not to be fixed here?")).toBeNull();

        // On the panel itself, where the card leads, they act on the one marked as current.
        screen.getByRole("tabpanel").focus();
        await user.keyboard("d");

        expect(screen.getByText("Why is this not to be fixed here?")).toBeTruthy();
    });

    it("keeps an open finding that holds a typed reason when another is opened", async () => {
        const user = userEvent.setup();

        give([finding("a"), finding("b")]);
        render(view());

        await user.click(screen.getByRole("button", { name: DISMISS_BUTTON }));
        await user.click(screen.getByRole("button", { name: TITLE_B }));

        expect(screen.getByRole("button", { name: TITLE_A }).getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByRole("button", { name: TITLE_B }).getAttribute("aria-expanded")).toBe("true");
    });

    it("acts with F on the finding it moved to, and leaves a modified press alone", async () => {
        const user = userEvent.setup();

        give([finding("a")]);
        render(view());

        const first = screen.getByRole("button", { name: TITLE_A });

        first.focus();
        await user.keyboard("{Control>}f{/Control}");
        expect(start).not.toHaveBeenCalled();

        await user.keyboard("f");
        await waitFor(() => expect(start).toHaveBeenCalledOnce());
    });

    it("closes the form after a failed close, and keeps one block with one button that closes the thread", async () => {
        const user = userEvent.setup();

        give([], [thread]);
        actions.dismissThread.mockResolvedValueOnce({ kind: "failed", reason: null, stage: "resolve", status: "host_error" });
        render(view());

        await user.click(screen.getByRole("button", { name: DISMISS_BUTTON }));
        await user.click(screen.getByRole("button", { name: "Dismiss it" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Refused: host_error");
        expect(screen.getByText("Your reason is posted, the thread is still open.")).toBeTruthy();
        expect(screen.queryByText("Why is this not to be fixed here?")).toBeNull();
        expect(screen.queryByRole("button", { name: "Close it again" })).toBeNull();

        actions.dismissThread.mockResolvedValueOnce({ kind: "ok" });
        await user.click(screen.getByRole("button", { name: "Close the thread" }));

        await waitFor(() => expect(actions.dismissThread).toHaveBeenCalledTimes(2));
        expect(actions.dismissThread.mock.calls[1]?.[0]).toMatchObject({ reason: "not_a_problem", threadId: "t1" });
    });

    it("closes the form as soon as the store says the reason is posted, before the dismissal has answered", async () => {
        const user = userEvent.setup();

        give([], [thread]);
        // Not answered in this test: the store says the reason is posted before the host has.
        actions.dismissThread.mockReturnValue(
            new Promise(() => {
                // No answer in this test.
            }),
        );

        const { rerender } = render(view());

        await user.click(screen.getByRole("button", { name: DISMISS_BUTTON }));
        await user.click(screen.getByRole("button", { name: "Dismiss it" }));
        expect(screen.getByText("Why is this not to be fixed here?")).toBeTruthy();

        give([], [thread], null, [{ at: 1, note: "", reason: "not_a_problem", threadId: "t1" }]);
        rerender(view());

        expect(screen.getByText("Your reason is posted, the thread is still open.")).toBeTruthy();
        expect(screen.queryByText("Why is this not to be fixed here?")).toBeNull();
    });

    it("says nothing was posted when the reply itself was refused", async () => {
        const user = userEvent.setup();

        give([], [thread]);
        actions.dismissThread.mockResolvedValue({ kind: "failed", reason: null, stage: "reply", status: "forbidden" });
        render(view());

        await user.click(screen.getByRole("button", { name: DISMISS_BUTTON }));
        await user.click(screen.getByRole("button", { name: "Dismiss it" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Nothing was posted. Refused: forbidden");
    });

    describe("two threads at once", () => {
        const SECOND = { ...thread, comments: [{ authorLogin: "bob", body: "Second thread.", createdAt: 4, id: "c2" }], id: "t2", line: 22 };
        let ends: ((outcome?: unknown) => void)[];
        const inRow = (id: string) => within(document.querySelector<HTMLElement>(`[data-finding-row="${CSS.escape(`thread:${id}`)}"]`)!);
        const openFormOf = async (user: ReturnType<typeof userEvent.setup>, id: string) => {
            if (inRow(id).queryByRole("button", { name: DISMISS_BUTTON }) === null) {
                await user.click(document.querySelector<HTMLElement>(`[id="${CSS.escape(`finding-row-thread:${id}`)}"]`)!);
            }

            await user.click(inRow(id).getByRole("button", { name: DISMISS_BUTTON }));
        };

        beforeEach(() => {
            ends = [];
            actions.dismissThread.mockImplementation(
                async () =>
                    await new Promise((resolve) => {
                        ends.push((outcome) => resolve(outcome ?? { kind: "ok" }));
                    }),
            );
            give([], [thread, SECOND]);
        });

        it("keeps the form and the note of the second while the first ends, and does not take the focus from it", async () => {
            const user = userEvent.setup();

            render(view());
            await openFormOf(user, "t1");
            await user.click(inRow("t1").getByRole("button", { name: "Dismiss it" }));
            await openFormOf(user, "t2");
            await user.type(inRow("t2").getByRole("textbox"), "typed");
            ends[0]!();
            await screen.findByRole("button", { name: "Undo" });

            expect(inRow("t1").queryByRole("button", { name: "Dismiss it" })).toBeNull();
            expect(inRow("t2").getByRole<HTMLInputElement>("textbox").value).toBe("typed");
            expect(document.activeElement).toBe(inRow("t2").getByRole("textbox"));
        });

        it("keeps the second under way when the first ends, so that it cannot be sent again", async () => {
            const user = userEvent.setup();

            render(view());
            await openFormOf(user, "t1");
            await user.click(inRow("t1").getByRole("button", { name: "Dismiss it" }));
            await openFormOf(user, "t2");

            const send = inRow("t2").getByRole("button", { name: "Dismiss it" });

            await user.dblClick(send);
            ends[0]!();
            await screen.findByRole("button", { name: "Undo" });
            await user.click(send);

            expect(send.getAttribute("aria-disabled") ?? send.getAttribute("disabled")).not.toBeNull();
            expect(actions.dismissThread.mock.calls.map(([input]) => (input as { threadId: string }).threadId)).toEqual(["t1", "t2"]);
        });

        it("keeps the note of the first when it fails after the second was opened", async () => {
            const user = userEvent.setup();

            render(view());
            await openFormOf(user, "t1");
            await user.type(inRow("t1").getByRole("textbox"), "first note");
            await user.click(inRow("t1").getByRole("button", { name: "Dismiss it" }));
            await openFormOf(user, "t2");
            ends[0]!({ kind: "failed", reason: null, stage: "reply", status: "unconfirmed" });

            const alert = await inRow("t1").findByRole("alert");

            expect(alert.textContent).toContain("it is not posted twice");
            expect(inRow("t1").getByRole<HTMLInputElement>("textbox").value).toBe("first note");
        });
    });

    it.each([
        ["busy", "Your reason is being posted already."],
        ["unclear", "The thread does not tell whether your reason was posted."],
        ["host_error", "Nothing was posted. Refused: host_error"],
    ])("says of a reply that ended as %s what is known of it", async (status, text) => {
        const user = userEvent.setup();

        actions.dismissThread.mockResolvedValue({ kind: "failed", reason: null, stage: "reply", status });
        give([], [thread]);
        render(view());
        await user.click(screen.getByRole("button", { name: DISMISS_BUTTON }));
        await user.click(screen.getByRole("button", { name: "Dismiss it" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain(text);
    });

    it("says of a finding in the review that dismissing takes its comment out, and why not while the review is sent", async () => {
        const user = userEvent.setup();

        actions.dismissFinding.mockResolvedValue("submitting");
        give([finding("a", { inReview: true })]);
        render(view());
        await user.click(screen.getByRole("button", { name: DISMISS_BUTTON }));
        expect(screen.getByText("Only you see this. Its comment is taken out of your review.")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Dismiss it" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Your review is being submitted with this in it.");
    });
});
