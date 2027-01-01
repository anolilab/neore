/** Editing a pending comment saves its text and keeps the line range it was written for. */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { said } from "@/lib/status-regions-test-kit";

import { createPartOpens, PartOpensContext } from "../lib/part-opens";
import ReviewDiff, { DraftComment } from "./review-diff";

const { saveComment } = vi.hoisted(() => {
    return {
        saveComment: vi.fn(async () => {
            return { status: "ok" };
        }),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ value }: { value: number }) => <>{value}</>,
        Trans: ({ children }: { children: unknown }) => <>{children as never}</>,
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" }, t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { msg: String.raw, plural: String };
});

vi.mock("../lib/use-review", () => {
    return {
        useDraftMutations: () => {
            return { deleteComment: { mutateAsync: vi.fn() }, saveComment: { mutateAsync: saveComment } };
        },
    };
});

vi.mock("../lib/use-review-messages", () => {
    // A new object on every call, as the hook hands it back when it is not memoized: no row's props may depend on its identity.
    return {
        useReviewMessages: () => {
            return { edit: String, write: String };
        },
    };
});

// A touch screen shows every line's copy control; the tests that look for one do not hover first. Hover and focus reveal have their own tests.
beforeEach(() => {
    Object.defineProperty(globalThis, "matchMedia", {
        configurable: true,
        value: (query: string) => {
            return { addEventListener: () => {}, matches: true, media: query, removeEventListener: () => {} };
        },
        writable: true,
    });
});

const TOTAL = /^[12]$/u;
/** A changed word: its text, or the piece of code in it that has a colour. */
const MARKED = ".diff-word, .diff-word *";

describe("DraftComment", () => {
    it("sends the stored start line when only the text changed", async () => {
        const user = userEvent.setup();

        render(
            <DraftComment
                address={{ number: 7, repository: "octo/hello" }}
                comment={{ body: "old", id: "c1", line: 12, path: "src/a.ts", side: "new", startLine: 10 }}
                commitId={"a".repeat(40)}
                hostLabel="GitHub"
                locked={false}
            />,
        );

        await user.click(screen.getByRole("button", { name: "Edit" }));
        await user.clear(screen.getByLabelText("Edit comment"));
        await user.type(screen.getByLabelText("Edit comment"), "new text");
        await user.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ body: "new text", commentId: "c1", line: 12, startLine: 10 }));
    });
});

const EARLIER_REVISION = /from an earlier revision/;
const COMMENT_ON_LINE = /^Comment on line/;
const TWO = /two/;
const CHANGED_TEXT = /changed/;
const SAVE_OR_DISCARD = /Save or discard your earlier comment/;
const OFFLINE_NOTE = /You are offline\. This comment is kept only until you reload/;
const OTHER_BASE = /another base branch/;
const COPY_LINK = /Copy link/;
const UNVERIFIED = /could not be verified/;
const NO_LONGER_SHOWN = /no longer shows that line/;
const NEW_SIDE_LINE_2_LINK = /^https:\/\/github\.com\/octo\/hello\/pull\/7\/files#diff-[0-9a-f]+R2$/;
const WRITTEN_EARLIER = /written on an earlier revision \(aaaaaaa\)/;

describe("ReviewDiff: where a saved draft comment goes", () => {
    const PATCH = "@@ -0,0 +1,3 @@\n+one\n+two\n+three\n";
    const draft = { body: "pending note", id: "c1", line: 2, path: "src/a.ts", side: "new" as const, startLine: null };
    const diff = (draftCommitId: string) => (
        <ReviewDiff
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            baseSha="s"
            capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
            draftComments={[draft]}
            draftCommitId={draftCommitId}
            headSha={"b".repeat(40)}
            hostLabel="GitHub"
            locked={false}
            patch={PATCH}
            patchBase="main"
            patchBaseSha="s"
            patchSha={"b".repeat(40)}
            path="src/a.ts"
            pullUrl="https://github.com/octo/hello/pull/7"
            threads={[]}
        />
    );

    it("puts a draft from the displayed commit under its line", () => {
        render(diff("b".repeat(40)));

        expect(screen.getByText("pending note")).toBeTruthy();
        expect(screen.queryByRole("region", { name: EARLIER_REVISION })).toBeNull();
        expect(screen.queryByText("Your comments on lines this diff does not show")).toBeNull();
    });

    it("does not put a draft from an earlier commit under the line with the same number, and lists it apart with its commit", () => {
        render(diff("a".repeat(40)));

        // It sits in the labelled section after the patch, with the commit it was written at, not between the lines.
        const section = screen.getByRole("region", { name: EARLIER_REVISION });

        expect(section.textContent).toContain("(aaaaaaa)");
        expect(within(section).getByText("pending note")).toBeTruthy();
        expect(screen.getAllByText("pending note")).toHaveLength(1);
    });
});

