/** Finding a file of a change, and a text in its diffs: where it goes, what it opens, and what it leaves as it was. */

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useDiffViewStore } from "../lib/diff-view-store";
import FilesTab from "./files-tab";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => <>{(value === 1 ? one : other).split("#").join(String(value))}</>,
        Trans: ({ children }: { children: unknown }) => <>{children as never}</>,
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" }, t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (value: number, { one, other }: { one: string; other: string }) => (value === 1 ? one : other).split("#").join(String(value)) };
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

const file = (path: string, patch: string | null, patchState = patch === null ? "host_omitted" : "full") => {
    return { additions: 1, deletions: 0, patch, patchState, path, previousPath: null, status: "modified" };
};
const FILES = [
    file("src/a.ts", "@@ -1,2 +1,3 @@\n const total = 1;\n+const Total = 2;\n end"),
    file("logo.png", null),
    file("src/b.ts", "@@ -5,2 +5,2 @@\n five\n-old total\n+  nothing\n@@ -20,1 +20,1 @@\n-moved total\n+  moved total"),
    file("src/c.ts", "@@ -1,1 +1,1 @@\n-x\n+y", "truncated"),
];

const tab = () => (
    <FilesTab
        address={{ number: 7, repository: "octo/hello" }}
        baseBranch="main"
        baseSha={BASE}
        capabilities={{ groups: { review: { lineComments: NATIVE, replies: NATIVE, viewedMarks: NATIVE } } } as never}
        fileCount={4}
        fileLimit={3000}
        headSha={HEAD}
        hostLabel="Host"
        leftOut={0}
        pullUrl="https://host.example/octo/hello/pull/7"
        showDiff
    />
);

const SEARCH = { name: "Search in the diffs" };
const HIDDEN_FILE = /src\/b\.ts.*Viewed, and hidden below/u;
const B_ROW = /^src\/b\.ts/u;

const row = (path: string) => screen.getByRole("button", { name: new RegExp(`^${path.replace(".", String.raw`\.`)}`, "u") });
const isOpen = (path: string) => row(path).getAttribute("aria-expanded") === "true";
const openSearch = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", SEARCH));

    return screen.getByRole("textbox", SEARCH);
};
/** What the search says now. */
const said = () => within(screen.getByRole("search")).getByRole("status").textContent ?? "";
// eslint-disable-next-line testing-library/no-node-access -- focus placement is what these tests assert
const focused = () => document.activeElement as HTMLElement;

const scrolled = vi.fn();

beforeEach(() => {
    Element.prototype.scrollIntoView = scrolled;
    scrolled.mockClear();
    useDiffViewStore.setState({ groupByKind: false, hideViewed: false, hideWhitespace: false, sideBySide: false, wrapLines: false });
    Object.assign(host, { files: FILES, loading: false, viewed: {} });
});

describe("finding a file", () => {
    it("opens the file and goes to it, with the keyboard alone", async () => {
        const user = userEvent.setup();

        render(tab());
        await user.click(screen.getByRole("combobox", { name: "Find a file" }));
        await user.keyboard("B.TS");
        await waitFor(() => expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["src/b.ts"]));
        await user.keyboard("{Enter}");

        await waitFor(() => expect(focused()).toBe(row("src/b.ts")));
        expect(isOpen("src/b.ts")).toBe(true);
        expect((screen.getByRole("combobox", { name: "Find a file" }) as HTMLInputElement).value).toBe("");
    });

    it("says that a file is hidden as viewed, and shows it when it is chosen", async () => {
        const user = userEvent.setup();

        useDiffViewStore.setState({ hideViewed: true });
        Object.assign(host, { viewed: { "src/b.ts": "viewed" } });
        render(tab());
        expect(screen.queryByRole("button", { name: B_ROW })).toBeNull();

        await user.click(screen.getByRole("combobox", { name: "Find a file" }));
        await user.keyboard("b.ts");
        await user.click(await screen.findByRole("option", { name: HIDDEN_FILE }));

        await waitFor(() => expect(isOpen("src/b.ts")).toBe(true));
    });
});

