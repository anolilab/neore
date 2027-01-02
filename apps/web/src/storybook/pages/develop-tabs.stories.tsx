import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { useDiffViewStore } from "@/features/develop/lib/diff-view-store";
import { Route as ShortcutRoute } from "@/routes/_shortcut";
import { Route as DevelopRoute } from "@/routes/_shortcut/develop/index";
import { chatFixtures } from "@/storybook/fixtures/chat";
import type { DevelopReviewOptions } from "@/storybook/fixtures/develop-review";
import {
    CHECKS_EMPTY,
    CHECKS_PASSING,
    COMMITS,
    developReviewFixtures,
    DISCUSSIONS_TO_SETTLE,
    DISCUSSIONS_WITH_BOTS,
    DRAFT,
    FILES,
    FORKED_PULL,
    GUIDE,
    GUIDE_MANY,
    GUIDE_NOT_PLACED,
    GUIDE_ONE_READ,
    HEAD_SHA,
    LONG_GERMAN_TITLE,
    MANY_FILES,
    MARKS_KEPT_IN_NEORE,
    mediaHandler,
    MERGE_BLOCKED,
    MERGE_CLEAN,
    MERGE_STACKED,
    pullWith,
    RICH_PULL,
    SEVERAL_HOSTS,
    SPACED_FILES,
    standingOf,
    THREADS,
} from "@/storybook/fixtures/develop-review";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraHandlers, lunoraIdle, lunoraPending } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { expectInPage, PHONE } from "@/storybook/play";

// A pull request loads its page, then each tab reads its own data from the host; with four browser projects at once that can outlast a few seconds.
const PAGE_WAIT = { timeout: 15_000 } as const;

const handlers = (options: DevelopReviewOptions = {}, ...overrides: LunoraFixture[]) => {
    return {
        gateway: gatewayModelsHandler(),
        lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...developReviewFixtures(options), ...overrides),
    };
};

/**
 * The Develop page with one pull request selected, one story per tab and state: the files with a diff open, a review
 * thread and a pending comment in it, checks with a failure, commits, the guide, and the merge panel.
 */