describe("ReviewDiff: line controls", () => {
    const reviewDiff = () => (
        <ReviewDiff
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            baseSha="s"
            capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
            draftComments={[]}
            draftCommitId={"a".repeat(40)}
            headSha={"a".repeat(40)}
            hostLabel="GitHub"
            locked={false}
            patch={"@@ -0,0 +1,3 @@\n+one\n+two\n+three\n"}
            patchBase="main"
            patchBaseSha="s"
            patchSha={"a".repeat(40)}
            path="src/a.ts"
            pullUrl="https://github.com/octo/hello/pull/7"
            threads={[]}
        />
    );

    it("gives the comment control a full 44-point touch target in height as well as width where a pointer is coarse", () => {
        render(reviewDiff());

        const classes = screen.getByRole("button", { name: "Comment on line 2" }).className;

        expect(classes).toContain("any-pointer-coarse:min-h-11");
        expect(classes).toContain("any-pointer-coarse:w-11");
    });

    it("mounts the copy control only for the line the pointer is on or whose comment control holds focus, and no live region per line", async () => {
        Object.defineProperty(globalThis, "matchMedia", {
            configurable: true,
            value: (query: string) => {
                return { addEventListener: () => {}, matches: false, media: query, removeEventListener: () => {} };
            },
            writable: true,
        });
        render(reviewDiff());

        expect(screen.queryAllByRole("button", { name: COPY_LINK })).toHaveLength(0);
        // The regions of the whole diff (the copy result, a refused second comment), not one per line.
        expect(screen.getAllByRole("status")).toHaveLength(2);

        // Keyboard entry: focus on a line's comment control reveals that line's copy control beside it.
        act(() => {
            screen.getByRole("button", { name: "Comment on line 2" }).focus();
        });

        expect(await screen.findByTitle("Copy link to the new file, line 2")).toBeTruthy();
        expect(screen.getAllByRole("button", { name: COPY_LINK })).toHaveLength(1);
    });
});

describe("ReviewDiff: a line without a comment button", () => {
    it("is a tab stop that shows its copy control on focus and copies the line's link with Enter or a click", async () => {
        const user = userEvent.setup();

        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        Object.defineProperty(globalThis, "matchMedia", {
            configurable: true,
            value: (query: string) => {
                return { addEventListener: () => {}, matches: false, media: query, removeEventListener: () => {} };
            },
            writable: true,
        });
        vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
            callback();

            return 0;
        });

        try {
            render(
                <ReviewDiff
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    baseSha="s"
                    capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
                    draftComments={[]}
                    draftCommitId={"a".repeat(40)}
                    headSha={"a".repeat(40)}
                    hostLabel="GitHub"
                    locked
                    patch={"@@ -0,0 +1,3 @@\n+one\n+two\n+three\n"}
                    patchBase="main"
                    patchBaseSha="s"
                    patchSha={"a".repeat(40)}
                    path="src/a.ts"
                    pullUrl="https://github.com/octo/hello/pull/7"
                    threads={[]}
                />,
            );

            expect(screen.queryByRole("button", { name: "Comment on line 2" })).toBeNull();

            // eslint-disable-next-line testing-library/no-node-access -- the row is the tab stop
            const row = screen.getByText("+two").closest(".group") as HTMLElement;

            // The row is a button named for the copy; one row of the diff (the first line) is the tab stop, and this one is reached by focus.
            await waitFor(() => {
                expect(row.getAttribute("role")).toBe("button");
            });
            expect(row.getAttribute("aria-label")).toBe("Copy link to the new file, line 2: +two");
            expect(row.tabIndex).toBe(-1);
            act(() => {
                row.focus();
            });

            expect(row.tabIndex).toBe(0);
            expect(await screen.findByTitle("Copy link to the new file, line 2")).toBeTruthy();
            // eslint-disable-next-line testing-library/no-node-access -- counts the <button> elements, not the rows that act as buttons
            expect(document.querySelectorAll("button")).toHaveLength(1);

            act(() => {
                row.focus();
            });
            await user.keyboard("{Enter}");
            await act(async () => {
                await Promise.resolve();
            });

            expect(writeText).toHaveBeenCalledTimes(1);
            expect(String((writeText.mock.calls as unknown[][])[0]?.[0])).toMatch(NEW_SIDE_LINE_2_LINK);

            // A click on the row (what a screen reader or voice control sends) copies too, once.
            await user.click(row);
            await act(async () => {
                await Promise.resolve();
            });

            expect(writeText).toHaveBeenCalledTimes(2);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("hands keyboard focus to the file header when a refresh replaces the focused row while the file stays open", async () => {
        const onLinkFocusLost = vi.fn();
        const view = (patch: string) => (
            <ReviewDiff
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="s"
                capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
                draftComments={[]}
                draftCommitId={"a".repeat(40)}
                headSha={"a".repeat(40)}
                hostLabel="GitHub"
                locked
                onLinkFocusLost={onLinkFocusLost}
                patch={patch}
                patchBase="main"
                patchBaseSha="s"
                patchSha={"a".repeat(40)}
                path="src/a.ts"
                pullUrl="https://github.com/octo/hello/pull/7"
                threads={[]}
            />
        );
        const { rerender } = render(view("@@ -0,0 +1,2 @@\n+one\n+two\n"));

        // eslint-disable-next-line testing-library/no-node-access -- the row is the focused control
        const row = screen.getByText("+two").closest(".group") as HTMLElement;

        // The row becomes the copy control once the file's link is known.
        await waitFor(() => {
            expect(row.getAttribute("role")).toBe("button");
        });
        expect(screen.queryByRole("button", { name: COMMENT_ON_LINE })).toBeNull();
        act(() => {
            row.focus();
        });

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(row);
        rerender(view("@@ -0,0 +1,2 @@\n+one\n+changed\n"));

        expect(row.isConnected).toBe(false);
        expect(onLinkFocusLost).toHaveBeenCalledTimes(1);
    });
});

describe("ReviewDiff: copying a line link", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("copies the link to the clicked line, and announces the result", async () => {
        const user = userEvent.setup();

        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        // The copy result is set two animation frames after the write; this test is not about frames, so they pass at once.
        vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
            callback();

            return 0;
        });

        render(
            <ReviewDiff
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="s"
                capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
                draftComments={[]}
                draftCommitId={"a".repeat(40)}
                headSha={"a".repeat(40)}
                hostLabel="GitHub"
                locked={false}
                patch={"@@ -0,0 +1,3 @@\n+one\n+two\n+three\n"}
                patchBase="main"
                patchBaseSha="s"
                patchSha={"a".repeat(40)}
                path="src/a.ts"
                pullUrl="https://github.com/octo/hello/pull/7"
                threads={[]}
            />,
        );

        const second = await screen.findByTitle("Copy link to the new file, line 2");

        await user.click(second);
        await act(async () => {
            await Promise.resolve();
        });

        expect(said()).toEqual(["Link copied"]);
        expect(writeText).toHaveBeenCalledTimes(1);
        expect(String((writeText.mock.calls as unknown[][])[0]?.[0])).toMatch(NEW_SIDE_LINE_2_LINK);
    });
});

