import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import {
    ALL_FINE,
    MEMORY_FULL,
    NOTHING_RUNS,
    OTHERS_BUSY,
    pastEmpty,
    pastSwitchedOff,
    pastWithoutSlowTimes,
    usageChatFixtures,
    withDeviceUsage,
    withoutSession,
} from "@/storybook/fixtures/device-usage";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraError, lunoraHandlers } from "@/storybook/lunora";

import DiagnosticsSettings from "./diagnostics-settings";

/** The data arrives after the first render; a loaded machine outlasts the default second. */
const WAIT = { timeout: 15_000 } as const;

const handlers = (...chats: Parameters<typeof usageChatFixtures>) => {
    return { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...usageChatFixtures(...chats)) };
};

const meta = {
    beforeEach: withDeviceUsage(async () => MEMORY_FULL),
    component: DiagnosticsSettings,
    parameters: { msw: { handlers: handlers() } },
    title: "Settings/Diagnostics",
} satisfies Meta<typeof DiagnosticsSettings>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Memory runs out: who has the most of it, what an ended chat left, and a locked chat without its title. */
export const MemoryFull: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/“Fix flaky checkout test” uses the most: 5 GB of 32 GB/, undefined, WAIT)).toBeVisible();

        const chats = within(canvas.getByRole("table", { name: "Chats" }));

        await expect(chats.getByRole("link", { name: "Move billing to queues" })).toBeVisible();
        await expect(chats.getByText("Locked chat")).toBeVisible();
        await expect(
            within(canvas.getByRole("table", { name: "Left over from ended chats" })).getByRole("link", { name: "Landing page tweaks" }),
        ).toBeVisible();

        await userEvent.click(chats.getByRole("button", { name: "Programs of Fix flaky checkout test" }));
        await expect(chats.getByText("node, 8 times")).toBeVisible();
        await expect(chats.getByText("Browser for tests (chrome-headless-shell)")).toBeVisible();
    },
};

export const AllFine: Story = {
    beforeEach: withDeviceUsage(async () => ALL_FINE, pastWithoutSlowTimes),
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("This computer has room to spare", undefined, WAIT)).toBeVisible();
        await expect(canvas.queryByText("Left over from ended chats")).toBeNull();
        await expect(canvas.queryByText("Recent problems")).toBeNull();
    },
};

export const NothingRunning: Story = {
    beforeEach: withDeviceUsage(async () => NOTHING_RUNS, pastEmpty),
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No coding agent runs on this computer now.", undefined, WAIT)).toBeVisible();
    },
};

/** The processor is busy, and it is not the chats. */
export const OthersAreBusy: Story = {
    beforeEach: withDeviceUsage(async () => OTHERS_BUSY),
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No chat uses enough to be the cause. Other apps use more than Neore.", undefined, WAIT)).toBeVisible();
    },
};

/** A Stop asks first, and the chat is gone from the list with the next look. */
export const StopAChat: Story = {
    beforeEach: () => {
        let now = MEMORY_FULL;

        return withDeviceUsage(
            async () => now,
            undefined,
            async ({ sessionId = "" }) => {
                now = withoutSession(now, sessionId);

                return "ended";
            },
        )();
    },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Stop Move billing to queues" }, WAIT));

        const question = await screen.findByRole("alertdialog", { name: "Stop “Move billing to queues”?" });

        await expect(question).toHaveTextContent("This stops the reply and ends 2 programs, which frees about 2.4 GB.");
        await userEvent.click(within(question).getByRole("button", { name: "Stop" }));
        await waitFor(() => expect(canvas.queryByRole("link", { name: "Move billing to queues" })).toBeNull());
        await expect(canvas.getByRole("link", { name: "Fix flaky checkout test" })).toBeVisible();
    },
};

/** Leftovers that do not end when they are asked to are forced only after another question. */
export const ForceLeftovers: Story = {
    beforeEach: withDeviceUsage(
        async () => MEMORY_FULL,
        undefined,
        async ({ force, sessionId }) => {
            if (sessionId !== undefined) {
                throw new Error("all of them were meant");
            }

            return force ? "ended" : "running";
        },
    ),
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Stop all leftovers" }, WAIT));
        await userEvent.click(within(await screen.findByRole("alertdialog", { name: "Stop all leftovers?" })).getByRole("button", { name: "Stop" }));

        const again = await screen.findByRole("alertdialog", { name: "Still running. Force stop?" });

        await userEvent.click(within(again).getByRole("button", { name: "Force stop" }));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    },
};

