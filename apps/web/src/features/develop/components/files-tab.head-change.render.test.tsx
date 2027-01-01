/**
 * A push moves the head the page is on while a reviewer is typing: the files of the new head are read in the background, the
 * list on screen stays (with the comment being typed), and no diff link is offered for it until the new head's patch is in.
 * The real `usePullRequestFiles` runs here; only the host read is stubbed.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { endDevelopGrant } from "../lib/use-develop";
import { createDraftEditStore } from "./draft-edits";
import FilesTab from "./files-tab";
import { createNewCommentStore } from "./new-comment-session";

const { draft, getFiles, saveComment, setViewed, viewed } = vi.hoisted(() => {
    return { draft: { data: undefined as unknown }, getFiles: vi.fn(), saveComment: vi.fn(), setViewed: vi.fn(), viewed: { on: false } };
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
    return { plural: String };
});

vi.mock("@/components/settings/settings-link", () => {
    return { default: ({ children }: { children: unknown }) => <a href="#connectors">{children as never}</a> };
});

vi.mock("@neore/backend/api", () => {
    return { api: { source_control: { functions: { getPullRequestFiles: "getPullRequestFiles" } } } };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user" } } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return { createLunoraActionQueryOptions: vi.fn(), useAction: () => getFiles, useCRPC: vi.fn(), useLunora: vi.fn() };
});

const idle = { data: undefined, fetchNextPage: vi.fn(), hasNextPage: false, isError: false, isFetchingNextPage: false, isPending: false };

vi.mock("../lib/use-review", () => {
    return {
        useReviewActions: () => {
            return { setViewed: { isPending: false, mutateAsync: setViewed, variables: undefined } };
        },
        useDraftMutations: () => {
            return { deleteComment: { mutateAsync: vi.fn() }, saveComment: { mutateAsync: saveComment } };
        },
        useReviewDraft: () => draft,
        useReviewThreads: () => idle,
        useViewedFiles: () => idle,
    };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { edit: String, write: String };
        },
    };
});

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const PULL = "https://github.com/octo/hello/pull/7";
const file = { additions: 1, deletions: 0, patch: "@@ -1,1 +1,1 @@\n+fresh\n", patchState: "full", path: "src/a.ts", previousPath: null, status: "modified" };

/** The stores a view above the tab keeps, when a test leaves the tab and comes back to it. */
const kept: { stores: { draftEdits: ReturnType<typeof createDraftEditStore>; newComments: ReturnType<typeof createNewCommentStore> } | undefined } = {
    stores: undefined,
};

/** What the tab last asked for: a page the host answers is stamped with the comparison at the time it is read. */
const asked = { base: "main", head: "" };

const read = (files: unknown[], more = false, page = 1) => {
    return {
        comparison: {
            get baseBranch() {
                return asked.base;
            },
            baseSha: "s",
            get headSha() {
                return asked.head;
            },
        },
        files,
        hasMore: more,
        page,
        status: "ok",
    };
};

const FILE_ROW = /src\/a\.ts/;
const FILE_B = /src\/b\.ts/;
const NO_LONGER_SHOWN = /this diff no longer shows that line/;
const COMMENT_NOT_ADDED = /may be out of date, so the comment was not added/;
const OTHER_BASE = /another base branch/;
const UNVERIFIED = /could not be verified/;
const FALLBACK_NOTE = /Your unsaved comment on line 1 of src\/a\.ts was written on an earlier revision \(aaaaaaa\)/;
const EARLIER_REVISION_LIST = /from an earlier revision/;
const EARLIER_REVISION = "An earlier revision is shown while the latest loads…";
/** The host's anchor for `src/a.ts`: `diff-` and the SHA-256 of the path. */
const FILE_ANCHOR = "diff-072fc23b941d05af2383888f292b78e406e0e82a4a3f8ee698113dd9bcc79e5f";

const TabUnderTest = ({ baseBranch, headSha, reviewable }: { baseBranch: string; headSha: string; reviewable: boolean }) => (
    <FilesTab
        address={{ number: 7, repository: "octo/hello" }}
        baseBranch={baseBranch}
        baseSha="s"
        capabilities={
            (reviewable
                ? {
                      groups: {
                          review: {
                              lineComments: { degradation: "none", supported: true },
                              ...(viewed.on && { viewedMarks: { degradation: "none", supported: true } }),
                          },
                      },
                  }
                : {}) as never
        }
        fileCount={1}
        fileLimit={3000}
        headSha={headSha}
        hostLabel="GitHub"
        leftOut={0}
        pullUrl={PULL}
        showDiff
        stores={kept.stores}
    />
);

const tab = (headSha: string, reviewable: boolean, baseBranch = "main") => {
    asked.head = headSha;
    asked.base = baseBranch;

    return <TabUnderTest baseBranch={baseBranch} headSha={headSha} reviewable={reviewable} />;
};

/** Renders the tab on head A, with A's files read, the row open, and the first line's composer open. */
const openOnHeadA = async (reviewable = true) => {
    const client = new QueryClient();
    const wrapper = (headSha: string, baseBranch: string) => <QueryClientProvider client={client}>{tab(headSha, reviewable, baseBranch)}</QueryClientProvider>;
    const view = render(wrapper(HEAD_A, "main"));

    fireEvent.click(await screen.findByRole("button", { name: FILE_ROW }));

    return {
        // Leaves the tab (the view above it stays, with the text typed in it) and opens it again.
        leaveAndReturnAt: (headSha: string) => {
            view.rerender(<QueryClientProvider client={client}>{null}</QueryClientProvider>);
            view.rerender(wrapper(headSha, "main"));
        },
        rerenderAt: (headSha: string, baseBranch = "main") => view.rerender(wrapper(headSha, baseBranch)),
    };
};

/** The tab with the Viewed mark on, and `stale` as given: the page on screen is, or is not, confirmed current. */
const viewedTab = (client: QueryClient, isStale: boolean) => (
    <QueryClientProvider client={client}>
        <FilesTab
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            baseSha="s"
            capabilities={
                {
                    groups: {
                        review: { lineComments: { degradation: "none", supported: true }, viewedMarks: { degradation: "none", supported: true } },
                    },
                } as never
            }
            fileCount={1}
            fileLimit={3000}
            headSha={HEAD_A}
            hostLabel="GitHub"
            leftOut={0}
            pullUrl={PULL}
            showDiff
            stale={isStale}
        />
    </QueryClientProvider>
);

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