const meta = {
    args: { levels: [], url: "/develop" },
    component: StoryPage,
    parameters: { layout: "fullscreen", msw: { handlers: handlers() } },
    title: "Pages/Develop tabs",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

type Canvas = Parameters<NonNullable<Story["play"]>>[0]["canvas"];

const SHORTCUT = { id: "/_shortcut", route: ShortcutRoute } as const;

const LEVELS = [SHORTCUT, { path: "develop/", route: DevelopRoute }];

const at = (tab: string) => `/develop?repository=acme%2Fstorefront&number=482&tab=${tab}`;

/** The card above the tabs: the first heading of level 3 on the page is its headline. */
const cardOf = async (canvas: Canvas): Promise<HTMLElement> => {
    const [headline] = await canvas.findAllByRole("heading", { level: 3 }, PAGE_WAIT);

    return headline?.closest("section") as HTMLElement;
};

/** The merge, actions and review panels sit above the tabs: bring the pull request's tab strip (not the inbox's) to the top, so the tab is what a screenshot shows. */
const showTabs = async (canvas: Canvas) => {
    const tabs = await canvas.findByRole("tablist", { name: /views$/ }, PAGE_WAIT);

    // The panels above the strip load after it: scrolling first would leave the strip pushed back below the fold.
    await lunoraIdle();
    await new Promise((resolve) => {
        setTimeout(resolve, 400);
    });
    tabs.scrollIntoView({ block: "start" });
};

/** The row of the file, whose name begins with the path: its "Ask" button holds the path too. */
const FILE_ROW = { name: /^src\/lib\/thread-titles\.ts/ } as const;

/** Two hosts connected: the page says which one its lists are of, and lets the person change it. */
export const SeveralHosts: Story = {
    args: { levels: LEVELS, url: "/develop?host=git.example.com" },
    parameters: { msw: { handlers: handlers({}, lunora(api.source_control.functions.getDevelopHost, SEVERAL_HOSTS as never)) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("combobox", { name: "Git host" }, PAGE_WAIT)).toHaveTextContent("git.example.com");
    },
};

/** A link to a repository on a server the account has not connected. */
export const UnknownServer: Story = {
    args: { levels: LEVELS, url: "/develop?repository=git.example.org%2Facme%2Fstorefront&number=482" },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("git.example.org is not connected", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const FilesList: Story = {
    args: { levels: LEVELS, url: at("files") },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

/** A host without viewed marks of its own: the count says where they are. */
export const FilesViewedKeptInNeore: Story = {
    args: { levels: LEVELS, url: at("files") },
    parameters: { msw: { handlers: handlers({}, lunora(api.source_control.functions.getDevelopHost, MARKS_KEPT_IN_NEORE as never)) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Viewed 1 of 5 files, kept in Neore", undefined, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

/** The line's own element, which starts with its sign: its code is split into coloured pieces, and its row has the same text. */
const isLine =
    (line: string) =>
    (_text: string, element: Element | null): boolean =>
        element?.textContent === line && element.firstChild?.nodeType === Node.TEXT_NODE;
const isAddedLine = isLine("+    const hit = cache.get(key);");

export const FilesDiffOpen: Story = {
    args: { levels: LEVELS, url: at("files") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT));
        await expect(await canvas.findByText(isAddedLine, undefined, PAGE_WAIT)).toBeVisible();
        // The words that changed in a line stand out in it.
        await expect(canvas.getByText(isLine("+export const titleFor = (owner: string, id: string) => {")).querySelector(".diff-word")).toHaveTextContent(
            "owner: string,",
        );
        await showTabs(canvas);
    },
};

const listedFile = (path: string): (typeof FILES)[number] => ({ ...FILES[1], path }) as (typeof FILES)[number];

const MANY_KINDS = [
    ...["docs/titles.md", "pnpm-lock.yaml", "src/lib/thread-titles.test.ts", ".github/workflows/ci.yml", "src/api.generated.ts"].map((path) =>
        listedFile(path),
    ),
    ...FILES.slice(0, 2),
];

/** The files of each kind stand under a heading with how many of them are viewed, code first. */
export const FilesByKind: Story = {
    args: { levels: LEVELS, url: at("files") },
    parameters: { msw: { handlers: handlers({ files: MANY_KINDS }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { name: "Code" }, PAGE_WAIT)).toBeVisible();

        const list = within(canvas.getByRole("group", { name: "Changed files" }));

        await expect(list.getAllByRole("heading").map((heading) => heading.textContent)).toEqual([
            "Code",
            "Tests",
            "Docs",
            "Configuration",
            "Dependencies",
            "Generated",
        ]);
        await expect(await list.findByText("Viewed 1 of 2", undefined, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

/** The second page of files waits until the story sends it. */
const laterPage = { send: () => {}, sent: Promise.resolve() };

/** A later page of files goes to its kinds, above the file the reviewer is in, which keeps its place on the screen. */
export const FilesLaterPageAbove: Story = {
    args: { levels: LEVELS, url: at("files") },
    beforeEach: () => {
        laterPage.sent = new Promise((resolve) => {
            laterPage.send = resolve;
        });
    },
    parameters: {
        msw: {
            handlers: handlers(
                {},
                lunora(api.source_control.functions.getPullRequestFiles, (async ({ page }: { page?: number }) => {
                    const isLater = page === 2;

                    if (isLater) {
                        await laterPage.sent;
                    }

                    const names = Array.from({ length: 30 }, (_, index) => `${isLater ? "src" : "docs"}/part-${String(index)}.${isLater ? "ts" : "md"}`);

                    return {
                        comparison: { baseBranch: "main", baseSha: "5a1b2c3d4e5f60718293a4b5c6d7e8f901234567", headSha: HEAD_SHA },
                        files: names.map((path) => listedFile(path)),
                        hasMore: !isLater,
                        page: page ?? 1,
                        status: "ok",
                    };
                }) as never),
            ),
        },
    },
    play: async ({ canvas }) => {
        const row = await canvas.findByRole("button", { name: /docs\/part-20\.md/ }, PAGE_WAIT);

        await userEvent.click(row);
        row.scrollIntoView({ block: "center" });

        const rows = row.closest("ul") as HTMLElement;
        const firstPage = rows.childElementCount;
        const nextFrame = async () =>
            await new Promise((resolve) => {
                requestAnimationFrame(resolve);
            });
        let top = 0;

        laterPage.send();

        // The last frame before the page is in, and the ones right after: nothing else that loads counts.
        while (rows.childElementCount === firstPage) {
            ({ top } = row.getBoundingClientRect());
            await nextFrame();
        }

        await nextFrame();
        await nextFrame();
        await expect(rows.childElementCount).toBe(firstPage + 31);
        await expect(Math.abs(row.getBoundingClientRect().top - top)).toBeLessThan(2);
        await expect(row).toHaveFocus();
    },
};

/** Going to the last file by key scrolls the page inside its frame, never the frame: nobody could scroll that back. */
export const FilesReviewKeys: Story = {
    args: { levels: LEVELS, url: at("files") },
    play: async ({ canvas }) => {
        const row = await canvas.findByRole("button", FILE_ROW, PAGE_WAIT);

        await lunoraIdle();
        row.focus();
        await userEvent.keyboard("nnnnn");
        await expect(canvas.getByRole("button", { name: /^src\/lib\/thread-titles\.test\.ts/ })).toHaveFocus();
        await expect(canvas.getByRole("main").scrollTop).toBe(0);
    },
};

/** Lines of a file chosen to ask about: the first and the last with a press each, and the chats that can be asked. */
export const FilesAskAboutLines: Story = {
    args: { levels: LEVELS, url: at("files") },
    parameters: {
        msw: {
            handlers: handlers(
                {},
                lunora(api.source_control.pr_threads.listForPullRequest, [
                    {
                        createdAt: 1,
                        kind: "linked",
                        number: 482,
                        repository: "acme/storefront",
                        requestNoun: "pull request",
                        threadId: "thread-titles",
                        title: "Trim long thread titles",
                        url: "https://github.com/acme/storefront/pull/482",
                    },
                ] as never),
            ),
        },
    },
    play: async ({ canvas }) => {
        await showTabs(canvas);
        await userEvent.click(await canvas.findByRole("button", FILE_ROW));
        await userEvent.click(await canvas.findByRole("button", { name: /^Ask about lines of src\/lib\/thread-titles\.ts/ }));

        const dialog = within(await screen.findByRole("dialog", { name: "Ask about lines" }, PAGE_WAIT));
        const lines = await dialog.findAllByRole("option", { name: /^Line \d+, / }, PAGE_WAIT);

        await userEvent.click(lines[0] as HTMLElement);
        await userEvent.click(lines[1] as HTMLElement);
        await userEvent.click(dialog.getByRole("button", { name: /^Ask about lines/ }));

        const menu = within(await screen.findByRole("menu"));

        await waitFor(() => expect(menu.getByRole("menuitem", { name: "New chat" })).toBeVisible());
        await expect(menu.getByRole("menuitem", { name: "Trim long thread titles" })).toBeVisible();
    },
};

/** Long lines break instead of scrolling sideways; the toolbar's menu has every choice by name. */
export const FilesDiffWrapped: Story = {
    args: { levels: LEVELS, url: at("files") },
    // The choice is kept in the browser: the next story starts without it.
    beforeEach: () => () => {
        useDiffViewStore.setState({ hideViewed: false, wrapLines: false });
    },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT));

        const wrap = canvas.getByRole("button", { name: "Wrap long lines" });

        await userEvent.click(wrap);
        await expect(wrap).toHaveAttribute("aria-pressed", "true");

        const line = await canvas.findByText(isAddedLine, undefined, PAGE_WAIT);

        await expect(getComputedStyle(line).whiteSpace).toBe("pre-wrap");
        await showTabs(canvas);
        await userEvent.click(canvas.getByRole("button", { name: "View options" }));

        const hide = await screen.findByRole("menuitemcheckbox", { name: "Hide viewed files" });

        // The menu fades in.
        await waitFor(() => expect(hide).toBeVisible(), PAGE_WAIT);
    },
};

/**
 * The old file beside the new one, in line however the lines wrap, with a comment under its row. A selection takes one side. A phone has no
 * room for two and shows one column.
 */
export const FilesSideBySide: Story = {
    args: { levels: LEVELS, url: at("files") },
    beforeEach: () => {
        useDiffViewStore.setState({ sideBySide: true });

        return () => {
            useDiffViewStore.setState({ sideBySide: false });
        };
    },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT));

        const added = await canvas.findByText(isLine("+export const titleFor = (owner: string, id: string) => {"), undefined, PAGE_WAIT);
        const diff = added.closest("[data-copy-rows]") as HTMLElement;
        const removed = within(diff).getByText(isLine("-export const titleFor = (id: string) => {"));
        const isWide = globalThis.matchMedia("(min-width: 768px)").matches;

        if (isWide) {
            await expect(removed.getBoundingClientRect().top).toBe(added.getBoundingClientRect().top);
            await expect(diff.scrollWidth).toBe(diff.clientWidth);

            getSelection()?.selectAllChildren(diff);
            await expect(getSelection()?.toString()).toContain("+export const titleFor");
            await expect(getSelection()?.toString()).not.toContain("return fetchTitle(id)");

            await userEvent.pointer({ keys: "[MouseLeft]", target: removed });
            getSelection()?.selectAllChildren(diff);
            await expect(getSelection()?.toString()).toContain("return fetchTitle(id)");
            await expect(getSelection()?.toString()).not.toContain("+export const titleFor");
            getSelection()?.removeAllRanges();

            await userEvent.click(within(diff).getByRole("button", { name: "Comment on line 18" }));
            await expect(await canvas.findByRole("group", { name: "New file, line 18" })).toBeVisible();
        } else {
            await expect(removed.getBoundingClientRect().top).toBeLessThan(added.getBoundingClientRect().top);
        }

        await showTabs(canvas);
    },
};

export const FilesReviewThread: Story = {
    args: { levels: LEVELS, url: at("files") },
    parameters: { msw: { handlers: handlers({ draft: DRAFT }) } },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT));
        await expect(await canvas.findByText(/Does this need an eviction/, undefined, PAGE_WAIT)).toBeVisible();
        await expect(await canvas.findByText(/Add a test where two owners share a thread id/, undefined, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

export const FilesComposer: Story = {
    args: { levels: LEVELS, url: at("files") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT));
        await userEvent.click(await canvas.findByRole("button", { name: "Comment on line 18" }, PAGE_WAIT));
        await expect(await canvas.findByRole("textbox", { name: "Comment on line 18" })).toBeVisible();
        await showTabs(canvas);
    },
};

/** A pending comment and a conversation on several lines, each with its lines named and marked, and a new one with the keyboard alone. */
export const FilesRangeComment: Story = {
    args: { levels: LEVELS, url: at("files") },
    parameters: {
        msw: {
            handlers: handlers({
                draft: {
                    ...DRAFT,
                    comments: DRAFT.comments.map((comment) => {
                        return { ...comment, startLine: 23 };
                    }),
                },
                threads: THREADS.map((thread) => (thread.isOutdated ? thread : { ...thread, startLine: 20 })),
            }),
        },
    },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT));
        await expect(await canvas.findByText("New file, lines 20 to 22", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await canvas.findByText("New file, lines 23 to 25", undefined, PAGE_WAIT)).toBeVisible();

        const first = await canvas.findByRole("button", { name: "Comment on line 17" }, PAGE_WAIT);

        first.focus();
        await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowDown}{/Shift}{Enter}");
        await expect(await canvas.findByRole("textbox", { name: /^Comment on lines 17 to/ })).toHaveFocus();
        await userEvent.click(canvas.getByRole("button", { name: "Change the lines" }));
        await expect(await canvas.findByText("Now press the comment button of the line at the other end.")).toBeVisible();
        await showTabs(canvas);
    },
};