describe("ReviewDiff: a new comment being typed when the patch is refreshed", () => {
    const CAPABILITIES = { groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never;
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const OLD_PATCH = "@@ -10,1 +10,1 @@\n-was\n+kept\n";
    // The refresh adds an earlier hunk: the line on the new side at number 10 now sits further down the rows.
    const SHIFTED_PATCH = "@@ -1,1 +1,1 @@\n-x\n+y\n@@ -10,1 +10,1 @@\n-was\n+kept\n";
    const GONE_PATCH = "@@ -1,1 +1,1 @@\n-x\n+y\n";
    const diff = (patch: string, patchSha: string) => (
        <ReviewDiff
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            baseSha="s"
            capabilities={CAPABILITIES}
            draftComments={[]}
            draftCommitId={A}
            headSha={patchSha}
            hostLabel="GitHub"
            locked={false}
            patch={patch}
            patchBase="main"
            patchBaseSha="s"
            patchSha={patchSha}
            path="src/a.ts"
            pullUrl="https://github.com/octo/hello/pull/7"
            reviewCommitId={A}
            threads={[]}
        />
    );

    it("keeps the typed text on the same side and line when the row moves, and saves it there", async () => {
        const user = userEvent.setup();

        saveComment.mockClear();

        const { rerender } = render(diff(OLD_PATCH, A));
        // Line 10 exists on both sides: the removal row comes first, the addition (new side) second.
        const [, newSide] = screen.getAllByRole("button", { name: "Comment on line 10" });

        await user.click(newSide as HTMLElement);
        await user.type(screen.getByRole("textbox", { name: "Comment on line 10" }), "half a thought");
        rerender(diff(SHIFTED_PATCH, A));

        const box = screen.getByRole("textbox", { name: "Comment on line 10" }) as HTMLTextAreaElement;

        expect(box.value).toBe("half a thought");
        expect(screen.queryByText(NO_LONGER_SHOWN)).toBeNull();

        // The box sits under the added line, not under the removed one that shares its number.
        // eslint-disable-next-line testing-library/no-node-access -- which row the box sits under is what this test asserts
        expect(box.closest("div.sticky:not(.surface-raised)")?.previousElementSibling?.textContent).toContain("+kept");

        await user.click(screen.getByRole("button", { name: "Add to review" }));

        await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ body: "half a thought", commitId: A, line: 10, side: "new" }));
    });

    it("is kept apart, not on the matching line, when a push puts identical text at the same side and line of another head", async () => {
        const user = userEvent.setup();

        saveComment.mockClear();

        const { rerender } = render(diff(OLD_PATCH, A));
        const [, newSide] = screen.getAllByRole("button", { name: "Comment on line 10" });

        await user.click(newSide as HTMLElement);
        await user.type(screen.getByRole("textbox", { name: "Comment on line 10" }), "about A");
        // Same code at the same coordinate, but head B is another comparison.
        rerender(diff(OLD_PATCH, B));

        expect(screen.getByText(WRITTEN_EARLIER)).toBeTruthy();
        expect(screen.getAllByRole("textbox", { name: "Comment on line 10" })).toHaveLength(1);

        await user.click(screen.getByRole("button", { name: "Add to review" }));

        await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ body: "about A", commitId: A }));
    });

    it("is not attached, and saves for its own revision, when a push puts other code at the same side and line", async () => {
        const user = userEvent.setup();

        saveComment.mockClear();

        const { rerender } = render(diff(OLD_PATCH, A));
        const [, newSide] = screen.getAllByRole("button", { name: "Comment on line 10" });

        await user.click(newSide as HTMLElement);
        await user.type(screen.getByRole("textbox", { name: "Comment on line 10" }), "about kept");
        // The same head, only the text at that coordinate changed: the comment is kept apart for that alone.
        rerender(diff("@@ -10,1 +10,1 @@\n-was\n+replaced\n", A));

        expect(screen.getByText(WRITTEN_EARLIER)).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Add to review" }));

        await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ body: "about kept", commitId: A, line: 10, side: "new" }));
    });

    it("is not attached to unrelated code at the same side and line of a later revision, and still saves for its own revision", async () => {
        const user = userEvent.setup();

        saveComment.mockClear();

        const C = "c".repeat(40);
        const { rerender } = render(diff(OLD_PATCH, A));
        const [, newSide] = screen.getAllByRole("button", { name: "Comment on line 10" });

        await user.click(newSide as HTMLElement);
        await user.type(screen.getByRole("textbox", { name: "Comment on line 10" }), "about A");
        rerender(diff(GONE_PATCH, B));

        expect(screen.getByText(WRITTEN_EARLIER)).toBeTruthy();

        // Revision C has other code at new:10: the comment stays apart, as written on A.
        rerender(diff(OLD_PATCH, C));

        expect(screen.getByText(WRITTEN_EARLIER)).toBeTruthy();
        expect((screen.getByRole("textbox", { name: "Comment on line 10" }) as HTMLTextAreaElement).value).toBe("about A");

        await user.click(screen.getByRole("button", { name: "Add to review" }));

        await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ body: "about A", commitId: A, line: 10, side: "new" }));
    });
});

