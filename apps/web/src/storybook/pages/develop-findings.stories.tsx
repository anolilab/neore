import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { Route as ShortcutRoute } from "@/routes/_shortcut";
import { Route as DevelopRoute } from "@/routes/_shortcut/develop/index";
import { chatFixtures } from "@/storybook/fixtures/chat";
import type { FindingsStoryOptions } from "@/storybook/fixtures/develop-findings";
import { developFindingsFixtures, EARLIER_SHA, GERMAN_FINDINGS, manyFindings, READING } from "@/storybook/fixtures/develop-findings";
import { developReviewFixtures } from "@/storybook/fixtures/develop-review";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers, lunoraIdle } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { expectInPage, PHONE } from "@/storybook/play";

const PAGE_WAIT = { timeout: 15_000 } as const;

/** Every story has its own store: a dismissal in one is not read by another. */
const handlers = (options: FindingsStoryOptions = {}) => {
    return {
        gateway: gatewayModelsHandler(),
        lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...developReviewFixtures(), ...developFindingsFixtures(options)),
    };
};

/** The findings tab of a pull request: what Neore found and what people and bots left open, in three shelves. */
const meta = {
    args: {
        levels: [
            { id: "/_shortcut", route: ShortcutRoute },
            { path: "develop/", route: DevelopRoute },
        ],
        url: "/develop?repository=acme%2Fstorefront&number=482&tab=findings",
    },
    component: StoryPage,
    parameters: { layout: "fullscreen", msw: { handlers: handlers() } },
    title: "Pages/Develop findings",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

type Canvas = Parameters<NonNullable<Story["play"]>>[0]["canvas"];

const MUST_FIX = "A signed-out owner shares one cache entry";
const SHOULD_FIX = "The cache outlives the second sign-out path";

const row = async (canvas: Canvas, title: string) => await canvas.findByRole("button", { name: new RegExp(`^${title}`, "u") }, PAGE_WAIT);

/** The actions of the row one opened by its title: several rows can stand open at once. */
const actionsOf = async (canvas: Canvas, title: string) => within(((await row(canvas, title)) as HTMLElement).closest("li") as HTMLElement);

const openHeading = async (canvas: Canvas) => await canvas.findByRole("heading", { level: 3, name: /^Open/u }, PAGE_WAIT);

export const Normal: Story = {
    parameters: { msw: { handlers: handlers() } },
    play: async ({ canvas }) => {
        const first = await row(canvas, MUST_FIX);

        // The first one stands open, the others shut.
        await expect(first).toHaveAttribute("aria-expanded", "true");
        await expect(await row(canvas, SHOULD_FIX)).toHaveAttribute("aria-expanded", "false");
        await expect(await canvas.findByText(/3 of 5 files were read, up to commit 9f2c1d7\. 2 were not\./u)).toBeVisible();
        await expect(canvas.getAllByText("New").length).toBeGreaterThan(0);
        await expect(canvas.getAllByText("Seen only now").length).toBeGreaterThan(0);
        await expect(await openHeading(canvas)).toHaveTextContent("5");
        await expect(canvas.getByRole("button", { name: /Fix with an agent/u })).toBeVisible();
    },
};

export const Dismissing: Story = {
    parameters: { msw: { handlers: handlers() } },
    play: async ({ canvas }) => {
        await row(canvas, MUST_FIX);
        await userEvent.click(await canvas.findByRole("button", { name: /Dismiss…/u }));

        await expect(await canvas.findByText("Why is this not to be fixed here?")).toBeVisible();
        await expect(canvas.getByText("Only you see this.")).toBeVisible();
        await expect(canvas.queryByText(/comes back/u)).toBeNull();

        // Typing in the note triggers nothing: no key of the tab acts on it.
        const note = canvas.getByRole("textbox", { name: /Note for yourself/u });

        await userEvent.type(note, "fdrjk");
        await expect(note).toHaveValue("fdrjk");
        await expect(canvas.getByText("Why is this not to be fixed here?")).toBeVisible();
    },
};

export const DismissedAndUndone: Story = {
    parameters: { msw: { handlers: handlers() } },
    play: async ({ canvas }) => {
        await row(canvas, MUST_FIX);
        await expect(await openHeading(canvas)).toHaveTextContent("5");

        await userEvent.click(await canvas.findByRole("button", { name: /Dismiss…/u }));
        await userEvent.click(await canvas.findByRole("button", { name: "Dismiss it" }));

        // Focus goes to Undo, and the count goes down.
        const undo = await canvas.findByRole("button", { name: "Undo" });

        await waitFor(() => expect(undo).toHaveFocus());
        await waitFor(async () => await expect(await openHeading(canvas)).toHaveTextContent("4"), PAGE_WAIT);

        await userEvent.click(undo);

        // Back to the finding, and the count goes up.
        await waitFor(async () => await expect(await row(canvas, MUST_FIX)).toHaveFocus(), PAGE_WAIT);
        await waitFor(async () => await expect(await openHeading(canvas)).toHaveTextContent("5"), PAGE_WAIT);
    },
};

export const Keys: Story = {
    parameters: { msw: { handlers: handlers() } },
    play: async ({ canvas }) => {
        const first = await row(canvas, MUST_FIX);

        first.focus();
        await userEvent.keyboard("j");

        const second = await row(canvas, SHOULD_FIX);

        await waitFor(() => expect(second).toHaveFocus());
        await expect(second).toHaveAttribute("aria-expanded", "true");

        await userEvent.keyboard("k");
        await waitFor(() => expect(first).toHaveFocus());

        // D asks why; R opens a reply on a thread; both leave the letters to the field they open.
        await userEvent.keyboard("d");
        await expect(await canvas.findByText("Why is this not to be fixed here?")).toBeVisible();
        await userEvent.click(canvas.getByRole("button", { name: "Keep it open" }));

        const thread = await row(canvas, "Does this need an eviction");

        thread.focus();
        await userEvent.keyboard("r");
        await expect(await canvas.findByRole("textbox", { name: /Reply/u })).toBeVisible();
    },
};

export const ThreadDismissedAndClosed: Story = {
    parameters: { msw: { handlers: handlers() } },
    play: async ({ canvas }) => {
        const thread = await row(canvas, "Does this need an eviction");

        await userEvent.click(thread);

        const inRow = await actionsOf(canvas, "Does this need an eviction");

        await userEvent.click(await inRow.findByRole("button", { name: /Dismiss…/u }, PAGE_WAIT));
        await expect(await canvas.findByText("Your reason is posted as a reply and the thread is closed.", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByText("This is not a problem here.")).toBeVisible();
        await userEvent.click(canvas.getByRole("button", { name: "Dismiss it" }));

        // The reply and the close are two calls to the host, one after the other.
        await expect(await canvas.findByText(/Undoing opens the thread again/u, undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** The reply was posted, the host would not close the thread: the page says so in one block, with one button that closes it. */
export const ResolveFailedAfterReply: Story = {
    parameters: { msw: { handlers: handlers({ failResolve: true }) } },
    play: async ({ canvas }) => {
        const thread = await row(canvas, "Does this need an eviction");

        await userEvent.click(thread);

        const inRow = await actionsOf(canvas, "Does this need an eviction");

        await userEvent.click(await inRow.findByRole("button", { name: /Dismiss…/u }, PAGE_WAIT));
        await userEvent.click(await canvas.findByRole("button", { name: "Dismiss it" }, PAGE_WAIT));

        await waitFor(async () => await expect(await canvas.findByText("Your reason is posted, the thread is still open.")).toBeVisible(), PAGE_WAIT);
        await expect(canvas.getAllByRole("button", { name: "Close the thread" })).toHaveLength(1);
        await waitFor(() => expect(canvas.queryByText("Why is this not to be fixed here?")).toBeNull(), PAGE_WAIT);
    },
};

export const Empty: Story = {
    parameters: { msw: { handlers: handlers({ discussions: [], findings: [], threads: [] }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Nothing found in the 3 files that were read.", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByText("That says nothing about the 2 that were not.")).toBeVisible();
    },
};

export const NoReadingYet: Story = {
    parameters: { msw: { handlers: handlers({ discussions: [], findings: [], reading: null, threads: [] }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Neore has not read this pull request yet.", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Go to the guide" })).toBeVisible();
    },
};

export const ReadingFromAComputer: Story = {
    parameters: { msw: { handlers: handlers({ reading: { ...READING, readCount: null, source: "host", unread: [] } }) } },
    play: async ({ canvas }) => {
        await expect(
            await canvas.findByText(/Your computer's agent read this up to commit 9f2c1d7\. Which files it read is not known\./u, undefined, PAGE_WAIT),
        ).toBeVisible();
    },
};

export const NewerCommits: Story = {
    parameters: { msw: { handlers: handlers({ reading: { ...READING, headSha: EARLIER_SHA, previousHeadSha: null } }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("The change has newer commits since.", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Read it again in the guide" })).toBeVisible();
    },
};

export const OneSourceFailed: Story = {
    parameters: { msw: { handlers: handlers({ failing: "threads" }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/Could not read the review threads\. The rest is shown\./u, undefined, PAGE_WAIT)).toBeVisible();
        await row(canvas, MUST_FIX);
        // Not counted as complete.
        await expect(await openHeading(canvas)).toHaveTextContent("At least");
    },
};

export const Loading: Story = {
    parameters: { msw: { handlers: handlers({ loading: true }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("status", { name: "Loading the findings" }, PAGE_WAIT)).toBeVisible();
    },
};

export const Many: Story = {
    parameters: { msw: { handlers: handlers({ findings: manyFindings(47) }) } },
    play: async ({ canvas }) => {
        await row(canvas, String.raw`Finding number 1(?!\d)`);
        await lunoraIdle();
        await expect(await openHeading(canvas)).toHaveTextContent("49");
    },
};

export const ManyCutAtFifty: Story = {
    parameters: { msw: { handlers: handlers({ findings: manyFindings(62) }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: /^Show \d+ more: /u }, PAGE_WAIT)).toBeVisible();
    },
};

export const Phone: Story = {
    ...PHONE,
    parameters: { msw: { handlers: handlers() } },
    play: async ({ canvas }) => {
        await expectInPage(await row(canvas, MUST_FIX));
        await expectInPage(await canvas.findByRole("button", { name: /Fix with an agent/u }));
    },
};

export const LongGermanTitles: Story = {
    parameters: { msw: { handlers: handlers({ findings: GERMAN_FINDINGS }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/Der Zwischenspeicher für abgemeldete Besitzer verwechselt/u, undefined, PAGE_WAIT)).toBeVisible();
    },
};