/** Changes that are only whitespace drawn as unchanged lines, a hunk and a file with nothing else in one line, and each of them shown on request. */
export const FilesWhitespaceHidden: Story = {
    args: { levels: LEVELS, url: at("files") },
    beforeEach: () => {
        useDiffViewStore.setState({ hideWhitespace: true });

        return () => {
            useDiffViewStore.setState({ hideWhitespace: false });
        };
    },
    parameters: { msw: { handlers: handlers({ files: SPACED_FILES, threads: [] }) } },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: /rename-thread\.ts/ }, PAGE_WAIT));
        await expect(await canvas.findByText("4 whitespace changes are hidden.", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByText("Only whitespace has changed in lines 42 to 44.")).toBeVisible();

        await userEvent.click(canvas.getByRole("button", { name: /thread\.css/ }));
        await expect(await canvas.findByText(/Only whitespace has changed in this file/)).toBeVisible();

        const [, css] = canvas.getAllByRole("button", { name: "Show whitespace changes" });

        await userEvent.click(css as HTMLElement);
        await expect(await canvas.findByRole("button", { name: "Hide whitespace changes" })).toHaveFocus();
        await userEvent.click(canvas.getByRole("button", { name: "Hide whitespace changes" }));
        await showTabs(canvas);
    },
};