describe("FilesTab: the head changes while the list is on screen", () => {
    beforeEach(() => {
        // A denial outlives a tab: one test's must not stand for the next one's.
        endDevelopGrant();
        kept.stores = undefined;
        getFiles.mockReset();
        saveComment.mockReset();
        draft.data = undefined;
        setViewed.mockReset();
        viewed.on = false;
    });

    it("keeps the loaded list, and a comment being typed, while the new head's files load", async () => {
        const user = userEvent.setup();

        const second: { asked?: () => void; resolve?: (value: unknown) => void } = {};
        const secondAsked = new Promise<void>((resolve) => {
            second.asked = resolve;
        });
        const newer = { ...file, patch: "@@ -1,1 +1,1 @@\n+newer\n" };

        getFiles
            .mockResolvedValueOnce(read([file]))
            // The new head's first page arrives at once, and its second one is still being read.
            .mockResolvedValueOnce(read([newer], true, 1))
            .mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        second.resolve = resolve;
                        second.asked?.();
                    }),
            );

        const { rerenderAt } = await openOnHeadA();

        await user.click(await screen.findByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox"), "half a thought");

        expect(screen.queryByText(EARLIER_REVISION)).toBeNull();

        // A push lands: the new head's files are being read, and the list is not swapped for a loading state.
        rerenderAt(HEAD_B);
        // The first page of the new head arrives, and its render asks for the second one.
        await act(async () => {
            await secondAsked;
        });

        expect(getFiles).toHaveBeenCalledTimes(3);
        expect(screen.queryByRole("status", { name: "Loading files" })).toBeNull();
        expect(screen.queryByText("+newer", { exact: false })).toBeNull();
        // The list on screen is marked as the earlier revision's while the new one loads.
        expect(screen.getByText(EARLIER_REVISION)).toBeTruthy();
        expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("half a thought");

        // The new head's files are all in: the list refreshes to them and the text is still there.
        await act(async () => {
            second.resolve?.(read([], false, 2));
        });

        expect(await screen.findByText("+newer", { exact: false })).toBeTruthy();
        expect(screen.queryByText(EARLIER_REVISION)).toBeNull();
        expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("half a thought");
    });

    it("says the latest could not be loaded, not that it loads, when the new revision's read failed and the earlier list stays", async () => {
        getFiles.mockResolvedValueOnce(read([file])).mockResolvedValueOnce({ status: "rate_limited" });

        const { rerenderAt } = await openOnHeadA();

        rerenderAt(HEAD_B);
        await screen.findByRole("button", { name: "Try again" });

        expect(screen.queryByText(EARLIER_REVISION)).toBeNull();
        expect(screen.getByText("An earlier revision is shown; the latest could not be loaded.")).toBeTruthy();
    });

    it("keeps a comment being typed when the new head's files are answered as rate limited, also while the retry runs", async () => {
        const user = userEvent.setup();

        getFiles
            .mockResolvedValueOnce(read([file]))
            .mockResolvedValueOnce({ status: "rate_limited" })
            // The retry never answers.
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const { rerenderAt } = await openOnHeadA();

        await user.click(await screen.findByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox"), "half a thought");
        rerenderAt(HEAD_B);

        const retry = await screen.findByRole("button", { name: "Try again" });

        expect(screen.getByRole("alert").textContent).toContain("Rate limited");
        expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("half a thought");

        await user.click(retry);
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(3));

        expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("half a thought");
    });

    it("reads the new head's second page although a page of the earlier head's list was refused", async () => {
        getFiles
            .mockResolvedValueOnce(read([file], true, 1))
            .mockResolvedValueOnce({ status: "rate_limited" })
            .mockResolvedValueOnce(read([{ ...file, patch: "@@ -1,1 +1,1 @@\n+newer\n" }], true, 1))
            // The new head's second page never answers.
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const { rerenderAt } = await openOnHeadA();

        await screen.findByRole("alert");
        rerenderAt(HEAD_B);
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(4));

        expect(getFiles).toHaveBeenLastCalledWith({
            expected: { baseBranch: "main", baseSha: "s", headSha: HEAD_B },
            number: 7,
            page: 2,
            repository: "octo/hello",
        });
    });

    it.each([true, false])(
        "offers no line link for the earlier head's patch still on screen, and links to the files page once the new head's patch is in (reviewable: %s)",
        async (reviewable) => {
            const user = userEvent.setup();

            const writeText = vi.fn(async () => {});
            const second: { resolve?: (value: unknown) => void } = {};

            Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
            getFiles.mockResolvedValueOnce(read([file])).mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        second.resolve = resolve;
                    }),
            );

            const { rerenderAt } = await openOnHeadA(reviewable);
            const copy = "Copy link to the new file, line 1";

            await screen.findByTitle(copy);
            rerenderAt(HEAD_B);

            expect(getFiles).toHaveBeenCalledTimes(2);

            // The patch on screen is head A's: its line numbers can name other lines on the host's page for the newest head.
            expect(screen.getByText("+fresh", { exact: true })).toBeTruthy();
            expect(screen.queryByTitle(copy)).toBeNull();

            await act(async () => {
                second.resolve?.(read([{ ...file, patch: "@@ -1,1 +1,1 @@\n+newer\n" }]));
            });

            // The write starts inside the click.
            await user.click(await screen.findByTitle(copy));

            expect(writeText).toHaveBeenCalledTimes(1);
            expect(writeText).toHaveBeenCalledWith(`${PULL}/files#${FILE_ANCHOR}R1`);
        },
    );

    it("shows the loading state, not an earlier revision with no files, when the first head was only refused and the next head is still loading", async () => {
        getFiles
            .mockResolvedValueOnce({ status: "rate_limited" })
            // The next head's first page never answers.
            .mockImplementationOnce(async () => await new Promise(() => {}));

        const client = new QueryClient();
        const wrapper = (headSha: string) => <QueryClientProvider client={client}>{tab(headSha, true)}</QueryClientProvider>;
        const view = render(wrapper(HEAD_A));

        await screen.findByRole("button", { name: "Try again" });

        view.rerender(wrapper(HEAD_B));

        expect(await screen.findByRole("status", { name: "Loading files" })).toBeTruthy();
        expect(screen.queryByText(EARLIER_REVISION)).toBeNull();
        expect(screen.queryByText("Loaded 0 of", { exact: false })).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("offers a kept-apart comment to cancel, and hands focus to the list, when the files read failed and left no file rows", async () => {
        const user = userEvent.setup();

        getFiles.mockResolvedValueOnce(read([file]));

        const { rerenderAt } = await openOnHeadA();

        await user.click(await screen.findByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox"), "half a thought");
        getFiles.mockResolvedValueOnce({ status: "forbidden" });
        rerenderAt(HEAD_B);
        await screen.findByRole("button", { name: "Try again" });

        const cancel = screen.getByRole("button", { name: "Cancel" });

        cancel.focus();
        await user.click(cancel);

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).not.toBe(document.body);
    });

    it("offers no copy link and no new comment on the retained diff once the pull request on screen is stale", async () => {
        const user = userEvent.setup();

        getFiles.mockResolvedValueOnce(read([file]));
        asked.head = HEAD_A;
        asked.base = "main";

        const client = new QueryClient();
        const stale = (isStale: boolean) => (
            <QueryClientProvider client={client}>
                <FilesTab
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    baseSha="s"
                    capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
                    fileCount={1}
                    fileLimit={3000}
                    headSha={HEAD_A}
                    hostLabel="GitHub"
                    leftOut={0}
                    pullUrl={PULL}
                    showDiff
                    stale={isStale}
                />
            </QueryClientProvider>
        );
        const view = render(stale(false));

        await user.click(await screen.findByRole("button", { name: FILE_ROW }));
        await screen.findByTitle("Copy link to the new file, line 1");
        expect(screen.getByRole("button", { name: "Comment on line 1" })).toBeTruthy();

        // A refresh of the pull request was refused: what is on screen is the last confirmed page.
        view.rerender(stale(true));

        expect(screen.queryByTitle("Copy link to the new file, line 1")).toBeNull();
        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();
    });

    it("offers no copy link and no new comment while the header refresh is running or paused, and keeps the text being typed", async () => {
        const user = userEvent.setup();

        getFiles.mockResolvedValueOnce(read([file]));
        asked.head = HEAD_A;
        asked.base = "main";

        const client = new QueryClient();
        const view = (refreshing: boolean) => (
            <QueryClientProvider client={client}>
                <FilesTab
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    baseSha="s"
                    capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
                    fileCount={1}
                    fileLimit={3000}
                    headSha={HEAD_A}
                    hostLabel="GitHub"
                    leftOut={0}
                    pullUrl={PULL}
                    refreshing={refreshing}
                    showDiff
                />
            </QueryClientProvider>
        );
        const { rerender } = render(view(false));

        await user.click(await screen.findByRole("button", { name: FILE_ROW }));
        await screen.findByTitle("Copy link to the new file, line 1");
        await user.click(screen.getByRole("button", { name: "Comment on line 1" }));
        await user.type(screen.getByRole("textbox"), "half a thought");

        rerender(view(true));

        expect(screen.queryByTitle("Copy link to the new file, line 1")).toBeNull();
        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();
        expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("half a thought");
    });

    it("keeps the viewed mark off while the pull request on screen is stale, though head and base match", async () => {
        const user = userEvent.setup();

        viewed.on = true;
        setViewed.mockResolvedValue({ status: "ok" });
        getFiles.mockResolvedValueOnce(read([file]));
        asked.head = HEAD_A;
        asked.base = "main";

        const client = new QueryClient();
        const view = (isStale: boolean) => viewedTab(client, isStale);
        const { rerender } = render(view(false));

        const checkbox = await screen.findByRole("checkbox", { name: "Viewed" });

        expect(checkbox.getAttribute("aria-disabled")).not.toBe("true");

        rerender(view(true));
        await user.click(screen.getByRole("checkbox", { name: "Viewed" }));

        expect(screen.getByRole("checkbox", { name: "Viewed" }).getAttribute("aria-disabled")).toBe("true");
        expect(setViewed).not.toHaveBeenCalled();
    });

    it("keeps keyboard focus on the Viewed mark when a refresh starts and the mark is held", async () => {
        viewed.on = true;
        getFiles.mockResolvedValueOnce(read([file]));
        asked.head = HEAD_A;
        asked.base = "main";

        const client = new QueryClient();
        const view = (isStale: boolean) => viewedTab(client, isStale);
        const { rerender } = render(view(false));
        const checkbox = await screen.findByRole("checkbox", { name: "Viewed" });

        checkbox.focus();

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(checkbox);

        rerender(view(true));

        const held = screen.getByRole("checkbox", { name: "Viewed" });

        expect(held.getAttribute("aria-disabled")).toBe("true");
        // A natively disabled control is blurred by the browser; this one is held with aria-disabled, so it keeps focus.
        expect(held.hasAttribute("disabled")).toBe(false);
        // eslint-disable-next-line testing-library/no-node-access -- see above
        expect(document.activeElement).toBe(held);
    });

    it("says the latest could not be loaded, not that it loads, when page one is another comparison and page two throws", async () => {
        getFiles.mockResolvedValueOnce(read([file]));

        const { rerenderAt } = await openOnHeadA();

        // Page one of the new head's read names another comparison; the second page fails.
        getFiles
            .mockResolvedValueOnce({ ...read([file], true, 1), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } })
            .mockRejectedValueOnce(new Error("page 2 failed"));
        rerenderAt(HEAD_B);
        await screen.findByRole("button", { name: "Try again" });

        expect(screen.queryByText(EARLIER_REVISION)).toBeNull();
        expect(screen.getByText("An earlier revision is shown; the latest could not be loaded.")).toBeTruthy();
    });

    it.each([
        ["head", { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) }],
        ["base commit", { baseBranch: "main", baseSha: "other", headSha: HEAD_A }],
        ["base branch", { baseBranch: "release", baseSha: "s", headSha: HEAD_A }],
    ])("offers no copy link and no comment while the files read reports another %s than the header, until the header names it", async (_name, reported) => {
        const user = userEvent.setup();

        getFiles.mockResolvedValueOnce({ ...read([file]), comparison: reported });
        asked.head = HEAD_A;
        asked.base = "main";

        const client = new QueryClient();
        const tabFor = (baseBranch: string, baseSha: string, headSha: string) => (
            <QueryClientProvider client={client}>
                <FilesTab
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch={baseBranch}
                    baseSha={baseSha}
                    capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
                    fileCount={1}
                    fileLimit={3000}
                    headSha={headSha}
                    hostLabel="GitHub"
                    leftOut={0}
                    pullUrl={PULL}
                    showDiff
                />
            </QueryClientProvider>
        );
        const { rerender } = render(tabFor("main", "s", HEAD_A));

        await user.click(await screen.findByRole("button", { name: FILE_ROW }));
        await screen.findByText("+fresh", { exact: true });

        expect(screen.queryByTitle("Copy link to the new file, line 1")).toBeNull();
        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();

        // The header refresh lands and names the comparison the files were read at: the actions are offered.
        rerender(tabFor(reported.baseBranch, reported.baseSha, reported.headSha));

        expect(await screen.findByTitle("Copy link to the new file, line 1")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Comment on line 1" })).toBeTruthy();
    });

    it("offers no Viewed mark, copy link or comment when neither the header nor the files response names a base commit", async () => {
        const user = userEvent.setup();

        viewed.on = true;
        setViewed.mockResolvedValue({ status: "ok" });
        // A response with no comparison, for a header with no base commit.
        getFiles.mockResolvedValueOnce({ files: [file], hasMore: false, page: 1, status: "ok" });

        render(
            <QueryClientProvider client={new QueryClient()}>
                <FilesTab
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    capabilities={
                        {
                            groups: {
                                review: { lineComments: { degradation: "none", supported: true }, viewedMarks: { degradation: "none", supported: true } },
                            },
                        } as never
                    }
                    fileCount={1}
                    fileLimit={3000}
                    headSha={HEAD_A}
                    hostLabel="GitHub"
                    leftOut={0}
                    pullUrl={PULL}
                    showDiff
                />
            </QueryClientProvider>,
        );

        await user.click(await screen.findByRole("button", { name: FILE_ROW }));
        await screen.findByText("+fresh", { exact: true });

        const checkbox = screen.getByRole("checkbox", { name: "Viewed" });

        expect(checkbox.getAttribute("aria-disabled")).toBe("true");
        await user.click(checkbox);
        expect(setViewed).not.toHaveBeenCalled();
        expect(screen.queryByTitle("Copy link to the new file, line 1")).toBeNull();
        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();
    });

    it.each([
        ["names no base commit", undefined],
        ["names an empty base commit", ""],
    ])("shows the patches with no earlier-revision note when the files response %s and the header has none", async (_name, reportedBaseSha) => {
        const user = userEvent.setup();

        asked.head = HEAD_A;
        asked.base = "main";
        getFiles.mockResolvedValueOnce({ ...read([file]), comparison: { baseBranch: "main", baseSha: reportedBaseSha, headSha: HEAD_A } });

        render(
            <QueryClientProvider client={new QueryClient()}>
                <FilesTab
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    capabilities={{ groups: { review: { lineComments: { degradation: "none", supported: true } } } } as never}
                    fileCount={1}
                    fileLimit={3000}
                    headSha={HEAD_A}
                    hostLabel="GitHub"
                    leftOut={0}
                    pullUrl={PULL}
                    showDiff
                />
            </QueryClientProvider>,
        );

        await user.click(await screen.findByRole("button", { name: FILE_ROW }));
        await screen.findByText("+fresh", { exact: true });

        expect(screen.queryByText("An earlier revision is shown; the latest could not be loaded.")).toBeNull();
        expect(screen.queryByText(EARLIER_REVISION)).toBeNull();
        expect(screen.queryByRole("button", { name: "Comment on line 1" })).toBeNull();
    });

    it("keeps keyboard focus in the Files panel when Try again for a comparison mismatch is activated and its button goes", async () => {
        const user = userEvent.setup();

        const other = { ...read([file]), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } };

        getFiles
            .mockResolvedValueOnce(other)
            .mockResolvedValueOnce(other)
            .mockImplementationOnce(async () => await new Promise(() => {}));
        render(<QueryClientProvider client={new QueryClient()}>{tab(HEAD_A, true)}</QueryClientProvider>);

        const retry = await screen.findByRole("button", { name: "Try again" });

        retry.focus();
        await user.click(retry);
        await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());

        // eslint-disable-next-line testing-library/no-node-access -- the panel is the container around the list
        const panel = screen.getByRole("list").closest('[tabindex="-1"]');

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(panel);
        expect(panel?.getAttribute("tabindex")).toBe("-1");
    });

    it("keeps keyboard focus in the Files panel when Try again after a later page failed over a first page read at another comparison starts the list over", async () => {
        const user = userEvent.setup();

        const other = { ...read([file], true, 1), comparison: { baseBranch: "main", baseSha: "s", headSha: "z".repeat(40) } };

        getFiles
            .mockResolvedValueOnce(other)
            .mockRejectedValueOnce(new Error("page 2 failed"))
            .mockImplementationOnce(async () => await new Promise(() => {}));
        render(<QueryClientProvider client={new QueryClient()}>{tab(HEAD_A, true)}</QueryClientProvider>);

        const retry = await screen.findByRole("button", { name: "Try again" });

        retry.focus();
        await user.click(retry);
        await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());

        // The button is gone with the notice: the panel that holds the file list has focus, not the document.
        expect(document.activeElement?.contains(screen.getByRole("list"))).toBe(true);
    });

    it("keeps keyboard focus in the Files panel when Try again for a rate limited second page removes the notice and its button", async () => {
        const user = userEvent.setup();

        getFiles
            .mockResolvedValueOnce(read([file], true, 1))
            .mockResolvedValueOnce({ status: "rate_limited" })
            // The retry never answers.
            .mockImplementationOnce(async () => await new Promise(() => {}));
        render(<QueryClientProvider client={new QueryClient()}>{tab(HEAD_A, true)}</QueryClientProvider>);

        const retry = await screen.findByRole("button", { name: "Try again" });

        // The first page stays on screen: only the failed page's notice goes.
        expect(screen.getByText("src/a.ts")).toBeTruthy();

        retry.focus();
        await user.click(retry);
        await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());

        expect(screen.getByText("src/a.ts")).toBeTruthy();

        // eslint-disable-next-line testing-library/no-node-access -- the panel is the container around the list
        const panel = screen.getByRole("list").closest('[tabindex="-1"]');

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(panel);
        expect(panel?.getAttribute("tabindex")).toBe("-1");
    });

    it("keeps the viewed mark off while the header refresh is running or paused", async () => {
        const user = userEvent.setup();

        viewed.on = true;
        setViewed.mockResolvedValue({ status: "ok" });
        getFiles.mockResolvedValueOnce(read([file]));
        asked.head = HEAD_A;
        asked.base = "main";

        const client = new QueryClient();
        const view = (refreshing: boolean) => (
            <QueryClientProvider client={client}>
                <FilesTab
                    address={{ number: 7, repository: "octo/hello" }}
                    baseBranch="main"
                    baseSha="s"
                    capabilities={
                        {
                            groups: {
                                review: { lineComments: { degradation: "none", supported: true }, viewedMarks: { degradation: "none", supported: true } },
                            },
                        } as never
                    }
                    fileCount={1}
                    fileLimit={3000}
                    headSha={HEAD_A}
                    hostLabel="GitHub"
                    leftOut={0}
                    pullUrl={PULL}
                    refreshing={refreshing}
                    showDiff
                />
            </QueryClientProvider>
        );
        const { rerender } = render(view(false));
        const checkbox = await screen.findByRole("checkbox", { name: "Viewed" });

        expect(checkbox.getAttribute("aria-disabled")).not.toBe("true");

        rerender(view(true));
        await user.click(screen.getByRole("checkbox", { name: "Viewed" }));

        expect(screen.getByRole("checkbox", { name: "Viewed" }).getAttribute("aria-disabled")).toBe("true");
        expect(setViewed).not.toHaveBeenCalled();
    });

    it("keeps the viewed mark off, and unwritten, while the patch on screen was compared with another base branch, and on again once the new one is in", async () => {
        const user = userEvent.setup();

        const second: { resolve?: (value: unknown) => void } = {};

        viewed.on = true;
        setViewed.mockResolvedValue({ status: "ok" });
        getFiles.mockResolvedValueOnce(read([file])).mockImplementationOnce(
            async () =>
                await new Promise((resolve) => {
                    second.resolve = resolve;
                }),
        );

        const { rerenderAt } = await openOnHeadA();
        const checkbox = { name: "Viewed" };

        const first = await screen.findByRole("checkbox", checkbox);

        expect(first.getAttribute("aria-disabled")).not.toBe("true");

        rerenderAt(HEAD_A, "release");

        await user.click(screen.getByRole("checkbox", checkbox));

        expect(screen.getByRole("checkbox", checkbox).getAttribute("aria-disabled")).toBe("true");
        expect(setViewed).not.toHaveBeenCalled();

        await act(async () => {
            second.resolve?.(read([file]));
        });
        await waitFor(() => expect(screen.getByRole("checkbox", checkbox).getAttribute("aria-disabled")).not.toBe("true"));
        await user.click(screen.getByRole("checkbox", checkbox));

        expect(setViewed).toHaveBeenCalledTimes(1);
        // The mark names the comparison the box was shown for, so the host can refuse it once the pull request has left it.
        expect(setViewed).toHaveBeenCalledWith({ expected: { baseBranch: "release", baseSha: "s", headSha: HEAD_A }, path: file.path, viewed: true });
    });

    it("lists an old-side pending comment apart, as not verifiable, when this view did not save it, and does not guess its base from the diff on screen", async () => {
        const withRemoval = { ...file, patch: "@@ -1,1 +1,1 @@\n-gone\n+fresh\n" };

        draft.data = {
            comments: [{ body: "old note", id: "c1", line: 1, path: "src/a.ts", side: "old", startLine: null }],
            commitId: HEAD_A,
            submitting: false,
        };
        getFiles.mockResolvedValue(read([withRemoval]));

        await openOnHeadA();

        const section = await screen.findByRole("region", { name: UNVERIFIED });

        expect(section.textContent).toContain("old note");
        expect(screen.getAllByText("old note")).toHaveLength(1);
    });

    it("lists an old-side comment saved from the base it was written on apart when a retarget lands before the saved comment arrives", async () => {
        const user = userEvent.setup();

        const withRemoval = { ...file, patch: "@@ -1,1 +1,1 @@\n-gone\n+fresh\n" };

        saveComment.mockResolvedValue({ commentId: "c1", status: "ok" });
        draft.data = { comments: [], commitId: HEAD_A, submitting: false };
        getFiles.mockResolvedValue(read([withRemoval]));

        const { rerenderAt } = await openOnHeadA();
        // The removed line is first: the comment is on the old side, against base `main`.
        const [oldSide] = await screen.findAllByRole("button", { name: "Comment on line 1" });

        await user.click(oldSide as HTMLElement);
        await user.type(screen.getByRole("textbox"), "old note");
        await user.click(screen.getByRole("button", { name: "Add to review" }));
        await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));

        // A retarget replaces the patch before the saved comment reaches this view.
        rerenderAt(HEAD_A, "release");
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByRole("status", { name: "Loading files" })).toBeNull());
        draft.data = {
            comments: [{ body: "old note", id: "c1", line: 1, path: "src/a.ts", side: "old", startLine: null }],
            commitId: HEAD_A,
            submitting: false,
        };
        rerenderAt(HEAD_A, "release");

        const section = await screen.findByRole("region", { name: OTHER_BASE });

        expect(section.textContent).toContain("old note");
    });

    it("tells the reviewer to sign in again, not that the host refused, when the read is rejected as UNAUTHORIZED", async () => {
        getFiles.mockResolvedValueOnce(read([file])).mockRejectedValueOnce(Object.assign(new Error("unauthorized"), { code: "UNAUTHORIZED" }));

        const { rerenderAt } = await openOnHeadA();

        rerenderAt(HEAD_B);

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Your session has expired");
        expect(screen.queryByText("+fresh", { exact: true })).toBeNull();
    });

    it("gives a comment the base of the save that made it, not of a later save at the same line", async () => {
        const withRemoval = { ...file, patch: "@@ -1,1 +1,1 @@\n-gone\n+fresh\n" };
        const comment = (id: string) => {
            return { body: "old note", id, line: 1, path: "src/a.ts", side: "old", startLine: null };
        };
        const addOnOldSide = async (text: string) => {
            const [oldSide] = await screen.findAllByRole("button", { name: "Comment on line 1" });

            fireEvent.click(oldSide as HTMLElement);
            fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
            fireEvent.click(screen.getByRole("button", { name: "Add to review" }));
        };

        saveComment.mockResolvedValueOnce({ commentId: "c1", status: "ok" }).mockResolvedValueOnce({ commentId: "c2", status: "ok" });
        draft.data = { comments: [], commitId: HEAD_A, submitting: false };
        getFiles.mockResolvedValue(read([withRemoval]));

        const { rerenderAt } = await openOnHeadA();

        await addOnOldSide("first");
        await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));
        rerenderAt(HEAD_A, "release");
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.queryByRole("status", { name: "Loading files" })).toBeNull());
        await addOnOldSide("second");
        await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(2));

        draft.data = { comments: [comment("c1"), comment("c2")], commitId: HEAD_A, submitting: false };
        rerenderAt(HEAD_A, "release");

        // The first was written on `main`, the second on `release`: only the second sits under the line.
        const section = await screen.findByRole("region", { name: OTHER_BASE });

        expect(section.textContent).toContain("old note");
        expect(screen.getAllByText("old note")).toHaveLength(2);
    });

    it("keeps an edit of a pending comment in progress when the head changes, and saves it against the draft's own commit", async () => {
        const user = userEvent.setup();

        saveComment.mockResolvedValue({ status: "ok" });
        draft.data = { comments: [{ body: "old", id: "c1", line: 1, path: "src/a.ts", side: "new", startLine: null }], commitId: HEAD_A, submitting: false };
        getFiles.mockResolvedValueOnce(read([file])).mockResolvedValueOnce(read([{ ...file, patch: "@@ -1,1 +1,1 @@\n+newer\n" }]));

        const { rerenderAt } = await openOnHeadA();

        await user.click(await screen.findByRole("button", { name: "Edit" }));
        await user.clear(screen.getByLabelText("Edit comment"));
        await user.type(screen.getByLabelText("Edit comment"), "half an edit");

        // The new head's files arrive: the draft's line numbers no longer fit the patch, so its card moves to the earlier-revision list.
        rerenderAt(HEAD_B);
        await screen.findByRole("region", { name: EARLIER_REVISION_LIST });

        expect((screen.getByLabelText("Edit comment") as HTMLTextAreaElement).value).toBe("half an edit");

        await user.click(screen.getByRole("button", { name: "Save" }));
        await screen.findByRole("button", { name: "Edit" });

        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ body: "half an edit", commentId: "c1", commitId: HEAD_A }));
    });

    describe("a pending comment's editor, when a push moves its card", () => {
        const newer = { ...file, patch: "@@ -1,1 +1,1 @@\n+newer\n" };
        /** A save that stays pending until the test settles it with `release`. */
        const hold = () => {
            let release: (value: unknown) => void = () => {};
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
            const promise = new Promise((resolve) => {
                release = resolve;
            });

            return { promise, release };
        };

        /** Opens the edit on head A and types, then lets head B's files in so the card moves to the earlier-revision list. */
        const editThenMove = async (save: () => Promise<unknown>) => {
            saveComment.mockImplementation(save);
            draft.data = {
                comments: [{ body: "old", id: "c1", line: 1, path: "src/a.ts", side: "new", startLine: null }],
                commitId: HEAD_A,
                submitting: false,
            };
            getFiles.mockResolvedValueOnce(read([file])).mockResolvedValueOnce(read([newer]));

            const { rerenderAt } = await openOnHeadA();

            fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
            fireEvent.change(screen.getByLabelText("Edit comment"), { target: { value: "half an edit" } });

            return { rerenderAt };
        };

        it("keeps the editor disabled while the save the earlier card started is running, then shows its refusal with the text kept", async () => {
            const user = userEvent.setup();

            const held = hold();
            const { rerenderAt } = await editThenMove(async () => await held.promise);

            await user.click(screen.getByRole("button", { name: "Save" }));
            rerenderAt(HEAD_B);
            await screen.findByRole("region", { name: EARLIER_REVISION_LIST });

            expect((screen.getByLabelText("Edit comment") as HTMLTextAreaElement).disabled).toBe(true);
            expect(screen.getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe("true");
            expect(saveComment).toHaveBeenCalledTimes(1);

            await act(async () => {
                held.release({ status: "rate_limited" });
            });

            expect(screen.getByRole("alert").textContent).toContain("rate_limited");
            expect((screen.getByLabelText("Edit comment") as HTMLTextAreaElement).value).toBe("half an edit");
            expect((screen.getByLabelText("Edit comment") as HTMLTextAreaElement).disabled).toBe(false);
        });

        it("closes the moved editor when the save the earlier card started succeeds", async () => {
            const user = userEvent.setup();

            const held = hold();
            const { rerenderAt } = await editThenMove(async () => await held.promise);

            await user.click(screen.getByRole("button", { name: "Save" }));
            rerenderAt(HEAD_B);
            await screen.findByRole("region", { name: EARLIER_REVISION_LIST });
            await act(async () => {
                held.release({ status: "ok" });
            });

            expect(screen.queryByLabelText("Edit comment")).toBeNull();
            expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
        });

        it("restores the text and leaves focus where the reviewer put it when the editor did not hold focus", async () => {
            const { rerenderAt } = await editThenMove(async () => {
                return { status: "ok" };
            });
            const toggle = screen.getByRole("button", { name: FILE_ROW });

            toggle.focus();
            rerenderAt(HEAD_B);
            await screen.findByRole("region", { name: EARLIER_REVISION_LIST });

            expect((screen.getByLabelText("Edit comment") as HTMLTextAreaElement).value).toBe("half an edit");
            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            expect(document.activeElement).toBe(screen.getByRole("button", { name: FILE_ROW }));
        });

        it.each(["Save", "Cancel"])("gives the replacing editor's %s button focus when the one it replaces had it", async (name) => {
            const { rerenderAt } = await editThenMove(async () => {
                return { status: "ok" };
            });

            screen.getByRole("button", { name }).focus();
            rerenderAt(HEAD_B);
            await screen.findByRole("region", { name: EARLIER_REVISION_LIST });

            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            expect(document.activeElement).toBe(screen.getByRole("button", { name }));
        });

        it("gives the replacing editor focus when the one it replaces held it", async () => {
            const { rerenderAt } = await editThenMove(async () => {
                return { status: "ok" };
            });

            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            expect(document.activeElement).toBe(screen.getByLabelText("Edit comment"));

            rerenderAt(HEAD_B);
            await screen.findByRole("region", { name: EARLIER_REVISION_LIST });

            // eslint-disable-next-line testing-library/no-node-access -- see above
            expect(document.activeElement).toBe(screen.getByLabelText("Edit comment"));
        });
    });

    it.each([true, false])(
        "moves keyboard focus to the file's own button when the line copy control that held it goes with a head change (reviewable: %s)",
        async (reviewable) => {
            getFiles.mockResolvedValueOnce(read([file])).mockImplementationOnce(async () => await new Promise(() => {}));

            const { rerenderAt } = await openOnHeadA(reviewable);
            const copy = await screen.findByTitle("Copy link to the new file, line 1");

            copy.focus();

            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            expect(document.activeElement).toBe(copy);

            rerenderAt(HEAD_B);

            expect(screen.queryByTitle("Copy link to the new file, line 1")).toBeNull();
            // eslint-disable-next-line testing-library/no-node-access -- see above
            expect(document.activeElement).toBe(screen.getByRole("button", { name: FILE_ROW }));
        },
    );

    it("lets the browser scroll the file's button into view when focus moves to it, so focus never lands off screen", async () => {
        getFiles.mockResolvedValueOnce(read([file])).mockImplementationOnce(async () => await new Promise(() => {}));

        const { rerenderAt } = await openOnHeadA(true);
        const copy = await screen.findByTitle("Copy link to the new file, line 1");
        const toggle = screen.getByRole("button", { name: FILE_ROW });
        const focus = vi.spyOn(toggle, "focus");

        copy.focus();
        rerenderAt(HEAD_B);

        expect(focus).toHaveBeenCalledTimes(1);
        expect(focus).toHaveBeenCalledWith();
    });

    it("hands focus to the list when the file itself is removed by a refresh while a line copy control in it held focus", async () => {
        getFiles.mockResolvedValueOnce(read([file]));

        const { rerenderAt } = await openOnHeadA(true);
        const copy = await screen.findByTitle("Copy link to the new file, line 1");

        copy.focus();
        getFiles.mockResolvedValueOnce(read([{ ...file, path: "src/b.ts" }]));
        rerenderAt(HEAD_B);
        await screen.findByRole("button", { name: FILE_B });

        expect(screen.queryByRole("button", { name: FILE_ROW })).toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).not.toBe(document.body);
    });

    it("hands focus to the list when the file is removed by a refresh while its Viewed mark held focus", async () => {
        viewed.on = true;
        getFiles.mockResolvedValueOnce(read([file]));

        const { rerenderAt } = await openOnHeadA(true);
        const checkbox = await screen.findByRole("checkbox", { name: "Viewed" });

        checkbox.focus();
        getFiles.mockResolvedValueOnce(read([{ ...file, path: "src/b.ts" }]));
        rerenderAt(HEAD_B);
        await screen.findByRole("button", { name: FILE_B });

        expect(screen.queryByRole("button", { name: FILE_ROW })).toBeNull();
        // The list container is the element the fix hands focus to: the panel around the file list.
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("list").closest('[tabindex="-1"]'));
    });

    it("leaves focus where it is when no line copy control held it at a head change", async () => {
        getFiles.mockResolvedValueOnce(read([file])).mockImplementationOnce(async () => await new Promise(() => {}));

        const { rerenderAt } = await openOnHeadA(true);
        const toggle = screen.getByRole("button", { name: FILE_ROW });

        await screen.findByRole("button", { name: "Comment on line 1" });
        toggle.focus();
        rerenderAt(HEAD_B);

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(toggle);
    });

    it.each([true, false])(
        "offers no line link for a patch compared with another base branch, with the same head, until the new comparison's patch is in (reviewable: %s)",
        async (reviewable) => {
            const second: { resolve?: (value: unknown) => void } = {};

            getFiles.mockResolvedValueOnce(read([file])).mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        second.resolve = resolve;
                    }),
            );

            const { rerenderAt } = await openOnHeadA(reviewable);
            const copy = "Copy link to the new file, line 1";

            await screen.findByTitle(copy);
            // The pull request is retargeted: same head, another base.
            rerenderAt(HEAD_A, "release");

            expect(getFiles).toHaveBeenCalledTimes(2);
            expect(screen.queryByTitle(copy)).toBeNull();

            await act(async () => {
                second.resolve?.(read([{ ...file, patch: "@@ -1,1 +1,1 @@\n+newer\n" }]));
            });

            expect(await screen.findByTitle(copy)).toBeTruthy();
        },
    );

    describe("a new comment being typed when the head changes", () => {
        const typeOnHeadA = async () => {
            getFiles.mockResolvedValueOnce(read([file]));
            // The review already holds a comment (on another file) at head A: its commit is the one a new comment is saved at.
            draft.data = {
                comments: [{ body: "kept", id: "z1", line: 1, path: "src/z.ts", side: "new", startLine: null }],
                commitId: HEAD_A,
                submitting: false,
            };

            const opened = await openOnHeadA();

            fireEvent.click(await screen.findByRole("button", { name: "Comment on line 1" }));
            fireEvent.change(screen.getByRole("textbox"), { target: { value: "half a thought" } });

            return opened;
        };

        it.each([
            ["the changed files no longer list the file", [] as unknown[]],
            ["the file comes back without a patch", [{ ...file, patch: null, patchState: "host_omitted" }]],
        ])("keeps it, apart from the file rows, where it can be saved or discarded, when %s", async (_name, files) => {
            const user = userEvent.setup();

            saveComment.mockResolvedValue({ status: "ok" });
            const { rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce(read(files));
            rerenderAt(HEAD_B);

            expect(await screen.findByText(FALLBACK_NOTE)).toBeTruthy();
            expect((screen.getByRole("textbox", { name: "Comment on line 1 of src/a.ts" }) as HTMLTextAreaElement).value).toBe("half a thought");

            // It saves for the line and revision it was opened on, not another one.
            await user.click(screen.getByRole("button", { name: "Add to review" }));

            await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));
            expect(saveComment).toHaveBeenCalledWith(
                expect.objectContaining({ body: "half a thought", commitId: HEAD_A, line: 1, path: "src/a.ts", side: "new" }),
            );
        });

        it("stays apart, not under a line, when the file comes back in a later revision", async () => {
            const user = userEvent.setup();

            const { rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce(read([])).mockResolvedValueOnce(read([{ ...file, patch: "@@ -1,1 +1,1 @@\n+unrelated\n" }]));
            rerenderAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);
            rerenderAt("c".repeat(40));
            // The row came back closed.
            await user.click(await screen.findByRole("button", { name: FILE_ROW }));
            await screen.findByText("+unrelated", { exact: false });

            // Still the comment written on A, shown inside the file below its diff, not on the new line 1.
            expect(screen.getByText(NO_LONGER_SHOWN)).toBeTruthy();
            expect((screen.getByRole("textbox", { name: "Comment on line 1" }) as HTMLTextAreaElement).value).toBe("half a thought");
        });

        it("is offered apart, to edit, save or cancel, when the new revision's listing stopped on a failed page without the file", async () => {
            const user = userEvent.setup();

            const { rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce(read([{ ...file, path: "src/b.ts" }], true, 1)).mockRejectedValueOnce(new Error("page 2 failed"));
            rerenderAt(HEAD_B);
            await screen.findByRole("button", { name: "Try again" });

            expect(screen.getByText(FALLBACK_NOTE)).toBeTruthy();
            expect((screen.getByRole("textbox", { name: "Comment on line 1 of src/a.ts" }) as HTMLTextAreaElement).value).toBe("half a thought");

            await user.click(screen.getByRole("button", { name: "Cancel" }));

            expect(screen.queryByRole("textbox")).toBeNull();
        });

        it("hands keyboard focus to the list when the kept-apart comment is saved and its editor, which held focus, goes", async () => {
            const user = userEvent.setup();

            saveComment.mockResolvedValue({ commentId: "n1", status: "ok" });

            const { rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce(read([]));
            rerenderAt(HEAD_A);
            rerenderAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);
            screen.getByRole("textbox").focus();
            await user.click(screen.getByRole("button", { name: "Add to review" }));
            await act(async () => {
                await Promise.resolve();
            });

            expect(screen.queryByRole("textbox")).toBeNull();
            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            expect(document.activeElement).not.toBe(document.body);
        });

        it("does not move focus when the editor goes after a save while focus was somewhere else", async () => {
            const user = userEvent.setup();

            saveComment.mockResolvedValue({ commentId: "n1", status: "ok" });

            const { rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce(read([]));
            rerenderAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);
            screen.getByRole("textbox").focus();
            await user.click(screen.getByRole("button", { name: "Add to review" }));
            // The reviewer clicks on plain content while the save runs: focus goes to the page.
            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            (document.activeElement as HTMLElement).blur();
            await act(async () => {
                await Promise.resolve();
            });

            expect(screen.queryByRole("textbox")).toBeNull();
            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            expect(document.activeElement).toBe(document.body);
        });

        it("keeps the comment on its line, not apart, when the new read starts with no listing yet and then loads", async () => {
            const user = userEvent.setup();

            const { rerenderAt } = await typeOnHeadA();

            // The new head is denied, then the retry is read from scratch: for a moment there is no listing at all.
            getFiles.mockResolvedValueOnce({ status: "forbidden" });
            rerenderAt(HEAD_B);
            await screen.findByRole("button", { name: "Try again" });
            getFiles.mockResolvedValueOnce(read([file]));
            await user.click(screen.getByRole("button", { name: "Try again" }));
            await user.click(await screen.findByRole("button", { name: FILE_ROW }));

            expect(screen.queryByText(FALLBACK_NOTE)).toBeNull();
        });

        it("saves nothing from a kept-apart composer while the files read is refused for access", async () => {
            const user = userEvent.setup();

            saveComment.mockClear();

            const { rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce({ status: "forbidden" });
            rerenderAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);
            await user.click(screen.getByRole("button", { name: "Add to review" }));

            expect(await screen.findByText(COMMENT_NOT_ADDED)).toBeTruthy();
            expect(saveComment).not.toHaveBeenCalled();
        });

        it("keeps a kept-apart composer from saving while a denial is unresolved, though a later notice replaced its message", async () => {
            const user = userEvent.setup();

            saveComment.mockClear();

            const { rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce({ status: "forbidden" }).mockResolvedValueOnce({ status: "rate_limited" });
            rerenderAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);
            await user.click(screen.getByRole("button", { name: "Try again" }));
            await screen.findByText("Rate limited");
            await user.click(screen.getByRole("button", { name: "Add to review" }));

            expect(await screen.findByText(COMMENT_NOT_ADDED)).toBeTruthy();
            expect(saveComment).not.toHaveBeenCalled();
        });

        it("keeps a kept-apart composer from saving when Files is left and opened again after a denial and a rate-limited retry", async () => {
            const user = userEvent.setup();

            saveComment.mockClear();
            kept.stores = { draftEdits: createDraftEditStore(), newComments: createNewCommentStore() };

            const { leaveAndReturnAt, rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce({ status: "forbidden" }).mockResolvedValueOnce({ status: "rate_limited" });
            rerenderAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);
            await user.click(screen.getByRole("button", { name: "Try again" }));
            await screen.findByText("Rate limited");

            leaveAndReturnAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);
            await user.click(screen.getByRole("button", { name: "Add to review" }));

            expect(await screen.findByText(COMMENT_NOT_ADDED)).toBeTruthy();
            expect(saveComment).not.toHaveBeenCalled();
        });

        it("does not let a review row with no comments in it fix the review to the earlier revision", async () => {
            const user = userEvent.setup();

            saveComment.mockClear();
            getFiles.mockResolvedValueOnce(read([file]));
            // A draft row exists at head A, but holds no comment: it does not hold a new comment to head A.
            draft.data = { comments: [], commitId: HEAD_A, submitting: false };

            const { rerenderAt } = await openOnHeadA();

            await user.click(await screen.findByRole("button", { name: "Comment on line 1" }));
            await user.type(screen.getByRole("textbox"), "half a thought");
            getFiles.mockResolvedValueOnce(read([]));
            rerenderAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);
            await user.click(screen.getByRole("button", { name: "Add to review" }));

            const alert = await screen.findByRole("alert");

            expect(alert.textContent).toContain("earlier revision");
            expect(saveComment).not.toHaveBeenCalled();
        });

        it("hands keyboard focus to the list when the kept-apart comment that held it is cancelled", async () => {
            const user = userEvent.setup();

            const { rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce(read([]));
            rerenderAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);

            const cancel = screen.getByRole("button", { name: "Cancel" });

            cancel.focus();
            await user.click(cancel);

            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            expect(document.activeElement).not.toBe(document.body);
        });

        it("can be discarded from the place it was kept in", async () => {
            const user = userEvent.setup();

            const { rerenderAt } = await typeOnHeadA();

            getFiles.mockResolvedValueOnce(read([]));
            rerenderAt(HEAD_B);
            await screen.findByText(FALLBACK_NOTE);
            await user.click(screen.getByRole("button", { name: "Cancel" }));

            expect(screen.queryByRole("textbox")).toBeNull();
            expect(screen.queryByText(FALLBACK_NOTE)).toBeNull();
        });
    });
});
