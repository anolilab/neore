import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, within } from "storybook/test";

import { SettingsModal } from "@/components/settings/settings-modal";
import { Route as ChatIndexRoute } from "@/routes/(chat)/chat/index";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import { ago, DAY } from "@/storybook/clock";
import { agentSettingsFixtures, computerTriggerFixtures, triggerFixtures } from "@/storybook/fixtures/agent-settings";
import { apiKeyHandlers } from "@/storybook/fixtures/api-keys";
import { chatFixtures } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { lunora, lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

// A tab's content waits for the modal's chunk, then its own, then its data; with four browser projects running at once
// that can outlast a few seconds.
const PAGE_WAIT = { timeout: 15_000 } as const;

/** Settings open in the modal over the new chat; the tabs here are the ones that configure what the agent may do. */
const meta = {
    args: { levels: [], overlay: SettingsModal, url: "/chat" },
    component: StoryPage,
    parameters: {
        // Axe checks the settings dialog; the page behind it shows through a dimmed backdrop, which skews its contrast, and has stories of its own.
        a11y: { context: { include: ['[role="dialog"]'] } },
        layout: "fullscreen",
        msw: {
            handlers: {
                apiKeys: apiKeyHandlers(),
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(...shellFixtures(), ...chatFixtures(), ...agentSettingsFixtures()),
            },
        },
    },
    title: "Pages/Settings/Agent",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

const CHAT_LEVELS = [
    { id: "/(chat)", route: ChatLayoutRoute },
    { path: "chat/", route: ChatIndexRoute },
] as const;

/** The chat with settings open at `tab`. */
const openAt = (tab: string) => {
    return { levels: CHAT_LEVELS, overlay: SettingsModal, url: `/chat?settings=true&settingsTab=${tab}` };
};

/** The dialog is portalled out of the story's canvas. */
const settingsDialog = async () => await screen.findByRole("dialog", undefined, PAGE_WAIT);

const BOTS = [
    {
        _creationTime: ago(9 * DAY),
        _id: "bot-docs",
        computerEnabled: false,
        createdAt: ago(9 * DAY),
        description: "Answers from the docs",
        instructions: "Be brief and cite the page.",
        model: "anthropic/claude-sonnet-4.5",
        name: "Docs helper",
        toolSelection: { allow: ["webSearch"], exclude: [] },
        updatedAt: ago(DAY),
        userId: "user-1",
    },
    {
        _creationTime: ago(4 * DAY),
        _id: "bot-ops",
        computerEnabled: true,
        createdAt: ago(4 * DAY),
        description: "Watches the deploys",
        instructions: "Report failures first.",
        model: "anthropic/claude-sonnet-4.5",
        name: "Ops watcher",
        permissionMode: "supervised",
        updatedAt: ago(DAY),
        userId: "user-1",
    },
];

/** Switches and a choice of how the agent's browser clicks: the agent's modules. */
export const Agent: Story = {
    args: openAt("chat-agent"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findAllByRole("switch", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};

/** Bots in a list, with the form that makes a new one. */
export const Bots: Story = {
    args: openAt("chat-bots"),
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...agentSettingsFixtures(),
                    lunora(api.bots.functions.listBots, BOTS as never),
                    lunora(api.connectors.user_connectors.listConnectorCatalog, []),
                    lunora(api.devices.functions.listDevices, []),
                ),
            },
        },
    },
    play: async () => {
        await settingsDialog();
        await expect(await screen.findByText("Docs helper", undefined, PAGE_WAIT)).toBeVisible();
    },
};

const withComputerTrigger = {
    msw: { handlers: { lunora: lunoraHandlers(...shellFixtures(), ...chatFixtures(), ...computerTriggerFixtures()) } },
};

/** What became of the deliveries an agent on the person's computer works on. */
export const TriggerOnComputerHistory: Story = {
    args: openAt("chat-triggers"),
    parameters: withComputerTrigger,
    play: async () => {
        const modal = within(await settingsDialog());

        await userEvent.click(await modal.findByRole("button", { name: "Execution history" }, PAGE_WAIT));
        await expect(await modal.findByText(/^Waits for your answer in the Neore window on Ada's MacBook Pro/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(modal.getByText(/^Waits until .* for the other runs on Ada's MacBook Pro$/u)).toBeInTheDocument();
        // Nobody checked it, and nothing of one that was stopped is broken.
        await expect(modal.getByText("Finished")).toBeInTheDocument();
        await expect(modal.getByText("Stopped")).toBeInTheDocument();
        await expect(modal.queryByText("Completed")).toBeNull();
        await expect(modal.getByText("Pending")).toBeInTheDocument();
        await expect(modal.getAllByText("Running")).toHaveLength(1);
    },
};

/** The form: a webhook alone can start one, and each place says what is missing. */
export const TriggerOnComputerForm: Story = {
    args: openAt("chat-triggers"),
    parameters: withComputerTrigger,
    play: async () => {
        const modal = within(await settingsDialog());

        await userEvent.click(await modal.findByRole("button", { name: "New trigger" }, PAGE_WAIT));
        await userEvent.type(modal.getByRole("textbox", { name: "Name" }), "Shop issues");
        await expect(modal.queryByRole("combobox", { name: "Starts" })).toBeNull();
        await userEvent.click(modal.getByRole("button", { name: /^Webhook/u }));
        await userEvent.click(await modal.findByRole("combobox", { name: "Starts" }, PAGE_WAIT));
        await userEvent.click(await screen.findByRole("option", { name: "An agent on my computer" }, PAGE_WAIT));

        const free = await modal.findByRole("radio", { name: "Claude Code · storefront · Ada's MacBook Pro" }, PAGE_WAIT);
        const save = modal.getByRole("button", { name: "Create trigger" });

        await expect(modal.getByRole("radio", { name: "Claude Code · api · Studio desktop" })).toHaveAttribute("aria-disabled", "true");
        await expect(modal.getByText(/^“Also by webhooks, with text others wrote” is off/u)).toBeInTheDocument();
        await expect(save).toBeDisabled();
        await userEvent.click(free);
        await expect(save).toBeDisabled();
        await userEvent.type(modal.getByRole("textbox", { name: "What the agent should do" }), "Look into the reported issue.");
        await expect(save).toBeEnabled();
        await expect(modal.queryByRole("textbox", { name: "System prompt (optional)" })).toBeNull();
    },
};

/** A schedule, a webhook with a failed run and a disabled trigger. */
export const Triggers: Story = {
    args: openAt("chat-triggers"),
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...shellFixtures(), ...chatFixtures(), ...triggerFixtures()) } },
    },
    play: async () => {
        await settingsDialog();
        await expect(await screen.findByText("Daily inbox summary", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** Configured servers, then the registry (shown from the popular list here, as when the registry is unreachable). */
export const McpServers: Story = {
    args: openAt("chat-mcp"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findByText("Linear", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** Auto / Ask / Off per tool, a time-boxed allow and the MCP servers' tools. */
export const ToolPermissions: Story = {
    // Flaky color-contrast check on the toggle buttons; skipped until the state is settled before axe runs. Tracked in #1189.
    parameters: { a11y: { test: "todo" } },
    args: openAt("chat-tools"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findByText("webSearch", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** One model and one delegation mode per kind of work. */
export const SubAgentRoles: Story = {
    args: openAt("chat-sub-agent-roles"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findAllByRole("textbox", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};

/** Provider keys: some stored, most not. */
export const ProviderApiKeys: Story = {
    args: openAt("chat-api-keys"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findAllByText("Configured", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};
