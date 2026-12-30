import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { SettingsModal } from "@/components/settings/settings-modal";
import { Route as ShortcutRoute } from "@/routes/_shortcut";
import { Route as TasksRoute } from "@/routes/_shortcut/tasks";
import { chatFixtures } from "@/storybook/fixtures/chat";
import { COMPUTERS, computerTasksFixtures, LAPTOP_REMOVED, SWITCHED_OFF } from "@/storybook/fixtures/computer-tasks";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

const PAGE_WAIT = { timeout: 15_000 } as const;

const LEVELS = [
    { id: "/_shortcut", route: ShortcutRoute },
    { path: "tasks", route: TasksRoute },
] as const;

const laptop = { list: COMPUTERS };

const withComputers = (...args: Parameters<typeof computerTasksFixtures>) => {
    return {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...computerTasksFixtures(...args)),
            },
        },
    };
};

/** Tasks a coding agent on the person's own computer works on: where a run stands, what it left, and the form that sets one up. */
const meta = {
    args: { levels: LEVELS, url: "/tasks" },
    component: StoryPage,
    parameters: { layout: "fullscreen", ...withComputers() },
    title: "Pages/Tasks on a computer",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Board: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/^Waits for your answer in the Neore window on Ada's MacBook Pro/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByText("At work on Ada's MacBook Pro")).toBeVisible();
        await expect(canvas.getByText(/^Has a question for you/u)).toBeVisible();

        // The column calls it done; nobody checked it.
        const unchecked = within(canvas.getByRole("article", { name: "Correct the shop's docs" }));

        await expect(unchecked.getByText("Finished")).toBeInTheDocument();
        await expect(within(canvas.getByRole("article", { name: "Tidy the old branches" })).getByText("Stopped")).toBeInTheDocument();
        await expect(within(canvas.getByRole("article", { name: "Check the broken links" })).queryByText("Running")).toBeNull();
    },
};

/** What a notice of a run links to. */
export const Details: Story = {
    args: { levels: LEVELS, url: "/tasks?task=task_done" },
    play: async () => {
        // Asked anew each time: the page draws itself once more as the session arrives.
        await waitFor(() => {
            const dialog = within(screen.getByRole("dialog", { name: "Correct the shop's docs" }));

            expect(dialog.getAllByText("Finished")[0]).toBeVisible();
            // The run that was stopped had changed files too.
            expect(dialog.getByText(/^Changed 2 files by your rules/u)).toBeInTheDocument();
            expect(dialog.getByText(/Room for 2 more runs/u)).toBeVisible();
            expect(dialog.getByText("Stopped")).toBeInTheDocument();
            expect(dialog.getByText(/^Changed 4 files by your rules/u)).toBeInTheDocument();
            expect(dialog.getByText(/3 times in a row/u)).toBeInTheDocument();
        }, PAGE_WAIT);
    },
};

const openForm = async (canvas: Pick<ReturnType<typeof within>, "findByRole">): Promise<ReturnType<typeof within>> => {
    await userEvent.click(await canvas.findByRole("button", { name: "New task" }, PAGE_WAIT));

    const form = within(await screen.findByRole("dialog", { name: "New task" }, PAGE_WAIT));

    await userEvent.click(form.getByRole("combobox", { name: "Assigned to" }));
    await userEvent.click(await screen.findByRole("option", { name: "An agent on my computer" }, PAGE_WAIT));

    return form;
};

export const Form: Story = {
    play: async ({ canvas }) => {
        const form = await openForm(canvas);

        await userEvent.click(await form.findByRole("radio", { name: "Claude Code · storefront · Ada's MacBook Pro" }, PAGE_WAIT));
        await expect(form.getByRole("radio", { name: "Claude Code · storefront · Ada's MacBook Pro" })).toBeChecked();
        await expect(form.getByRole("radio", { name: "Codex · storefront · Ada's MacBook Pro" })).toHaveAttribute("aria-disabled", "true");
        await waitFor(() => expect(form.queryByText("Repair rounds")).not.toBeVisible());
    },
};

export const FormWithoutComputer: Story = {
    parameters: withComputers([]),
    play: async ({ canvas }) => {
        const form = await openForm(canvas);

        await expect(await form.findByText(/^No coding agent is approved on a computer of yours yet/u, undefined, PAGE_WAIT)).toBeInTheDocument();
        await expect(form.getByRole("button", { name: /^Create task/u })).toBeDisabled();
        await expect(form.getByText(/^No agent on your computers can be started without you yet/u)).toBeVisible();
    },
};

/** On a phone the form is a sheet that holds every tap: it steps aside for the settings its link opens, and comes back with what was typed. */
export const FormAndSettings: Story = {
    args: { levels: LEVELS, overlay: SettingsModal, url: "/tasks" },
    parameters: withComputers([]),
    play: async ({ canvas }) => {
        const form = await openForm(canvas);

        await userEvent.type(form.getByRole("textbox", { name: "Title" }), "Nightly update");
        await userEvent.click(await form.findByRole("link", { name: "See your devices" }, PAGE_WAIT));

        const settings = await screen.findByRole("dialog", { name: "Settings" }, PAGE_WAIT);

        if (globalThis.matchMedia("(max-width: 767px)").matches) {
            await waitFor(() => expect(screen.queryByRole("dialog", { name: "New task" })).toBeNull(), PAGE_WAIT);
        }

        // It can be used: the click lands on it, and closes nothing else.
        await userEvent.click(await within(settings).findByRole("button", { name: "Close" }, PAGE_WAIT));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull(), PAGE_WAIT);

        const again = within(await screen.findByRole("dialog", { name: "New task" }, PAGE_WAIT));

        await waitFor(() => expect(again.getByRole("textbox", { name: "Title" })).toBeVisible(), PAGE_WAIT);
        await expect(again.getByRole("textbox", { name: "Title" })).toHaveValue("Nightly update");
        await expect(again.getByRole("link", { name: "See your devices" })).toBeInTheDocument();
    },
};

/** The computer of the chosen one is removed while the form is open, and one that is switched off there. */
export const FormSwitchedOff: Story = {
    beforeEach: () => {
        laptop.list = COMPUTERS;
    },
    parameters: withComputers(() => laptop.list),
    play: async ({ canvas }) => {
        const form = await openForm(canvas);

        await userEvent.click(await form.findByRole("radio", { name: "Claude Code · storefront · Ada's MacBook Pro" }, PAGE_WAIT));
        await expect(form.getByRole("button", { name: /^Create task/u })).toBeEnabled();
        laptop.list = LAPTOP_REMOVED;
        await expect(await form.findByText(/^The agent you chose is not there any more/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(form.getByRole("button", { name: /^Create task/u })).toBeDisabled();
        laptop.list = SWITCHED_OFF;
        await expect(await form.findByText(/^The agent you chose cannot be started without you any more/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(form.getByRole("button", { name: /^Create task/u })).toBeDisabled();
    },
};