describe("ReviewDiff: a new comment whose save is under way when the line goes", () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const OLD_PATCH = "@@ -10,1 +10,1 @@\n+kept\n";
    const GONE_PATCH = "@@ -1,1 +1,1 @@\n-x\n+y\n";
    const diff = (patch: string, sha: string) => (
        <ReviewDiff
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            baseSha="s"
            capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
            draftComments={[]}
            draftCommitId={A}
            headSha={sha}
            hostLabel="GitHub"
            locked={false}
            patch={patch}
            patchBase="main"
            patchBaseSha="s"
            patchSha={sha}
            path="src/a.ts"
            pullUrl="https://github.com/octo/hello/pull/7"
            reviewCommitId={A}
            threads={[]}
        />
    );
    const startSave = async (patch: string) => {
        let release: (value: { status: string }) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
        const promise = new Promise<{ status: string }>((resolve) => {
            release = resolve;
        });

        saveComment.mockClear();
        saveComment.mockImplementation(async () => await promise);

        const view = render(diff(OLD_PATCH, A));

        fireEvent.click(screen.getByRole("button", { name: "Comment on line 10" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Comment on line 10" }), { target: { value: "once only" } });
        fireEvent.click(screen.getByRole("button", { name: "Add to review" }));
        await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));
        view.rerender(diff(patch, B));

        return { release };
    };

    it("keeps the save pending in the fallback form, so the same text cannot be submitted twice", async () => {
        const user = userEvent.setup();

        const { release } = await startSave(GONE_PATCH);

        const submit = screen.getByRole("button", { name: "Add to review" }) as HTMLButtonElement;

        expect(submit.getAttribute("aria-disabled")).toBe("true");
        expect((screen.getByRole("textbox", { name: "Comment on line 10" }) as HTMLTextAreaElement).disabled).toBe(true);

        await user.click(submit);

        expect(saveComment).toHaveBeenCalledTimes(1);

        await act(async () => {
            release({ status: "ok" });
        });

        expect(screen.queryByRole("textbox", { name: "Comment on line 10" })).toBeNull();
    });

    it("shows the refusal of the save the earlier form started, with the text kept, in the form that replaced it", async () => {
        const { release } = await startSave(GONE_PATCH);

        await act(async () => {
            release({ status: "rate_limited" });
        });

        expect(screen.getByRole("alert").textContent).toContain("rate_limited");
        expect((screen.getByRole("textbox", { name: "Comment on line 10" }) as HTMLTextAreaElement).value).toBe("once only");
        expect((screen.getByRole("textbox", { name: "Comment on line 10" }) as HTMLTextAreaElement).disabled).toBe(false);
    });
});