/** Lines of the file around its changes: twenty of a long gap at a time, a short one whole, with their numbers and without comment buttons. */
export const FilesMoreContext: Story = {
    args: { levels: LEVELS, url: at("files") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT));
        await userEvent.click(await canvas.findByRole("button", { name: "Show 9 more lines" }, PAGE_WAIT));
        await expect(await canvas.findByText("9 more lines are shown", undefined, PAGE_WAIT)).toBeInTheDocument();
        await expect(canvas.queryByRole("button", { name: "Show 9 more lines" })).toBeNull();

        const below = within(await canvas.findByRole("group", { name: /^Lines from \d+ on are not shown$/ }));

        await userEvent.click(below.getByRole("button", { name: "20 lines down" }));
        await expect(await canvas.findByText("20 more lines are shown", undefined, PAGE_WAIT)).toBeInTheDocument();
        await expect(below.getByRole("button", { name: /^All \d+ lines$/ })).toBeVisible();
        await showTabs(canvas);
    },
};

/** The pull request was pushed to while it was open: why no more can be shown, and the way to its new version. */
export const FilesMoreContextMoved: Story = {
    args: { levels: LEVELS, url: at("files") },
    parameters: { msw: { handlers: handlers({ fileText: "moved" }) } },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT));
        await userEvent.click(await canvas.findByRole("button", { name: "Show 9 more lines" }, PAGE_WAIT));
        await expect(await canvas.findByText(/has been updated since/, undefined, PAGE_WAIT)).toBeVisible();
        await expect(within(canvas.getByRole("group", { name: /^Some lines between 1 and 9/ })).getByRole("button", { name: "Refresh" })).toBeVisible();
        await showTabs(canvas);
    },
};

/** A text in the diffs of all files, the current match marked stronger than the others, with what could not be searched. Escape stays at its line. */
export const FilesSearch: Story = {
    args: { levels: LEVELS, url: at("files") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Search in the diffs" }, PAGE_WAIT));

        const box = canvas.getByRole("textbox", { name: "Search in the diffs" });

        await expect(box).toHaveFocus();
        await userEvent.type(box, "fetchtitle");
        await expect(await canvas.findByText("3 matches in 1 file")).toBeVisible();
        await userEvent.keyboard("{Enter}{Enter}");
        await expect(await canvas.findByText("2 of 3 matches in 1 file")).toBeVisible();
        await expect(canvas.getByText(/thread-titles\.ts, old file, line 15/)).toBeVisible();
        await expect(canvas.getByText(/2 files have no diff to search/)).toBeVisible();
        await waitFor(() => expect(CSS.highlights.get("diff-find-current")?.size).toBe(1));
        await expect(CSS.highlights.get("diff-find-match")?.size).toBe(3);
        await expect(box).toHaveFocus();
    },
};

/** A file by a part of its path. */
export const FilesFindFile: Story = {
    args: { levels: LEVELS, url: at("files") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("combobox", { name: "Find a file" }, PAGE_WAIT));
        await userEvent.keyboard("titles");
        await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
        await userEvent.keyboard("{Enter}");
        await waitFor(() => expect(canvas.getByRole("button", FILE_ROW)).toHaveFocus());
        await expect(canvas.getByRole("button", FILE_ROW)).toHaveAttribute("aria-expanded", "true");
    },
};