describe("searching in the diffs", () => {
    it("counts the matches of closed files too, and moves nothing while one types", async () => {
        const user = userEvent.setup();

        render(tab());

        const box = await openSearch(user);

        expect(focused()).toBe(box);
        await user.keyboard("total");
        await waitFor(() => expect(said()).toBe("5 matches in 2 files"));
        expect(isOpen("src/a.ts")).toBe(false);
        expect(scrolled).not.toHaveBeenCalled();

        await user.click(screen.getByRole("button", { name: "Match case" }));
        await waitFor(() => expect(said()).toBe("4 matches in 2 files"));
    });

    it("goes to the next and the previous match, opens its file, says where it is, and keeps the focus in the box", async () => {
        const user = userEvent.setup();

        render(tab());

        const box = await openSearch(user);

        await user.keyboard("total{Enter}");
        await waitFor(() => expect(said()).toContain("1 of 5 matches in 2 files"));
        expect(said()).toContain("src/a.ts, line 1: const total = 1;");
        expect(isOpen("src/a.ts")).toBe(true);
        await waitFor(() => expect(scrolled).toHaveBeenCalled());

        await user.keyboard("{Enter}{Enter}");
        await waitFor(() => expect(said()).toContain("src/b.ts, old file, line 6: old total"));
        expect(isOpen("src/b.ts")).toBe(true);
        expect(focused()).toBe(box);

        await user.keyboard("{Shift>}{Enter}{/Shift}");
        await waitFor(() => expect(said()).toContain("2 of 5"));
        await user.click(screen.getByRole("button", { name: "Previous match" }));
        await user.click(screen.getByRole("button", { name: "Previous match" }));
        await waitFor(() => expect(said()).toContain("5 of 5"));
    });

    it("unfolds what hides the match, and leaves it so when the search is closed, at the line it went to", async () => {
        const user = userEvent.setup();

        useDiffViewStore.setState({ hideWhitespace: true });
        render(tab());
        await openSearch(user);
        await user.keyboard("moved total{Enter}");

        expect(await screen.findByText("-moved total")).toBeTruthy();
        await user.keyboard("{Escape}");

        expect(screen.queryByRole("search")).toBeNull();
        expect(screen.getByText("-moved total")).toBeTruthy();
        expect(focused().getAttribute("aria-label")).toBe("Comment on line 20");
        await user.keyboard("p");
        expect(focused()).toBe(row("logo.png"));
    });

    it("gives the focus back to its button when it went nowhere", async () => {
        const user = userEvent.setup();

        render(tab());
        await openSearch(user);
        await user.keyboard("total{Escape}");

        expect(focused()).toBe(screen.getByRole("button", SEARCH));
        expect(isOpen("src/a.ts")).toBe(false);
    });

    it("keeps an open comment and its text, and types a letter that is a key of the review", async () => {
        const user = userEvent.setup();

        render(tab());
        await user.click(row("src/a.ts"));
        await user.click(screen.getByRole("button", { name: "Comment on line 2" }));

        const comment = screen.getByRole("textbox", { name: "Comment on line 2" });

        await user.type(comment, "half a thought");

        const box = await openSearch(user);

        await user.keyboard("jnv{Enter}");
        expect((box as HTMLInputElement).value).toBe("jnv");
        await user.keyboard("{Escape}");

        expect(screen.getByRole("textbox", { name: "Comment on line 2" })).toBe(comment);
        expect((comment as HTMLTextAreaElement).value).toBe("half a thought");
    });

    it("goes to a match in a file that is hidden as viewed", async () => {
        const user = userEvent.setup();

        useDiffViewStore.setState({ hideViewed: true });
        Object.assign(host, { viewed: { "src/a.ts": "viewed" } });
        render(tab());
        await openSearch(user);
        await user.keyboard("const Total{Enter}");

        await waitFor(() => expect(isOpen("src/a.ts")).toBe(true));
    });

    it("says what it cannot see", async () => {
        const user = userEvent.setup();

        Object.assign(host, { loading: true });
        render(tab());
        await openSearch(user);

        const bar = screen.getByRole("search").textContent ?? "";

        expect(bar).toContain("More files are still loading.");
        expect(bar).toContain("1 file has no diff to search.");
        expect(bar).toContain("1 diff is cut short: its end is not searched.");

        await user.keyboard("nowhere");
        await waitFor(() => expect(said()).toBe("0 matches in 0 files"));
        expect(screen.getByRole("button", { name: "Next match" }).hasAttribute("disabled")).toBe(true);
    });
});
