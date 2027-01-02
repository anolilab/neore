import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { Route as ShortcutRoute } from "@/routes/_shortcut";
import { Route as DevelopRoute } from "@/routes/_shortcut/develop/index";
import { DAY } from "@/storybook/clock";
import { chatFixtures } from "@/storybook/fixtures/chat";
import type { QueueOptions } from "@/storybook/fixtures/develop-queue";
import { pull, QUEUE_LISTS, queueFixtures } from "@/storybook/fixtures/develop-queue";
import { developReviewFixtures, LONG_GERMAN_TITLE } from "@/storybook/fixtures/develop-review";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraAnswered, lunoraHandlers, lunoraIdle } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { expectInPage, PHONE, pressable } from "@/storybook/play";

const PAGE_WAIT = { timeout: 15_000 } as const;

const handlers = (options: QueueOptions = {}) => {
    return {
        gateway: gatewayModelsHandler(),
        lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...developReviewFixtures(), ...queueFixtures(options)),
    };
};

/** The Develop page without a pull request open: the review queue, and what opening one of its entries leads to. */
const meta = {
    args: {
        levels: [
            { id: "/_shortcut", route: ShortcutRoute },
            { path: "develop/", route: DevelopRoute },
        ],
        url: "/develop",
    },
    component: StoryPage,
    parameters: { layout: "fullscreen", msw: { handlers: handlers() } },
    title: "Pages/Develop queue",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

const first = async (canvas: ReturnType<typeof within>) =>
    await canvas.findByRole("heading", { level: 3, name: "Send the receipt again when the first mail bounces" }, PAGE_WAIT);

export const Queue: Story = {
    play: async ({ canvas }) => {
        await first(canvas);
        await expect(await canvas.findByText("jonas-b has waited 2 days for your review")).toBeVisible();
        await expect(canvas.getByText("First because others wait for it the longest.")).toBeVisible();
        await expect(await canvas.findByText("Yours: checks fail")).toBeVisible();
        await expect(canvas.getByText("Yours: approved, nothing in the way")).toBeVisible();
    },
};

export const FirstOneSkipped: Story = {
    parameters: { msw: { handlers: handlers({ skips: [{ number: 482, repository: "example/shop", until: Date.UTC(2026, 10, 6) + DAY }] }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 3, name: "Faster search in the order archive" }, PAGE_WAIT)).toBeVisible();
        const note = await canvas.findByText(/skipped until tomorrow/);

        await userEvent.click(within(note.closest("p") as HTMLElement).getByRole("button", { name: "Show them" }));
        await expect(await canvas.findByRole("button", { name: "Bring back: Send the receipt again when the first mail bounces" })).toBeVisible();
    },
};