/** The way from a recent problem to what happened then. */
export const History: Story = {
    play: async ({ canvas }) => {
        const [newest] = await canvas.findAllByRole("button", { name: /^See what happened: Memory was almost full for 26 min/ }, WAIT);

        await userEvent.click(newest as HTMLElement);
        await expect(await canvas.findByText("3 slow times", undefined, WAIT)).toBeVisible();

        const happened = within(canvas.getByRole("region", { name: "Memory was almost full for 26 min" }));

        // The button that led here is gone, so the focus came along.
        await expect(canvas.getByRole("region", { name: "Memory was almost full for 26 min" })).toHaveFocus();
        await expect(await happened.findByText(/“Fix flaky checkout test” used the most/, undefined, WAIT)).toBeVisible();
        await userEvent.click(canvas.getByRole("button", { name: /^The processor was busy for 15 min/ }));
        await expect(await canvas.findByRole("region", { name: "The processor was busy for 15 min" })).toBeVisible();
    },
};

const openHistory = async (): Promise<void> => {
    await userEvent.click(await screen.findByRole("tab", { name: "History" }, WAIT));
};

export const NoHistoryYet: Story = {
    beforeEach: withDeviceUsage(async () => ALL_FINE, pastEmpty),
    play: async ({ canvas }) => {
        await openHistory();
        await expect(await canvas.findByText("Nothing measured in this time", undefined, WAIT)).toBeVisible();
    },
};

export const HistoryOff: Story = {
    beforeEach: withDeviceUsage(async () => ALL_FINE, pastSwitchedOff),
    play: async ({ canvas }) => {
        await openHistory();
        await expect(await canvas.findByText("Nothing is kept on this computer", undefined, WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Open device settings" })).toBeVisible();
    },
};

/** The computer cannot be read, and then it can: the error goes. */
export const ReadingFailed: Story = {
    beforeEach: () => {
        let asked = 0;

        return withDeviceUsage(async () => {
            asked += 1;

            // The page asks by itself every two seconds, so it stays broken for some of them.
            if (asked < 4) {
                throw new Error("no list");
            }

            return ALL_FINE;
        }, pastWithoutSlowTimes)();
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("alert", undefined, WAIT)).toHaveTextContent("Neore could not read what the programs on this computer use.");
        await expect(await canvas.findByText("This computer has room to spare", undefined, WAIT)).toBeVisible();
        await waitFor(() => expect(canvas.queryByRole("alert")).toBeNull());
    },
};

/** The figures are there, and the backend cannot say whose they are. */
export const NamesFailed: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), lunoraError(api.devices.usage_chats.listUsageChats, "BAD_REQUEST")),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("alert", undefined, WAIT)).toHaveTextContent("The names of the chats could not be loaded.");
        await expect(canvas.getByRole("table", { name: "Chats" })).toBeVisible();
    },
};

const LONG = "Compare_every_checkout_flow_of_the_last_twelve_months_with_the_new_one_and_write_down_what_changed_in_each_of_them";

export const LongNames: Story = {
    // As wide as a phone also where the browser is not.
    decorators: [
        (Story) => (
            <div data-testid="narrow" style={{ width: 340 }}>
                <Story />
            </div>
        ),
    ],
    parameters: {
        msw: {
            handlers: handlers({
                "s-landing": { agentLabel: "Claude Code", title: LONG },
                "s-notes": { agentLabel: "Claude Code", title: LONG },
                "s-queues": { agentLabel: "Codex", title: LONG },
                "s-tests": { agentLabel: "Claude Code", title: LONG },
            }),
        },
    },
    play: async ({ canvas }) => {
        const names = await canvas.findAllByText(LONG, undefined, WAIT);

        await expect(names.length).toBeGreaterThan(2);

        const narrow = canvas.getByTestId("narrow");

        await expect(narrow.scrollWidth).toBeLessThanOrEqual(narrow.clientWidth);
    },
};

/** Which program started which, for somebody who knows them. */
export const TechnicalDetails: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Technical details" }, WAIT));

        const details = within(await canvas.findByRole("region", { name: "Programs and what started them" }));

        await expect(details.getByText("Neore Helper (Renderer)")).toBeVisible();
        await expect(details.getAllByText("node")).toHaveLength(9);
    },
};
