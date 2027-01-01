/** Moving through a review by key: by change, by file, to what is not viewed yet, and marking files viewed on the way. */

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useDiffViewStore } from "../lib/diff-view-store";
import FilesTab from "./files-tab";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ other, value }: { other: string; value: number }) => <>{other.replace("#", () => String(value))}</>,
        Trans: ({ children }: { children: unknown }) => <>{children as never}</>,
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" }, t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: String };
});

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

const { host, idle, setViewed } = vi.hoisted(() => {
    return {
        /** What the host holds, per test. */
        host: { files: [] as unknown[], loading: false, viewed: {} as Record<string, string> },
        idle: { data: undefined, fetchNextPage: () => {}, hasNextPage: false, isError: false, isFetchingNextPage: false, isPending: false },
        setViewed: vi.fn(async (_input: { expected: unknown; path: string; viewed: boolean }) => {
            return { status: "ok" };
        }),
    };
});

vi.mock("../lib/use-file-text", () => {
    const reader = { read: vi.fn(), refresh: vi.fn(), userId: "user-a" };

    return { useFileText: () => reader };
});

vi.mock("../lib/use-develop", () => {
    return {
        useDevelopUser: () => "user",
        usePullRequestFiles: () => {
            return {
                ...idle,
                data: { pages: [{ files: host.files, hasMore: false, page: 1, status: "ok" }] },
                isFetching: false,
                isFetchingNextPage: host.loading,
                loadedBaseBranch: "main",
                loadedBaseSha: BASE,
                loadedHeadSha: HEAD,
            };
        },
    };
});

vi.mock("../lib/use-conversation", () => {
    return {
        useCommentActions: () => {
            return { edit: { mutateAsync: vi.fn() } };
        },
    };
});

vi.mock("../lib/use-review", () => {
    return {
        useDraftMutations: () => {
            return { deleteComment: { mutateAsync: vi.fn() }, saveComment: { mutateAsync: vi.fn() } };
        },
        useReviewActions: () => {
            return { setViewed: { mutateAsync: setViewed } };
        },
        useReviewDraft: () => {
            return { data: { comments: [], commitId: HEAD } };
        },
        useReviewThreads: () => {
            return { ...idle, data: { pages: [{ hasMore: false, status: "ok", threads: [] }] } };
        },
        useViewedFiles: () => {
            return {
                ...idle,
                data: {
                    pages: [
                        {
                            files: Object.entries(host.viewed).map(([path, state]) => {
                                return { path, state };
                            }),
                            status: "ok",
                        },
                    ],
                },
            };
        },
    };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { edit: String, write: String };
        },
    };
});

const NATIVE = { degradation: "none", supported: true };
const TWO_CHANGES = "@@ -1,1 +1,2 @@\n one\n+two\n@@ -9,1 +10,2 @@\n nine\n+ten";
const ONE_CHANGE = "@@ -5,1 +5,2 @@\n five\n+six";

const file = (path: string, patch: string | null) => {
    return { additions: 1, deletions: 0, patch, patchState: patch === null ? "host_omitted" : "full", path, previousPath: null, status: "modified" };
};

const tab = ({ marks = true, stale = false } = {}) => (
    <FilesTab
        address={{ number: 7, repository: "octo/hello" }}
        baseBranch="main"
        baseSha={BASE}
        capabilities={{ groups: { review: { lineComments: NATIVE, replies: NATIVE, ...(marks && { viewedMarks: NATIVE }) } } } as never}
        fileCount={3}
        fileLimit={3000}
        headSha={HEAD}
        hostLabel="Host"
        leftOut={0}
        pullUrl="https://host.example/octo/hello/pull/7"
        showDiff
        stale={stale}
    />
);

const row = (path: string) => screen.getByRole("button", { name: new RegExp(path.replace(".", String.raw`\.`), "u") });
const change = (header: string) => screen.getByRole("group", { name: `Change: ${header}` });
const viewedBox = (index: number) => screen.getAllByRole("checkbox")[index] as HTMLElement;
// eslint-disable-next-line testing-library/no-node-access -- focus placement is what these tests assert
const focused = () => document.activeElement;

const FILE_ROW = /(?:docs|src)\/a\.(?:md|test\.ts|ts)|pnpm-lock\.yaml/u;
const LOGO = /logo\.png/u;
const CHANGE = /^Change: /u;
const NOTHING_ELSE = /Only whitespace has changed in this file/u;
const FIRST = "@@ -1,1 +1,2 @@";
const SECOND = "@@ -9,1 +10,2 @@";
const LAST = "@@ -5,1 +5,2 @@";