export const WithoutFacts: Story = {
    parameters: { msw: { handlers: handlers({ withoutFacts: true }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("jonas-b asks for your review, open for 8 days", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByText("First because it has been open the longest.")).toBeVisible();
        await expect(canvas.queryByText(/Yours: checks fail/)).toBeNull();
        // Theirs, with nothing said of what they wait for: never "waits for others".
        await expect(await canvas.findByText("Yours, and what they wait for is not known")).toBeVisible();
        await expect(canvas.queryByText(/wait for others/)).toBeNull();
    },
};

export const FactsFailed: Story = {
    parameters: { msw: { handlers: handlers({ facts: "failed" }) } },
    play: async ({ canvas }) => {
        await first(canvas);
        await expect(await canvas.findByText(/Could not read what your pull requests wait for/, undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
        await expect(canvas.queryByText(/wait for others/)).toBeNull();
    },
};

export const OnlyTheFirstPagesLookedAt: Story = {
    parameters: {
        msw: {
            handlers: handlers({
                more: true,
                lists: { drafts: [pull(9, "Try a new footer", "tilda-w", "example/shop", DAY, true)], mine: [], needsMyReview: [], readyToMerge: [] },
            }),
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/Only the first pull request was looked at/, undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.queryByText("Nothing waits for you")).toBeNull();
    },
};

export const ListFailed: Story = {
    parameters: { msw: { handlers: handlers({ failed: ["mine"] }) } },
    play: async ({ canvas }) => {
        await first(canvas);
        await expect(await canvas.findByText(/Not read: Mine/)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Try again" })).toBeVisible();
    },
};

export const Empty: Story = {
    parameters: { msw: { handlers: handlers({ lists: { drafts: [], mine: [], needsMyReview: [], readyToMerge: [] } }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Nothing waits for you", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByText(/Looked at: Needs my review, Mine, Ready to merge, and Drafts/)).toBeVisible();
    },
};

export const Loading: Story = {
    parameters: { msw: { handlers: handlers({ loading: true }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("status", { name: "Loading pull requests" }, PAGE_WAIT)).toBeVisible();
    },
};

const MANY = Array.from({ length: 14 }, (_, index) =>
    pull(300 + index, `Tidy the settings page, part ${String(index + 1)}`, "tilda-w", "example/admin", (index + 1) * DAY),
);

export const Many: Story = {
    parameters: { msw: { handlers: handlers({ facts: [], lists: { ...QUEUE_LISTS, needsMyReview: MANY } }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Tidy the settings page, part 14", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const GermanTitles: Story = {
    parameters: {
        msw: { handlers: handlers({ lists: { ...QUEUE_LISTS, needsMyReview: [pull(482, LONG_GERMAN_TITLE, "jonas-b", "example/shop", 8 * DAY)] } }) },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 3, name: LONG_GERMAN_TITLE }, PAGE_WAIT)).toBeVisible();
    },
};

export const Phone: Story = {
    ...PHONE,
    play: async ({ canvas }) => {
        await first(canvas);
        await expectInPage(await pressable(canvas, "Start with this one"));
        await expectInPage(canvas.getByRole("button", { name: "Skip until tomorrow" }));
    },
};

/** Skipping puts the card back until tomorrow, the next one takes its place, and "Show them" brings it back. */
export const SkipAndUndo: Story = {
    play: async ({ canvas }) => {
        await first(canvas);
        await lunoraAnswered(api.source_control.queue_functions.getSkips);
        await userEvent.click(await pressable(canvas, "Skip until tomorrow"));
        await expect(await canvas.findByRole("heading", { level: 3, name: "Faster search in the order archive" })).toBeVisible();
        const note = await canvas.findByText(/skipped until tomorrow/);

        await userEvent.click(within(note.closest("p") as HTMLElement).getByRole("button", { name: "Show them" }));
        await userEvent.click(await canvas.findByRole("button", { name: /^Bring back: Send the receipt/ }));
        // The card that is on top stays on top; the one brought back stands among the others.
        await expect(await canvas.findByRole("button", { name: /Send the receipt again when the first mail bounces/ })).toBeVisible();
    },
};

export const SkipFailed: Story = {
    parameters: { msw: { handlers: handlers({ refuseSave: true }) } },
    play: async ({ canvas }) => {
        await first(canvas);
        await userEvent.click(await pressable(canvas, "Skip until tomorrow"));
        // The save goes out behind the page's own reads.
        await expect(await canvas.findByText(/Could not save the skip of/, undefined, PAGE_WAIT)).toBeVisible();
        await expect(await first(canvas)).toBeVisible();
    },
};

const READING = "/develop?repository=example%2Fshop&number=482";

/** A pull request open from the queue: the bar stands at the bottom, N goes on, and focus is on the title. */
export const ReadingWithTheBar: Story = {
    args: { url: READING },
    play: async ({ canvas }) => {
        const bar = await canvas.findByRole("navigation", { name: "Queue" }, PAGE_WAIT);

        await expect(within(bar).getByRole("button", { name: /^Skip until tomorrow/ })).toBeVisible();
        await expect(within(bar).getByRole("button", { name: /^Back to the list/ })).toBeVisible();
    },
};

export const KeyNGoesOn: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await pressable(canvas, "Start with this one"));
        const title = await canvas.findByRole("heading", { level: 2, name: /Cache thread titles/ }, PAGE_WAIT);

        await waitFor(() => expect(title).toHaveFocus(), PAGE_WAIT);
        await lunoraIdle();
        await userEvent.keyboard("n");
        await expect(await canvas.findByText("2 of 4", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const BackToTheList: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await pressable(canvas, "Start with this one"));
        await userEvent.click(await canvas.findByRole("button", { name: /^Back to the list/ }, PAGE_WAIT));
        const title = await canvas.findByRole("heading", { level: 2, name: "Pull requests" }, PAGE_WAIT);

        await waitFor(() => expect(title).toHaveFocus(), PAGE_WAIT);
    },
};

export const LastOne: Story = {
    parameters: { msw: { handlers: handlers({ lists: { drafts: [], mine: [], needsMyReview: [QUEUE_LISTS.needsMyReview[1]!], readyToMerge: [] } }) } },
    play: async ({ canvas }) => {
        await userEvent.click(await pressable(canvas, "Start with this one"));
        await userEvent.click(await canvas.findByRole("button", { name: "Finish" }, PAGE_WAIT));
        const title = await canvas.findByRole("heading", { name: "That was the last one." });

        await waitFor(() => expect(title).toHaveFocus(), PAGE_WAIT);
    },
};

export const ReadingOnAPhone: Story = {
    ...PHONE,
    args: { url: READING },
    play: async ({ canvas }) => {
        const bar = await canvas.findByRole("navigation", { name: "Queue" }, PAGE_WAIT);

        await expectInPage(within(bar).getByRole("button", { name: /^Back to the list/ }));
    },
};