describe("ReviewDiff: new comments on a retained diff", () => {
    const props = {
        address: { number: 7, repository: "octo/hello" },
        baseBranch: "main",
        baseSha: "s",
        capabilities: { groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never,
        draftComments: [],
        draftCommitId: "a".repeat(40),
        hostLabel: "GitHub",
        locked: false,
        patch: "@@ -0,0 +1,1 @@\n+one\n",
        patchBase: "main",
        patchBaseSha: "s",
        patchSha: "a".repeat(40),
        path: "src/a.ts",
        pullUrl: "https://github.com/octo/hello/pull/7",
        threads: [],
    };

    it("marks the words that changed in a line", () => {
        render(<ReviewDiff {...props} headSha={"a".repeat(40)} patch={"@@ -1,1 +1,1 @@\n-const total = 1;\n+const total = 2;\n"} />);

        expect(screen.getAllByText(TOTAL, { selector: MARKED }).map((mark) => mark.textContent)).toEqual(["1", "2"]);
    });

    it("offers no new comment while the diff is an earlier head's or another base branch's", () => {
        const { rerender } = render(<ReviewDiff {...props} headSha={"a".repeat(40)} />);

        expect(screen.getByRole("button", { name: "Comment on line 1" })).toBeTruthy();

        rerender(<ReviewDiff {...props} headSha={"b".repeat(40)} />);

        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();

        rerender(<ReviewDiff {...props} baseBranch="release" headSha={"a".repeat(40)} />);

        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();
    });

    it("returns keyboard focus to the line's comment button when a comment on the diff is cancelled", async () => {
        const user = userEvent.setup();

        render(<ReviewDiff {...props} headSha={"a".repeat(40)} />);

        const opener = screen.getByRole("button", { name: "Comment on line 1" });

        await user.click(opener);

        const cancel = screen.getByRole("button", { name: "Cancel" });

        cancel.focus();
        await user.click(cancel);

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Comment on line 1" }));
    });

    it("hands keyboard focus to a control that stays when the line comment button that held it goes with a refresh", () => {
        const onLinkFocusLost = vi.fn();
        const { rerender } = render(<ReviewDiff {...props} headSha={"a".repeat(40)} onLinkFocusLost={onLinkFocusLost} />);

        screen.getByRole("button", { name: "Comment on line 1" }).focus();
        rerender(<ReviewDiff {...props} headSha={"b".repeat(40)} onLinkFocusLost={onLinkFocusLost} />);

        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();
        expect(onLinkFocusLost).toHaveBeenCalledTimes(1);
    });

    it.each([
        {
            name: "a different line when another comparison shows at once",
            // A cached comparison for the new head arrives in the same render that makes it the current one: a different line at that position.
            next: { headSha: "b".repeat(40), patch: "@@ -0,0 +1,1 @@\n+two\n", patchSha: "b".repeat(40) },
            start: { headSha: "a".repeat(40) },
        },
        {
            name: "the same line of another base commit",
            next: { baseSha: "t", headSha: "a".repeat(40), patchBaseSha: "t" },
            start: { baseSha: "s", headSha: "a".repeat(40), patchBaseSha: "s" },
        },
    ])("does not carry a focused line copy button over to $name", async ({ next, start }) => {
        const onLinkFocusLost = vi.fn();
        const { rerender } = render(<ReviewDiff {...props} {...start} onLinkFocusLost={onLinkFocusLost} />);

        const copy = await screen.findByTitle("Copy link to the new file, line 1");

        copy.focus();
        rerender(<ReviewDiff {...props} {...next} onLinkFocusLost={onLinkFocusLost} />);

        expect(onLinkFocusLost).toHaveBeenCalledTimes(1);
    });

    it("focuses the file's control, not a missing line button, when a comment on a stale diff is cancelled", async () => {
        const user = userEvent.setup();

        const onLinkFocusLost = vi.fn();
        const { rerender } = render(<ReviewDiff {...props} headSha={"a".repeat(40)} onLinkFocusLost={onLinkFocusLost} />);

        await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
        // The head moves on while this diff stays on screen: the line's comment button goes, the open editor stays.
        rerender(<ReviewDiff {...props} headSha={"b".repeat(40)} onLinkFocusLost={onLinkFocusLost} />);
        onLinkFocusLost.mockClear();
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onLinkFocusLost).toHaveBeenCalledTimes(1);
    });

    it("refuses to start a draft with a comment from an earlier revision while the current head is another one", async () => {
        const user = userEvent.setup();

        saveComment.mockClear();

        const { rerender } = render(<ReviewDiff {...props} headSha={"a".repeat(40)} />);

        await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox", { name: "Comment on line 1" }), "old");
        const next = { ...props, draftCommitId: "b".repeat(40), headSha: "b".repeat(40), patch: "@@ -0,0 +1,1 @@\n+two\n", patchSha: "b".repeat(40) };

        rerender(<ReviewDiff {...next} />);
        await user.click(screen.getByRole("button", { name: "Add to review" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("earlier revision");
        expect(saveComment).not.toHaveBeenCalled();
    });

    it("replaces only the action of the line whose text changed at the same side and number, and leaves the other lines' actions as they are", () => {
        const first = { ...props, patch: "@@ -0,0 +1,2 @@\n+one\n+two\n" };
        const { rerender } = render(<ReviewDiff {...first} headSha={"a".repeat(40)} />);
        const lineOne = screen.getByRole("button", { name: "Comment on line 1" });
        const lineTwo = screen.getByRole("button", { name: "Comment on line 2" });

        expect(screen.getByText(TWO)).toBeTruthy();

        rerender(<ReviewDiff {...first} headSha={"a".repeat(40)} patch={"@@ -0,0 +1,2 @@\n+one\n+changed\n"} />);

        // The line that did not change keeps its very button; the changed line's is a new one, for the new text, and the old text is gone.
        expect(screen.getByRole("button", { name: "Comment on line 1" })).toBe(lineOne);
        expect(screen.getByRole("button", { name: "Comment on line 2" })).not.toBe(lineTwo);
        expect(screen.getAllByRole("button", { name: COMMENT_ON_LINE })).toHaveLength(2);
        expect(screen.getByText(CHANGED_TEXT)).toBeTruthy();
        expect(screen.queryByText(TWO)).toBeNull();
    });

    it("leaves keyboard focus on another line's action when a different line's action is replaced", () => {
        const first = { ...props, patch: "@@ -0,0 +1,2 @@\n+one\n+two\n" };
        const { rerender } = render(<ReviewDiff {...first} headSha={"a".repeat(40)} />);
        const lineOne = screen.getByRole("button", { name: "Comment on line 1" });

        lineOne.focus();
        rerender(<ReviewDiff {...first} headSha={"a".repeat(40)} patch={"@@ -0,0 +1,2 @@\n+one\n+changed\n"} />);

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(lineOne);
    });

    it("saves nothing, and pins no commit, from a composer that is open when the page goes stale", async () => {
        const user = userEvent.setup();

        saveComment.mockClear();

        const { rerender } = render(<ReviewDiff {...props} headSha={"a".repeat(40)} reviewCommitId={"a".repeat(40)} />);

        await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox", { name: "Comment on line 1" }), "typed");
        // A refresh was refused: what is on screen is the last confirmed page.
        rerender(<ReviewDiff {...props} headSha={"a".repeat(40)} reviewCommitId={"a".repeat(40)} stale />);
        await user.click(screen.getByRole("button", { name: "Add to review" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("may be out of date");
        expect(saveComment).not.toHaveBeenCalled();
        expect((screen.getByRole("textbox", { name: "Comment on line 1" }) as HTMLTextAreaElement).value).toBe("typed");
    });

    it("does not send an old-side comment written against another base branch, which the host could attach to other code", async () => {
        const user = userEvent.setup();

        saveComment.mockClear();

        const oldSide = { ...props, patch: "@@ -1,1 +0,0 @@\n-gone\n" };
        const { rerender } = render(<ReviewDiff {...oldSide} headSha={"a".repeat(40)} />);

        await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox", { name: "Comment on line 1" }), "about gone");
        // The pull request is retargeted, head unchanged, and the new comparison is in.
        rerender(<ReviewDiff {...oldSide} baseBranch="release" headSha={"a".repeat(40)} patchBase="release" />);
        await user.click(screen.getByRole("button", { name: "Add to review" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("another base branch");
        expect(saveComment).not.toHaveBeenCalled();
        expect((screen.getByRole("textbox", { name: "Comment on line 1" }) as HTMLTextAreaElement).value).toBe("about gone");
    });

    it("does not send a new-side comment written against another base branch either, since its line may not be in the new comparison's diff", async () => {
        const user = userEvent.setup();

        saveComment.mockClear();

        const { rerender } = render(<ReviewDiff {...props} headSha={"a".repeat(40)} />);

        await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox", { name: "Comment on line 1" }), "about one");
        rerender(<ReviewDiff {...props} baseBranch="release" headSha={"a".repeat(40)} patchBase="release" />);
        await user.click(screen.getByRole("button", { name: "Add to review" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("another base branch");
        expect(saveComment).not.toHaveBeenCalled();
    });

    it("hands keyboard focus to a control that stays when a kept-apart comment is cancelled", async () => {
        const user = userEvent.setup();

        const onLinkFocusLost = vi.fn();
        const { rerender } = render(<ReviewDiff {...props} headSha={"a".repeat(40)} onLinkFocusLost={onLinkFocusLost} />);

        await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox", { name: "Comment on line 1" }), "kept");
        // A push moves the diff on: the comment is kept apart.
        rerender(
            <ReviewDiff
                {...props}
                headSha={"b".repeat(40)}
                onLinkFocusLost={onLinkFocusLost}
                patch={"@@ -0,0 +1,1 @@\n+two\n"}
                patchBase="main"
                patchBaseSha="s"
                patchSha={"b".repeat(40)}
            />,
        );
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        expect(onLinkFocusLost).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole("textbox", { name: "Comment on line 1" })).toBeNull();
    });
});

describe("ReviewDiff: typing a new comment", () => {
    it("keeps the text typed into the comment editor", async () => {
        const user = userEvent.setup();

        render(
            <ReviewDiff
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                baseSha="s"
                capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
                draftComments={[]}
                draftCommitId={"a".repeat(40)}
                headSha={"a".repeat(40)}
                hostLabel="GitHub"
                locked={false}
                patch={"@@ -0,0 +1,3 @@\n+one\n+two\n+three\n"}
                patchBase="main"
                patchBaseSha="s"
                patchSha={"a".repeat(40)}
                path="src/a.ts"
                pullUrl="https://github.com/octo/hello/pull/7"
                threads={[]}
            />,
        );

        await user.click(screen.getByRole("button", { name: "Comment on line 2" }));

        const box = screen.getByRole("textbox", { name: "Comment on line 2" });

        await user.type(box, "a");
        await user.clear(box);
        await user.type(box, "ab");

        expect((box as HTMLTextAreaElement).value).toBe("ab");
    });
});

describe("ReviewDiff: line actions need a verified base commit", () => {
    const props = {
        address: { number: 7, repository: "octo/hello" },
        baseBranch: "main",
        capabilities: { groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never,
        draftComments: [],
        draftCommitId: "a".repeat(40),
        headSha: "a".repeat(40),
        hostLabel: "GitHub",
        locked: false,
        patch: "@@ -0,0 +1,1 @@\n+one\n",
        patchBase: "main",
        patchSha: "a".repeat(40),
        path: "src/a.ts",
        pullUrl: "https://github.com/octo/hello/pull/7",
        threads: [],
    };

    it("offers no copy link and no new comment when neither the patch nor the pull request names a base commit, and nothing reaches the clipboard", async () => {
        const user = userEvent.setup();

        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<ReviewDiff {...props} />);

        expect(screen.queryByTitle("Copy link to the new file, line 1")).toBeNull();
        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();

        // Whatever control the rendering does offer, activating it writes no link.
        for (const control of screen.queryAllByRole("button")) {
            await user.click(control);
        }

        await act(async () => {
            await Promise.resolve();
        });

        expect(writeText).not.toHaveBeenCalled();
    });

    it("offers no copy link and no new comment when both base commits are empty strings", async () => {
        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<ReviewDiff {...props} baseSha="" patchBaseSha="" />);

        await act(async () => {
            await Promise.resolve();
        });

        expect(screen.queryByTitle("Copy link to the new file, line 1")).toBeNull();
        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();
        expect(writeText).not.toHaveBeenCalled();
    });

    it("offers both when both name the same base commit, and neither, nor a clipboard write, when they differ", async () => {
        const user = userEvent.setup();

        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

        const { rerender } = render(<ReviewDiff {...props} baseSha="s" patchBaseSha="s" />);

        expect(await screen.findByTitle("Copy link to the new file, line 1")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Comment on line 1" })).toBeTruthy();

        rerender(<ReviewDiff {...props} baseSha="t" patchBaseSha="s" />);

        expect(screen.queryByTitle("Copy link to the new file, line 1")).toBeNull();
        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();

        for (const control of screen.queryAllByRole("button")) {
            await user.click(control);
        }

        await act(async () => {
            await Promise.resolve();
        });

        expect(writeText).not.toHaveBeenCalled();
    });

    it("does not send an old-side comment opened against one base commit once the base commit is another", async () => {
        const user = userEvent.setup();

        saveComment.mockClear();

        const oldSide = { ...props, baseSha: "s", patch: "@@ -1,1 +0,0 @@\n-gone\n", patchBaseSha: "s" };
        const { rerender } = render(<ReviewDiff {...oldSide} />);

        await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox", { name: "Comment on line 1" }), "about gone");
        // The base branch advanced with the head unchanged: the same name, another commit.
        rerender(<ReviewDiff {...oldSide} baseSha="t" patchBaseSha="t" />);
        await user.click(screen.getByRole("button", { name: "Add to review" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("another base branch");
        expect(saveComment).not.toHaveBeenCalled();
    });

    it("lists an old-side draft apart when its base commit is not the patch's, though the branch name is", () => {
        const draft = { base: "main", baseSha: "t", body: "pending note", id: "c1", line: 1, path: "src/a.ts", side: "old" as const, startLine: null };

        render(<ReviewDiff {...props} baseSha="s" draftComments={[draft]} patch={"@@ -1,1 +0,0 @@\n-gone\n"} patchBaseSha="s" />);

        expect(screen.getAllByText("pending note")).toHaveLength(1);
        expect(screen.getByRole("region", { name: OTHER_BASE })).toBeTruthy();
    });
});

describe("ReviewDiff: where a saved old-side draft comment goes when the base branch differs", () => {
    const SHA = "a".repeat(40);
    const PATCH = "@@ -1,1 +1,1 @@\n-gone\n+new\n";
    const oldSide = { body: "pending note", id: "c1", line: 1, path: "src/a.ts", side: "old" as const, startLine: null };
    const newSide = { ...oldSide, id: "c2", body: "new-side note", side: "new" as const };
    const diff = (draftBase: string | undefined, patchBase: string) => (
        <ReviewDiff
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch={patchBase}
            baseSha="s"
            capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
            draftComments={[draftBase === undefined ? oldSide : { ...oldSide, base: draftBase, baseSha: "s" }, newSide]}
            draftCommitId={SHA}
            headSha={SHA}
            hostLabel="GitHub"
            locked={false}
            patch={PATCH}
            patchBase={patchBase}
            patchBaseSha="s"
            patchSha={SHA}
            path="src/a.ts"
            pullUrl="https://github.com/octo/hello/pull/7"
            threads={[]}
        />
    );

    it("puts it under its line while the comparison is the one it was written against", () => {
        render(diff("main", "main"));

        expect(screen.getByText("pending note")).toBeTruthy();
        expect(screen.queryByRole("region", { name: OTHER_BASE })).toBeNull();
    });

    it.each([
        ["a different base", "main", "release"],
        ["an unknown original base", undefined, "main"],
    ])("lists it apart, not under a line, for %s, and leaves a new-side comment under its line", (_name, draftBase, patchBase) => {
        render(diff(draftBase, patchBase));

        const section = screen.getByRole("region", { name: draftBase === undefined ? UNVERIFIED : OTHER_BASE });

        expect(within(section).getByText("pending note")).toBeTruthy();
        expect(within(section).queryByText("new-side note")).toBeNull();
        expect(screen.getByText("new-side note")).toBeTruthy();
        expect(screen.getAllByText("pending note")).toHaveLength(1);
    });
});

describe("ReviewDiff: new comments that cannot start or last", () => {
    const sha = (letter: string) => letter.repeat(40);
    const element = (patch: string, head: string) => (
        <ReviewDiff
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            baseSha="s"
            capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
            draftComments={[]}
            draftCommitId={sha("a")}
            headSha={head}
            hostLabel="GitHub"
            locked={false}
            patch={patch}
            patchBase="main"
            patchBaseSha="s"
            patchSha={head}
            path="src/a.ts"
            pullUrl="https://github.com/octo/hello/pull/7"
            reviewCommitId={sha("a")}
            threads={[]}
        />
    );

    it("says why nothing opened when a comment kept apart still holds text and another line is clicked", async () => {
        const user = userEvent.setup();

        const { rerender } = render(element("@@ -0,0 +1,1 @@\n+one\n", sha("a")));

        await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox", { name: "Comment on line 1" }), "unsaved");
        // A push replaced the file: line 1 is other code, and the comment is kept apart.
        rerender(element("@@ -0,0 +1,2 @@\n+other\n+two\n", sha("b")));
        await user.click(screen.getByRole("button", { name: "Comment on line 2" }));

        expect(await screen.findByText(SAVE_OR_DISCARD)).toBeTruthy();
        expect(screen.getAllByRole("textbox")).toHaveLength(1);
    });

    it("says an offline comment is kept only until a reload", async () => {
        const user = userEvent.setup();

        render(element("@@ -0,0 +1,1 @@\n+one\n", sha("a")));
        Object.defineProperty(navigator, "onLine", { configurable: true, value: false });

        try {
            await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
            act(() => {
                globalThis.dispatchEvent(new Event("offline"));
            });

            expect(screen.getByText(OFFLINE_NOTE)).toBeTruthy();
        } finally {
            Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
        }
    });
});

const NOT_PART_OF_STEP = /are not part of this step/;

describe("ReviewDiff: parts of one file", () => {
    const PATCH = ["@@ -1,2 +1,2 @@", " a", "+first", "@@ -20,2 +20,2 @@", " b", "+second"].join("\n");
    const SHA = "b".repeat(40);
    const onGoTo = vi.fn();
    const draft = { body: "note on the second hunk", id: "c1", line: 21, path: "src/a.ts", side: "new" as const, startLine: null };
    const part = (more: Partial<NonNullable<React.ComponentProps<typeof ReviewDiff>["part"]>> & { hunks: ReadonlySet<number> }) => {
        return { isFirst: false, ...more };
    };
    const diff = (partOf?: NonNullable<React.ComponentProps<typeof ReviewDiff>["part"]>) => (
        <ReviewDiff
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            baseSha="s"
            capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
            draftComments={[draft]}
            draftCommitId={SHA}
            headSha={SHA}
            hostLabel="GitHub"
            locked={false}
            {...(partOf !== undefined && { part: partOf })}
            patch={PATCH}
            patchBase="main"
            patchBaseSha="s"
            patchSha={SHA}
            path="src/a.ts"
            pullUrl="https://github.com/octo/hello/pull/7"
            threads={[]}
        />
    );

    it("draws the whole file, as before, without a part", () => {
        render(diff());

        expect(screen.getAllByText("note on the second hunk")).toHaveLength(1);
        expect(screen.queryByText(NOT_PART_OF_STEP)).toBeNull();
    });

    it("keeps a comment on a hunk no step shows in sight, in the first part only", () => {
        render(
            <>
                {diff(part({ claimedBy: new Map([[0, 0]]), hunks: new Set([0]), id: 0, isFirst: true }))}
                {diff(part({ claimedBy: new Map([[0, 0]]), hunks: new Set(), id: 1 }))}
            </>,
        );

        expect(screen.getAllByText("note on the second hunk")).toHaveLength(1);
    });

    it("draws a hunk opened by hand in one part only, the first part giving it up", async () => {
        const user = userEvent.setup();

        const opens = createPartOpens();

        render(
            <PartOpensContext value={opens}>
                {diff(part({ hunks: new Set([0]), id: 0, isFirst: true }))}
                {diff(part({ hunks: new Set(), id: 1 }))}
            </PartOpensContext>,
        );

        expect(screen.getAllByText("note on the second hunk")).toHaveLength(1);

        // The second part folds both hunks; it opens the commented one by hand, so the first part gives it up.
        const shows = screen.getAllByRole("button", { name: "Show" });

        await user.click(shows.at(-1) as HTMLElement);

        expect(screen.getAllByText("note on the second hunk")).toHaveLength(1);
    });

    it("leads to the step that shows a folded hunk instead of opening it here", async () => {
        const user = userEvent.setup();

        const claimedBy = new Map([[3, 2]]);

        const hunks = new Set([0]);
        const shown = part({ claimedBy, hunks, id: 0, isFirst: true, onGoTo });

        render(diff(shown));

        await user.click(screen.getByRole("button", { name: "Go to step 3" }));

        expect(onGoTo).toHaveBeenCalledWith(2);
        expect(screen.queryByText("note on the second hunk")).toBeNull();
    });

    it("draws a hunk as code only when another part draws what hangs off its lines", () => {
        const hunks = new Set([0, 3]);
        const quiet = new Set([3]);

        render(diff(part({ hunks, quiet })));

        expect(screen.queryByText("note on the second hunk")).toBeNull();
    });
});