describe("the review keys in the files of a change", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
        useDiffViewStore.setState({ hideViewed: false, hideWhitespace: false, wrapLines: false });
        setViewed.mockClear();
        Object.assign(host, { files: [file("src/a.ts", TWO_CHANGES), file("logo.png", null), file("src/c.ts", ONE_CHANGE)], loading: false, viewed: {} });
    });

    it("goes from change to change, opening closed files and stopping at one without a diff, and stays put at both ends", async () => {
        const user = userEvent.setup();

        render(tab());
        act(() => row("src/a.ts").focus());

        await user.keyboard("j");
        expect(focused()).toBe(change(FIRST));
        await user.keyboard("j");
        expect(focused()).toBe(change(SECOND));
        expect(row("src/c.ts").getAttribute("aria-expanded")).toBe("false");

        await user.keyboard("j");
        expect(focused()).toBe(row("logo.png"));
        expect(row("logo.png").getAttribute("aria-expanded")).toBe("true");

        await user.keyboard("jj");
        expect(focused()).toBe(change(LAST));

        await user.keyboard("kk");
        expect(focused()).toBe(change(SECOND));
        await user.keyboard("kk");
        expect(focused()).toBe(change(FIRST));
    });

    it("does not stop at a change that is only whitespace, and stops at a file with nothing else, while those are hidden", async () => {
        const user = userEvent.setup();

        useDiffViewStore.setState({ hideWhitespace: true });
        Object.assign(host, {
            files: [
                file("src/a.ts", `@@ -1,1 +1,1 @@\n-one\n+ one\n${SECOND}\n nine\n+ten`),
                file("src/b.ts", "@@ -3,1 +3,1 @@\n-x\n+ x"),
                file("src/c.ts", ONE_CHANGE),
            ],
        });
        render(tab());
        act(() => row("src/a.ts").focus());

        await user.keyboard("j");
        expect(focused()).toBe(change(SECOND));
        await user.keyboard("j");
        expect(focused()).toBe(row("src/b.ts"));
        expect(screen.getByText(NOTHING_ELSE)).toBeTruthy();
        await user.keyboard("j");
        expect(focused()).toBe(change(LAST));
        await user.keyboard("kk");
        expect(focused()).toBe(change(SECOND));

        // Once it is shown it is a change like the others.
        await user.click(screen.getByRole("button", { name: "Show" }));
        expect(focused()).toBe(change("@@ -1,1 +1,1 @@"));
        await user.keyboard("j");
        expect(focused()).toBe(change(SECOND));
    });

    it("goes on from a line that was clicked, or that a text selection started on", async () => {
        const user = userEvent.setup();

        render(tab());
        await user.click(row("src/a.ts"));
        await user.click(screen.getByText("+two"));
        await user.keyboard("j");
        expect(focused()).toBe(change(SECOND));

        await user.click(screen.getByText("+ten"));
        await user.keyboard("k");
        expect(focused()).toBe(change(FIRST));

        await user.pointer([{ keys: "[MouseLeft>]", target: screen.getByText("+two") }, { target: screen.getByText("+ten") }, { keys: "[/MouseLeft]" }]);
        await user.keyboard("j");
        expect(focused()).toBe(change(SECOND));
    });

    it("goes from file to file without opening them, and to the next one not viewed", async () => {
        const user = userEvent.setup();

        host.viewed = { "logo.png": "viewed", "src/c.ts": "changed" };
        render(tab());
        act(() => row("src/a.ts").focus());

        await user.keyboard("n");
        expect(focused()).toBe(row("logo.png"));
        expect(row("logo.png").getAttribute("aria-expanded")).toBe("false");
        await user.keyboard("pp");
        expect(focused()).toBe(row("src/a.ts"));

        // Viewed, but changed since: not viewed.
        await user.keyboard("u");
        expect(focused()).toBe(row("src/c.ts"));
        await user.keyboard("un");
        expect(focused()).toBe(row("src/c.ts"));
    });

    it("adds no tab stop for a change", async () => {
        const user = userEvent.setup();

        render(tab());
        await user.click(row("src/a.ts"));

        expect(screen.getAllByRole("group", { name: CHANGE }).map((element) => element.tabIndex)).toEqual([-1, -1]);
    });

    it("marks the current file as its checkbox does, and leaves a disabled one alone", async () => {
        const user = userEvent.setup();
        const view = render(tab());

        act(() => row("src/a.ts").focus());
        await user.keyboard("jv");

        expect(setViewed.mock.calls).toEqual([[{ expected: { baseBranch: "main", baseSha: BASE, headSha: HEAD }, path: "src/a.ts", viewed: true }]]);
        expect(focused()).toBe(change(FIRST));

        // Hiding viewed files moves on only from a file that was marked.
        act(() => useDiffViewStore.setState({ hideViewed: true }));
        view.rerender(tab({ stale: true }));
        await user.keyboard("v");

        expect(setViewed).toHaveBeenCalledOnce();
        expect(focused()).toBe(change(FIRST));
    });

    it("has no viewed keys on a host without viewed marks", async () => {
        const user = userEvent.setup();

        render(tab({ marks: false }));
        act(() => row("src/a.ts").focus());
        await user.keyboard("vu");

        expect(focused()).toBe(row("src/a.ts"));
        expect(setViewed).not.toHaveBeenCalled();
    });

    it("moves on from a file that is hidden once viewed: to the next one, or from the last to the one before", async () => {
        const user = userEvent.setup();

        useDiffViewStore.setState({ hideViewed: true });

        const view = render(tab());

        act(() => row("logo.png").focus());
        await user.keyboard("v");
        expect(focused()).toBe(row("src/c.ts"));

        host.viewed = { "logo.png": "viewed" };
        view.rerender(tab());
        await waitFor(() => expect(screen.queryByRole("button", { name: LOGO })).toBeNull());

        // The hidden file is no stop any more.
        await user.keyboard("p");
        expect(focused()).toBe(row("src/a.ts"));

        await user.keyboard("nv");
        expect(setViewed).toHaveBeenLastCalledWith(expect.objectContaining({ path: "src/c.ts", viewed: true }));
        expect(focused()).toBe(row("src/a.ts"));
    });

    it("types a letter in a comment box, and keeps the box and its text through moves and a viewed mark", async () => {
        const user = userEvent.setup();

        useDiffViewStore.setState({ hideViewed: true });

        const view = render(tab());

        await user.click(row("src/a.ts"));
        await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
        await user.keyboard("jkv");

        const box = screen.getByRole<HTMLTextAreaElement>("textbox");

        expect(focused()).toBe(box);
        expect(box.value).toBe("jkv");
        expect(setViewed).not.toHaveBeenCalled();

        act(() => row("src/a.ts").focus());
        await user.keyboard("v");
        host.viewed = { "src/a.ts": "viewed" };
        view.rerender(tab());
        await user.keyboard("nk");

        expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("jkv");
    });

    it("stays on the last file read so far, and goes on once the next page is in", async () => {
        const user = userEvent.setup();
        const all = host.files;

        Object.assign(host, { files: all.slice(0, 2), loading: true });

        const view = render(tab());

        act(() => row("logo.png").focus());
        await user.keyboard("jn");
        expect(focused()).toBe(row("logo.png"));

        Object.assign(host, { files: all, loading: false });
        view.rerender(tab());
        await user.keyboard("j");
        expect(focused()).toBe(change(LAST));
    });

    it("hands focus to the file when a refresh takes away the change that held it", async () => {
        const user = userEvent.setup();
        const view = render(tab());

        act(() => row("src/a.ts").focus());
        await user.keyboard("jj");
        expect(focused()).toBe(change(SECOND));

        host.files = [file("src/a.ts", ONE_CHANGE)];
        view.rerender(tab());

        expect(focused()).toBe(row("src/a.ts"));
    });

    it("leaves the letters alone outside the files", async () => {
        const user = userEvent.setup();

        render(tab());

        const toolbarButton = screen.getByRole("button", { name: "Collapse all files" });

        await user.click(toolbarButton);
        await user.keyboard("jn");

        expect(focused()).toBe(toolbarButton);
    });

    it("works from a control inside a file, such as its checkbox", async () => {
        const user = userEvent.setup();

        render(tab());
        act(() => viewedBox(0).focus());
        await user.keyboard("n");

        expect(focused()).toBe(row("logo.png"));
    });

    describe("with the files grouped by kind", () => {
        const headings = () => screen.queryAllByRole("heading", { level: 3 }).map((heading) => heading.parentElement?.textContent);
        const order = () => screen.getAllByRole("button", { name: FILE_ROW }).map((button) => button.textContent?.match(FILE_ROW)?.[0]);

        beforeEach(() => {
            useDiffViewStore.setState({ groupByKind: true });
            host.files = [file("docs/a.md", ONE_CHANGE), file("pnpm-lock.yaml", null), file("src/a.test.ts", ONE_CHANGE), file("src/a.ts", TWO_CHANGES)];
        });

        it("reads code first, each kind under its heading with its own progress, and the host's order without", () => {
            host.viewed = { "docs/a.md": "viewed", "src/a.ts": "changed" };
            render(tab());

            expect(order()).toEqual(["src/a.ts", "src/a.test.ts", "docs/a.md", "pnpm-lock.yaml"]);
            expect(headings()).toEqual(["CodeViewed 0 of 1", "TestsViewed 0 of 1", "DocsViewed 1 of 1", "DependenciesViewed 0 of 1"]);

            act(() => useDiffViewStore.setState({ groupByKind: false }));

            expect(order()).toEqual(["docs/a.md", "pnpm-lock.yaml", "src/a.test.ts", "src/a.ts"]);
            expect(headings()).toEqual([]);
        });

        it("keeps a file open, and the text typed in it, when the grouping is switched", async () => {
            const user = userEvent.setup();

            render(tab());
            await user.click(row("docs/a.md"));
            await user.click(screen.getByRole("button", { name: "Comment on line 6" }));
            await user.keyboard("kept");
            act(() => useDiffViewStore.setState({ groupByKind: false }));

            expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("kept");
            expect(focused()).toBe(screen.getByRole("textbox"));
        });

        it("goes over a heading by change, by file and to what is not viewed", async () => {
            const user = userEvent.setup();

            host.viewed = { "src/a.test.ts": "viewed" };
            render(tab());
            act(() => row("src/a.ts").focus());

            await user.keyboard("jjj");
            expect(focused()).toBe(change(LAST));
            await user.keyboard("k");
            expect(focused()).toBe(change(SECOND));
            await user.keyboard("nn");
            expect(focused()).toBe(row("docs/a.md"));
            await user.keyboard("ppu");
            expect(focused()).toBe(row("docs/a.md"));
        });

        it("moves on over a heading from a file that is hidden once viewed, whose kind goes with its last file", async () => {
            const user = userEvent.setup();

            useDiffViewStore.setState({ hideViewed: true });

            const view = render(tab());

            act(() => row("src/a.test.ts").focus());
            await user.keyboard("v");

            expect(setViewed).toHaveBeenLastCalledWith(expect.objectContaining({ path: "src/a.test.ts", viewed: true }));
            expect(focused()).toBe(row("docs/a.md"));

            host.viewed = { "src/a.test.ts": "viewed" };
            view.rerender(tab());
            await waitFor(() => expect(headings()).toEqual(["CodeViewed 0 of 1", "DocsViewed 0 of 1", "DependenciesViewed 0 of 1"]));

            await user.keyboard("p");
            expect(focused()).toBe(row("src/a.ts"));
        });
    });

    describe("side by side", () => {
        const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get");

        beforeEach(() => {
            useDiffViewStore.setState({ sideBySide: true });
        });

        afterEach(() => {
            width.mockReturnValue(0);
            useDiffViewStore.setState({ sideBySide: false });
        });

        it("goes by change and by file as in one column, and a comment box says which side it is on and keeps its text", async () => {
            const user = userEvent.setup();

            width.mockReturnValue(800);
            render(tab());
            act(() => row("src/a.ts").focus());
            await user.keyboard("jj");
            expect(focused()).toBe(change(SECOND));

            await user.click(screen.getByRole("button", { name: "Comment on line 11" }));
            await user.keyboard("kept");
            expect(within(screen.getByRole("group", { name: "New file, line 11" })).getByRole<HTMLTextAreaElement>("textbox").value).toBe("kept");

            act(() => useDiffViewStore.setState({ sideBySide: false }));
            expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("kept");
            expect(screen.queryByRole("group", { name: "New file, line 11" })).toBeNull();
        });

        it("shows one column where the list is narrow, and keeps the choice", async () => {
            const user = userEvent.setup();

            width.mockReturnValue(400);
            render(tab());
            await user.click(row("src/a.ts"));

            expect(screen.getAllByText("one", { exact: false })).toHaveLength(1);
            expect(useDiffViewStore.getState().sideBySide).toBe(true);
        });
    });
});
