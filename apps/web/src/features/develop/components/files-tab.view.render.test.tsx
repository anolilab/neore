/** How the diffs are shown: all rows close at once, viewed files can be left out but never the reader's own work, and it is remembered. */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useDiffViewStore } from "../lib/diff-view-store";
import { createDraftEditStore } from "./draft-edits";
import FilesTab from "./files-tab";
import { createNewCommentStore } from "./new-comment-session";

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

const { idle, review } = vi.hoisted(() => {
    return {
        /** What the host and the draft hold, per test. */
        review: { comments: [] as unknown[], threads: [] as unknown[], viewed: ["src/a.ts"] },
        idle: { data: undefined, fetchNextPage: () => {}, hasNextPage: false, isError: false, isFetchingNextPage: false, isPending: false },
    };
});

vi.mock("../lib/use-file-text", () => {
    const reader = { read: vi.fn(), refresh: vi.fn(), userId: "user-a" };

    return { useFileText: () => reader };
});

vi.mock("../lib/use-develop", () => {
    const file = (path: string) => {
        return { additions: 1, deletions: 0, patch: null, patchState: "host_omitted", path, previousPath: null, status: "modified" };
    };

    return {
        useDevelopUser: () => "user",
        usePullRequestFiles: () => {
            return { ...idle, data: { pages: [{ files: [file("src/a.ts"), file("src/b.ts")], hasMore: false, page: 1, status: "ok" }] }, isFetching: false };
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
            return { setViewed: { mutateAsync: vi.fn() } };
        },
        useReviewDraft: () => {
            return { data: { comments: review.comments, commitId: "a".repeat(40) } };
        },
        useReviewThreads: () => {
            return { ...idle, data: { pages: [{ hasMore: false, status: "ok", threads: review.threads }] } };
        },
        useViewedFiles: () => {
            return {
                ...idle,
                data: {
                    pages: [
                        {
                            files: review.viewed.map((path) => {
                                return { path, state: "viewed" };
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

const STORES = { draftEdits: createDraftEditStore(), newComments: createNewCommentStore() };
const HIDDEN_NOTE = /1 viewed files are hidden/u;
const NATIVE = { degradation: "none", supported: true };

const files = (viewedMarks = true, focus: { path: string; token: number } | null = null) => (
    <FilesTab
        address={{ number: 7, repository: "octo/hello" }}
        baseBranch="main"
        capabilities={{ groups: { review: { lineComments: NATIVE, replies: NATIVE, ...(viewedMarks && { viewedMarks: NATIVE }) } } } as never}
        fileCount={2}
        fileLimit={3000}
        focus={focus}
        headSha={"a".repeat(40)}
        hostLabel="Host"
        leftOut={0}
        pullUrl="https://host.example/octo/hello/pull/7"
        showDiff={false}
        stores={STORES}
    />
);
const renderTab = (...args: Parameters<typeof files>) => render(files(...args));

const thread = (isResolved: boolean) => {
    return {
        canResolve: false,
        canUnresolve: false,
        comments: [{ authorLogin: "ann", body: "Why?", createdAt: 0, id: "1" }],
        id: "t1",
        isOutdated: false,
        isResolved,
        line: 1,
        path: "src/a.ts",
        side: "new",
        startLine: null,
    };
};

const row = (path: string) => screen.queryByRole("button", { name: new RegExp(path.replace(".", String.raw`\.`), "u") });

const choose = async (name: string) => {
    fireEvent.click(screen.getByRole("button", { name: "View options" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name }));
};

describe("the diff toolbar", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
        useDiffViewStore.setState({ hideViewed: false, wrapLines: false });
        Object.assign(review, { comments: [], threads: [], viewed: ["src/a.ts"] });
    });

    it.each([
        ["a pending comment", { comments: [{ body: "Rename it", id: "c1", line: 1, path: "src/a.ts", side: "new", startLine: null }] }],
        ["an unresolved thread", { threads: [thread(false)] }],
    ])("does not hide a viewed file with %s", (_name, held) => {
        Object.assign(review, held);
        useDiffViewStore.setState({ hideViewed: true });
        renderTab();

        expect(row("src/a.ts")).toBeTruthy();
    });

    it("hides a viewed file whose threads are all resolved", () => {
        review.threads = [thread(true)];
        useDiffViewStore.setState({ hideViewed: true });
        renderTab();

        expect(row("src/a.ts")).toBeNull();
    });

    it("keeps the file that was just marked viewed until focus has left it", async () => {
        useDiffViewStore.setState({ hideViewed: true });
        review.viewed = [];

        const view = renderTab();
        const box = screen.getAllByRole("checkbox", { name: "Viewed" })[0] as HTMLElement;

        act(() => box.focus());
        review.viewed = ["src/a.ts"];
        view.rerender(files());

        expect(row("src/a.ts")).toBeTruthy();

        act(() => row("src/b.ts")?.focus());

        await waitFor(() => expect(row("src/a.ts")).toBeNull());
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(row("src/b.ts"));
    });

    it("keeps a reply that is being typed when all files are collapsed, and says that they are", () => {
        review.threads = [thread(false)];
        renderTab();

        fireEvent.click(row("src/a.ts") as HTMLElement);
        fireEvent.click(screen.getByRole("button", { name: "Reply" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Reply" }), { target: { value: "Because of" } });
        fireEvent.click(screen.getByRole("button", { name: "Collapse all files" }));

        expect(screen.queryByRole("textbox", { name: "Reply" })).toBeNull();
        expect(screen.getByText("All files are collapsed")).toBeTruthy();

        fireEvent.click(row("src/a.ts") as HTMLElement);

        expect((screen.getByRole("textbox", { name: "Reply" }) as HTMLTextAreaElement).value).toBe("Because of");
    });

    it("closes every open file at once, and each can be opened again", () => {
        renderTab();

        fireEvent.click(row("src/a.ts") as HTMLElement);
        fireEvent.click(row("src/b.ts") as HTMLElement);
        fireEvent.click(screen.getByRole("button", { name: "Collapse all files" }));

        expect(row("src/a.ts")?.getAttribute("aria-expanded")).toBe("false");
        expect(row("src/b.ts")?.getAttribute("aria-expanded")).toBe("false");

        fireEvent.click(row("src/a.ts") as HTMLElement);

        expect(row("src/a.ts")?.getAttribute("aria-expanded")).toBe("true");
    });

    it("leaves viewed files out and says so, but not the one the guide points at", async () => {
        const view = renderTab();

        await choose("Hide viewed files");

        await waitFor(() => expect(row("src/a.ts")).toBeNull());
        expect(row("src/b.ts")).toBeTruthy();
        expect(screen.getByText(HIDDEN_NOTE)).toBeTruthy();
        view.unmount();

        renderTab(true, { path: "src/a.ts", token: 1 });

        expect(row("src/a.ts")?.getAttribute("aria-expanded")).toBe("true");
    });

    it("offers no viewed filter, and applies none, on a host without viewed marks", () => {
        useDiffViewStore.setState({ hideViewed: true });
        renderTab(false);

        expect(row("src/a.ts")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "View options" }));
        expect(screen.queryByRole("menuitemcheckbox", { name: "Hide viewed files" })).toBeNull();
    });

    it("remembers the choices in this browser", () => {
        renderTab();

        const wrap = screen.getByRole("button", { name: "Wrap long lines" });

        expect(wrap.getAttribute("aria-pressed")).toBe("false");
        fireEvent.click(wrap);

        expect(wrap.getAttribute("aria-pressed")).toBe("true");
        expect(JSON.parse(localStorage.getItem("develop-diff-view") ?? "{}")).toMatchObject({ state: { hideViewed: false, wrapLines: true } });
    });
});