export const FilesLoading: Story = {
    args: { levels: LEVELS, url: at("files") },
    parameters: { msw: { handlers: handlers({}, lunoraPending(api.source_control.functions.getPullRequestFiles)) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("status", { name: "Loading files" }, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

export const FilesRateLimited: Story = {
    args: { levels: LEVELS, url: at("files") },
    parameters: { msw: { handlers: handlers({}, lunora(api.source_control.functions.getPullRequestFiles, { status: "rate_limited" } as never)) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Try again" }, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

export const ChecksWithFailure: Story = {
    args: { levels: LEVELS, url: at("checks") },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("unit tests (ubuntu)", undefined, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

/** A first change from a fork: the host holds its run until someone lets it start. */
export const ChecksHeldRun: Story = {
    args: { levels: LEVELS, url: at("checks") },
    parameters: { msw: { handlers: handlers({ heldRuns: [{ id: "5", name: "Pull request checks", url: null }] }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Let it run: Pull request checks" }, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

/** The description with the comments on the pull request below it, one of them being edited. */
export const Conversation: Story = {
    args: { levels: LEVELS, url: at("description") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: /Edit your comment of/ }, PAGE_WAIT));
        await expect(await canvas.findByRole("textbox", { name: "Edit your comment" })).toBeVisible();
        await showTabs(canvas);
    },
};

/** The host's Markdown: references are links, an upload loads through the backend, and a picture from elsewhere stays text. */
export const RichText: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: { ...handlers({ discussions: DISCUSSIONS_WITH_BOTS, pull: RICH_PULL, systemNotes: 4 }), media: mediaHandler() } } },
    play: async ({ canvas }) => {
        await waitFor(() => expect(canvas.getByRole<HTMLImageElement>("img", { name: "Before" }).naturalWidth).toBe(480), PAGE_WAIT);
        await expect(await canvas.findByText("#480", undefined, PAGE_WAIT)).toHaveAttribute("data-streamdown", "link");
        await expect(canvas.getByText(/!\[a badge\]/)).toBeVisible();
        await userEvent.click(await canvas.findByRole("switch", { name: "Hide comments by bots" }, PAGE_WAIT));
        await expect(canvas.getByText("2 hidden")).toBeVisible();
        await expect(canvas.queryByText("The preview is ready.")).toBeNull();
        await showTabs(canvas);
    },
};

/** A comment on the pull request as a whole that nobody has resolved is counted, and settled here. */
export const ConversationUnresolved: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: handlers({ discussions: DISCUSSIONS_TO_SETTLE }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("1 comment is unresolved", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await canvas.findByRole("button", { name: "Resolve" })).toBeVisible();
        await showTabs(canvas);
    },
};

export const ChecksEmpty: Story = {
    args: { levels: LEVELS, url: at("checks") },
    parameters: { msw: { handlers: handlers({ checks: CHECKS_EMPTY }) } },
    play: async ({ canvas }) => {
        // The turn card above the tabs says the same.
        const panel = await canvas.findByRole("tabpanel", undefined, PAGE_WAIT);

        await expect(await within(panel).findByText("No checks have run for this commit.", undefined, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

export const ChecksUnavailable: Story = {
    args: { levels: LEVELS, url: at("checks") },
    parameters: { msw: { handlers: handlers({}, lunora(api.source_control.functions.getPullRequestChecks, { status: "forbidden" } as never)) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No access", undefined, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

export const Commits: Story = {
    args: { levels: LEVELS, url: at("commits") },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Cap the title cache at 500 entries", undefined, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

export const CommitsLoading: Story = {
    args: { levels: LEVELS, url: at("commits") },
    parameters: { msw: { handlers: handlers({}, lunoraPending(api.source_control.functions.getPullRequestCommits)) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("status", { name: "Loading commits" }, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

export const CommitsFailed: Story = {
    args: { levels: LEVELS, url: at("commits") },
    parameters: {
        msw: { handlers: handlers({ commits: COMMITS }, lunora(api.source_control.functions.getPullRequestCommits, { status: "host_error" } as never)) },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Could not load this", undefined, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

/** The steps beside, each step's code under its heading with only the hunks it names open. */
export const Guide: Story = {
    args: { levels: LEVELS, url: at("guide") },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { name: "1. Per-owner title cache" }, PAGE_WAIT)).toBeVisible();
        const [count] = await canvas.findAllByText("0 of 3 read", undefined, PAGE_WAIT);

        await expect(count).toBeInTheDocument();
        await expect(await canvas.findByText(isAddedLine, undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: /^Read, next step/ })).toBeVisible();
        await showTabs(canvas);
    },
};

const guideNav = async (canvas: Canvas) => within(await canvas.findByRole("navigation", { name: "Steps of the guide" }, PAGE_WAIT));

/** A read step says so, and is counted. */
export const GuideStepRead: Story = {
    args: { levels: LEVELS, url: at("guide") },
    parameters: { msw: { handlers: handlers({ guide: GUIDE_ONE_READ }) } },
    play: async ({ canvas }) => {
        const nav = await guideNav(canvas);

        await expect(await nav.findByText("1 of 3 read", undefined, PAGE_WAIT)).toBeVisible();
        await expect(nav.getByText("Read", { exact: true })).toBeVisible();
        await showTabs(canvas);
    },
};

/** The open threads on a step's lines are counted in the step, with the findings. */
export const GuideOpenThreadsInStep: Story = {
    args: { levels: LEVELS, url: at("guide") },
    play: async ({ canvas }) => {
        const [note] = await canvas.findAllByText("1 open finding", undefined, PAGE_WAIT);

        await expect(note).toBeVisible();
        await showTabs(canvas);
    },
};

/** Files no stop names end in a last step, as a list that opens on request, not as open diffs. */
export const GuideFilesNotPlaced: Story = {
    args: { levels: LEVELS, url: at("guide") },
    parameters: { msw: { handlers: handlers({ guide: GUIDE_NOT_PLACED }) } },
    play: async ({ canvas }) => {
        const file = await canvas.findByRole("button", { name: /src\/hooks\/use-thread-list\.ts/ }, PAGE_WAIT);

        await expect(file).toHaveAttribute("aria-expanded", "false");
        await expect(await canvas.findByRole("heading", { name: "2. Not placed by the guide" }, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

/** 300 files in 30 steps: only the steps near the window draw their diffs. */
export const GuideManyFiles: Story = {
    args: { levels: LEVELS, url: at("guide") },
    parameters: { msw: { handlers: handlers({ files: MANY_FILES, guide: GUIDE_MANY }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { name: "1. Part 1" }, PAGE_WAIT)).toBeVisible();
        const [count] = await canvas.findAllByText("0 of 30 read", undefined, PAGE_WAIT);

        await expect(count).toBeInTheDocument();
        await lunoraIdle();
        await expect(canvas.getByRole("main").querySelectorAll("[data-copy-rows]").length).toBeLessThan(120);
        await showTabs(canvas);
    },
};

/** One column: a bar on top with the step and how many are read, the explanation above the code and "Mark as read" under it. */
export const GuidePhone: Story = {
    ...PHONE,
    args: { levels: LEVELS, url: at("guide") },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Step 1: Per-owner title cache", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getAllByRole("button", { name: "Read, next step" })[0]).toBeVisible();
        await expectInPage(canvas.getAllByRole("button", { name: "Read, next step" })[0] as HTMLElement);
    },
};

/** J goes to the next step from the steps, does nothing while a comment is typed, and inside the code still goes to the next change. */
export const GuideKeys: Story = {
    args: { levels: LEVELS, url: at("guide") },
    play: async ({ canvas }) => {
        const nav = await guideNav(canvas);
        const first = await nav.findByRole("button", { name: /Per-owner title cache/ }, PAGE_WAIT);

        await lunoraIdle();
        first.focus();
        await userEvent.keyboard("j");
        await waitFor(() => expect(nav.getByRole("button", { name: /Callers/ })).toHaveAttribute("aria-current", "step"));
        await userEvent.keyboard("k");
        await waitFor(() => expect(first).toHaveAttribute("aria-current", "step"));

        await userEvent.click(await canvas.findByRole("button", { name: "Comment on line 18" }, PAGE_WAIT));

        const box = await canvas.findByRole("textbox", { name: "Comment on line 18" });

        await userEvent.type(box, "jjj");
        await expect(box).toHaveValue("jjj");
        await expect(first).toHaveAttribute("aria-current", "step");

        const target = canvas.getAllByText(/src\/lib\/thread-titles\.ts/).find((element) => Object.hasOwn(element.dataset, "reviewFileTarget"));

        (target as HTMLElement).focus();
        await userEvent.keyboard("j");
        await expect(document.activeElement?.closest("[data-review-hunk]")).not.toBeNull();
        await expect(first).toHaveAttribute("aria-current", "step");
    },
};

/** A comment begun in the guide keeps its text when the step changes and when the person visits the Files tab and comes back. */
export const GuideCommentKept: Story = {
    args: { levels: LEVELS, url: at("guide") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Comment on line 18" }, PAGE_WAIT));
        await userEvent.type(await canvas.findByRole("textbox", { name: "Comment on line 18" }), "Keep this");
        await userEvent.click(canvas.getByRole("button", { name: /^Read, next step/ }));
        await expect(await canvas.findByRole("textbox", { name: "Comment on line 18" })).toHaveValue("Keep this");

        await userEvent.click(canvas.getByRole("tab", { name: /^Files/ }));
        await expect(await canvas.findByRole("button", FILE_ROW, PAGE_WAIT)).toBeVisible();
        await userEvent.click(canvas.getByRole("tab", { name: /^Guide/ }));
        await expect(await canvas.findByRole("textbox", { name: "Comment on line 18" }, PAGE_WAIT)).toHaveValue("Keep this");
    },
};

export const GuideNotWrittenYet: Story = {
    args: { levels: LEVELS, url: at("guide") },
    parameters: { msw: { handlers: handlers({ guide: null }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Write the guide" }, PAGE_WAIT)).toBeVisible();
        await showTabs(canvas);
    },
};

export const GuideStale: Story = {
    args: { levels: LEVELS, url: at("guide") },
    parameters: { msw: { handlers: handlers({ guide: { ...GUIDE, freshness: "stale", guide: { ...GUIDE.guide, headSha: "0".repeat(40) } } }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/written for an earlier commit/, undefined, PAGE_WAIT)).toBeVisible();
        // The steps stay readable, without code of another commit, and the page says so once.
        await expect(await canvas.findByRole("heading", { name: "1. Per-owner title cache" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.queryByText(/another commit than the one this guide was written for/)).toBeNull();
        await showTabs(canvas);
    },
};

export const MergeReady: Story = {
    args: { levels: LEVELS, url: at("description") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Merge options" }, PAGE_WAIT));
        await expect(await canvas.findByRole("button", { name: "Squash and merge" }, PAGE_WAIT)).toBeVisible();
    },
};

/** Every row holds the merge: a failing check, a reviewer who asks for changes, and a conflict with the base branch. */
export const ReadinessBlocked: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: {
        msw: {
            handlers: handlers({
                threads: [],
                merge: { ...MERGE_BLOCKED, autoMergeEnabled: false, state: "conflicting" },
                standing: { approvals: 0, changesRequested: 1, complete: true, earlierApprovals: 1, status: "ok", undatedApprovals: 0, viewer: null },
            }),
        },
    },
    play: async ({ canvas }) => {
        const card = await cardOf(canvas);

        await expect(await within(card).findByText("3 things are in the way", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await within(card).findByText(/1 reviewer asks for changes\. 1 approval on an earlier commit\./u, undefined, PAGE_WAIT)).toBeVisible();
        // The next action and the row both lead there.
        await userEvent.click(within(card).getAllByRole("button", { name: "Open checks" }).at(-1) as HTMLElement);
        await expect(await canvas.findByText("unit tests (ubuntu)", undefined, PAGE_WAIT)).toBeVisible();
        card.scrollIntoView({ block: "start" });
    },
};

/** Reads the host refused are shown as unread, never as ready. */
export const ReadinessUnread: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: {
        msw: {
            handlers: handlers(
                { threads: [], checks: { ...CHECKS_EMPTY, rollup: { ...CHECKS_EMPTY.rollup, state: "passing" }, total: 0 } },
                lunora(api.source_control.review_functions.getReviewStanding, { status: "rate_limited" } as never),
            ),
        },
    },
    play: async ({ canvas }) => {
        const card = await cardOf(canvas);

        await expect(await within(card).findByText("Could not read the reviews.", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await within(card).findByText("Not known whether this can merge", undefined, PAGE_WAIT)).toBeVisible();
        card.scrollIntoView({ block: "start" });
    },
};

export const MergeConfirm: Story = {
    args: { levels: LEVELS, url: at("description") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Merge options" }, PAGE_WAIT));
        await userEvent.click(await canvas.findByRole("button", { name: "Squash and merge" }, PAGE_WAIT));
        // The dialog is portalled out of the canvas.
        const note = await screen.findByText(`This merges the commit ${HEAD_SHA.slice(0, 7)}`, { exact: false }, PAGE_WAIT);

        // The dialog fades (on a phone, slides) in: wait for the end of it rather than judging its first frame.
        await waitFor(() => expect(note).toBeVisible(), PAGE_WAIT);
        await expect(screen.getByRole("checkbox", { name: "Delete the branch ada/thread-title-cache after the merge" })).not.toBeChecked();
        await expect(screen.getByRole("textbox", { name: "Commit title" })).toBeVisible();
    },
};

/** A pull request from a fork: who may push to its branch is shown and switched here. */
export const ForkMaintainerEdits: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: handlers({ pull: FORKED_PULL }) } },
    play: async ({ canvas }) => {
        // The part is shut, and mounted all the same.
        await userEvent.click(await canvas.findByRole("button", { name: "Edit, labels, reviewers" }, PAGE_WAIT));
        await expect(await canvas.findByRole("switch", { name: "Let maintainers push to this branch" }, PAGE_WAIT)).toBeChecked();
        await expect(canvas.getByText("Reviewers: ada, grace, linus@acme.test")).toBeVisible();
    },
};

/** Labels and reviewers change in one dialog and one save. */
export const LabelsAndReviewers: Story = {
    args: { levels: LEVELS, url: at("description") },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Edit, labels, reviewers" }, PAGE_WAIT));
        await userEvent.click(await canvas.findByRole("button", { name: "Labels and reviewers" }, PAGE_WAIT));

        const dialog = within(await screen.findByRole("dialog", { name: "Labels and reviewers" }, PAGE_WAIT));
        const save = await dialog.findByRole("button", { name: "Save" });

        await expect(save).toHaveAttribute("aria-disabled", "true");
        await userEvent.type(dialog.getByRole("combobox", { name: "Labels" }), "bug");
        await expect(await screen.findByRole("listbox", { name: "Labels" }, PAGE_WAIT)).toBeInTheDocument();
        await userEvent.click(await screen.findByRole("option", { name: "bug" }, PAGE_WAIT));
        await waitFor(() => expect(save).not.toHaveAttribute("aria-disabled", "true"));
    },
};

export const MergeBlockedAutoOn: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: handlers({ merge: MERGE_BLOCKED }) } },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Merge options" }, PAGE_WAIT));
        await expect(await canvas.findByRole("button", { name: "Turn off auto-merge" }, PAGE_WAIT)).toBeVisible();
    },
};

export const MergeStacked: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: handlers({ merge: MERGE_STACKED }) } },
    play: async ({ canvas }) => {
        // Every pull request that lands is listed, from the bottom up; the one already merged is not.
        await userEvent.click(await canvas.findByRole("button", { name: "Merge options" }, PAGE_WAIT));
        const list = await canvas.findByRole("list", { name: /All of these land/u }, PAGE_WAIT);

        await expect(
            within(list)
                .getAllByRole("listitem")
                .map((item) => item.textContent?.slice(0, 4)),
        ).toEqual(["#480", "#481", "#482"]);
        await expect(canvas.queryByRole("button", { name: "Merge when ready" })).toBeNull();
        await userEvent.click(await canvas.findByRole("button", { name: "Merge all 3" }, PAGE_WAIT));

        const note = await screen.findByText("from the bottom up: #480 (2222222), #481 (3333333), #482 (9f2c1d7)", { exact: false }, PAGE_WAIT);

        await waitFor(() => expect(note).toBeVisible(), PAGE_WAIT);
    },
};

const REVIEWER = { login: "you", verdict: "none" } as const;
const AUTHOR = { login: "you", verdict: "none" } as const;
const AUTHOR_PULL = pullWith({ authorLogin: "you" });
const ASKED_PULL = pullWith({ authorLogin: "jonas-b", reviewers: ["you"] });

const turn = async (canvas: Canvas) => {
    const card = await cardOf(canvas);

    await lunoraIdle();
    card.scrollIntoView({ block: "start" });

    return card;
};

/** The reader is asked: whose turn it is, how many things are in the way and whose, and a filled button for the next step. */
export const TurnAskedToReview: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: handlers({ pull: ASKED_PULL, standing: standingOf(REVIEWER) }) } },
    play: async ({ canvas }) => {
        await expect(await within(await cardOf(canvas)).findByText("jonas-b waits for your review", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await canvas.findByText("1 required check is failing", { exact: false }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Finish my review" })).toBeVisible();
        await turn(canvas);
    },
};

/** The author with a failing check, an open discussion and no review of this version: the count is of what was read. */
export const TurnAuthorThreeThingsInTheWay: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: {
        msw: {
            handlers: handlers({
                threads: [],
                merge: { ...MERGE_CLEAN, state: "conflicting" },
                pull: AUTHOR_PULL,
                standing: standingOf(AUTHOR, { changesRequested: 1 }),
            }),
        },
    },
    play: async ({ canvas }) => {
        await expect(await within(await cardOf(canvas)).findByText("3 things are in the way", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Fix the failing checks with an agent" })).toBeVisible();
        await turn(canvas);
    },
};

export const TurnNothingInTheWay: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: {
        msw: { handlers: handlers({ checks: CHECKS_PASSING, pull: AUTHOR_PULL, standing: standingOf(AUTHOR, { approvals: 1 }), threads: [] }) },
    },
    play: async ({ canvas }) => {
        await expect(await within(await cardOf(canvas)).findByText("Nothing is in the way", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await canvas.findByRole("button", { name: "Squash and merge" }, PAGE_WAIT)).toBeVisible();
        await turn(canvas);
    },
};

/** A read the host refused is never called fine. */
export const TurnNotKnown: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: {
        msw: {
            handlers: handlers(
                { threads: [], checks: CHECKS_PASSING, pull: AUTHOR_PULL },
                lunora(api.source_control.review_functions.getReviewStanding, { status: "rate_limited" } as never),
            ),
        },
    },
    play: async ({ canvas }) => {
        await expect(await within(await cardOf(canvas)).findByText("Not known whether this can merge", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Read them again" })).toBeVisible();
        await turn(canvas);
    },
};

export const TurnLoading: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: handlers({}, lunoraPending(api.source_control.functions.getPullRequestChecks)) } },
    play: async ({ canvas }) => {
        await expect(await within(await cardOf(canvas)).findByText("Reading what holds this pull request…", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const TurnDraft: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: handlers({ pull: pullWith({ authorLogin: "you", draft: true }), standing: standingOf(AUTHOR) }) } },
    play: async ({ canvas }) => {
        await expect(await within(await cardOf(canvas)).findByText("This pull request is still a draft", undefined, PAGE_WAIT)).toBeVisible();
        await turn(canvas);
    },
};

/** On a phone a row is one button to its tab. */
export const TurnOnAPhone: Story = {
    ...PHONE,
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: handlers({ pull: ASKED_PULL, standing: standingOf(REVIEWER) }) } },
    play: async ({ canvas }) => {
        await expect(await within(await cardOf(canvas)).findByText("jonas-b waits for your review", undefined, PAGE_WAIT)).toBeVisible();
        await expectInPage(await canvas.findByRole("button", { name: "Finish my review" }, PAGE_WAIT));
        await turn(canvas);
    },
};

/** A title that is long in German wraps in the header, and the card stays inside the page. */
export const TurnLongGermanTitle: Story = {
    ...PHONE,
    args: { levels: LEVELS, url: at("description") },
    parameters: {
        ...PHONE,
        msw: {
            handlers: handlers({ pull: pullWith({ authorLogin: "jonas-b", reviewers: ["you"], title: LONG_GERMAN_TITLE }), standing: standingOf(REVIEWER) }),
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { name: LONG_GERMAN_TITLE, level: 2 }, PAGE_WAIT)).toBeVisible();
        await expectInPage(await canvas.findByRole("button", { name: "Finish my review" }, PAGE_WAIT));
    },
};

/** The parts are shut, and every one is there: a press on the card's button opens the review and takes focus to it. */
export const TurnOpensYourReview: Story = {
    args: { levels: LEVELS, url: at("description") },
    parameters: { msw: { handlers: handlers({ pull: ASKED_PULL, standing: standingOf(REVIEWER) }) } },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Finish my review" }, PAGE_WAIT));
        await expect(await canvas.findByRole("textbox", { name: "Summary" }, PAGE_WAIT)).toBeVisible();
    },
};
