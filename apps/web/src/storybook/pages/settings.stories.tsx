import type { Meta, StoryObj } from "@storybook/react-vite";
import { delay, http, HttpResponse } from "msw";
import { expect, screen, waitFor, within } from "storybook/test";

import { SettingsModal } from "@/components/settings/settings-modal";
import { Route as ChatIndexRoute } from "@/routes/(chat)/chat/index";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import { apiKeyHandlers } from "@/storybook/fixtures/api-keys";
import { chatFixtures } from "@/storybook/fixtures/chat";
import { eventWebhookHostsFixtures } from "@/storybook/fixtures/event-webhook-hosts";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

// A tab's content waits for the modal's chunk, then its own, then its data; with four browser projects running at once
// that can outlast a few seconds.
const PAGE_WAIT = { timeout: 15_000 } as const;

/**
 * Settings open in the modal over the page the user is on, here the new chat. A story opens it at one tab through the
 * URL keys a settings link sets (`settings-link.ts`).
 */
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
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...eventWebhookHostsFixtures()),
            },
        },
    },
    title: "Pages/Settings",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The linked-account (a password login) and session lists the security and account pages read. */
const authListHandlers = () => [
    http.get("*/api/auth/list-accounts", () =>
        HttpResponse.json([
            {
                accountId: "user-pro",
                createdAt: "2026-10-01T00:00:00.000Z",
                id: "account-credential",
                providerId: "credential",
                scopes: [],
                updatedAt: "2026-10-01T00:00:00.000Z",
                userId: "user-pro",
            },
        ]),
    ),
    http.get("*/api/auth/list-sessions", () => HttpResponse.json([])),
];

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

export const ModelFilters: Story = {
    args: openAt("chat-model-filters"),
    play: async () => {
        // The page's words follow the locale toolbar, so the check is on its controls, not on English text.
        await settingsDialog();
        await expect(await screen.findAllByRole("switch", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};

export const ApiKeys: Story = {
    args: openAt("auth-api-keys"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findByText("Laptop CLI", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** Form-bodied cards (change email, change password) with their action footer. */
export const Security: Story = {
    args: openAt("auth-security"),
    parameters: {
        msw: { handlers: { authLists: authListHandlers() } },
    },
    play: async () => {
        const dialog = await settingsDialog();

        await waitFor(() => expect(dialog.querySelector('input[type="password"]')).not.toBeNull(), PAGE_WAIT);
    },
};

/** The security tab while the linked accounts load: the password card holds its rows' place, and none of them is a heading with no name. */
export const SecurityLoading: Story = {
    args: openAt("auth-security"),
    parameters: {
        msw: {
            handlers: {
                authLists: [
                    http.get("*/api/auth/list-accounts", async () => {
                        await delay("infinite");
                    }),
                    http.get("*/api/auth/list-sessions", () => HttpResponse.json([])),
                ],
            },
        },
    },
    play: async () => {
        const dialog = await settingsDialog();

        await expect(await within(dialog).findByRole("heading", { name: "Change Password" }, PAGE_WAIT)).toBeVisible();
        expect(dialog.querySelector('input[type="password"]')).toBeNull();
    },
};

/** Signed out, a link to the security tab shows the lock and none of its controls: there is no account behind it. */
export const SecuritySignedOut: Story = {
    args: openAt("auth-security"),
    parameters: { msw: { handlers: { authLists: authListHandlers() } }, persona: "signed-out" },
    play: async () => {
        const dialog = await settingsDialog();

        await expect(await within(dialog).findByText(/requires an account/u, undefined, PAGE_WAIT)).toBeVisible();
        expect(dialog.querySelector('input[type="password"]')).toBeNull();
    },
};

/** A guest has an account to manage (its sessions, deleting its data), so the security tab opens for it. */
export const SecurityGuest: Story = {
    args: openAt("auth-security"),
    parameters: { msw: { handlers: { authLists: authListHandlers() } }, persona: "guest" },
    play: async () => {
        const dialog = await settingsDialog();

        // The tab itself, not the gate that would stand in its place.
        await expect(await within(dialog).findByRole("heading", { name: "Sessions" }, PAGE_WAIT)).toBeVisible();
        await expect(within(dialog).queryByText(/requires an account/u)).toBeNull();
        // A guest's address is made up, so no password is offered.
        await expect(within(dialog).queryByRole("heading", { name: "Change Password" })).toBeNull();
    },
};

/** A guest opening a tab the navigation hides from them (Teams needs an organization) by link: the upgrade gate, not the tab. */
export const HiddenTeamsGuest: Story = {
    args: openAt("auth-teams"),
    parameters: { msw: { handlers: { authLists: authListHandlers() } }, persona: "guest" },
    play: async () => {
        const dialog = await settingsDialog();

        await expect(await within(dialog).findByText(/requires an account/u, undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** The account tab: profile form cards, and the destructive delete-account card at the bottom. */
export const Account: Story = {
    args: openAt("auth-account"),
    // The tab is a chunk of its own. Loaded before the play, so that building it does not count against the wait for its fields.
    loaders: [async () => await import("@/features/auth/components/settings/account-settings-cards")],
    parameters: {
        msw: { handlers: { authLists: authListHandlers() } },
    },
    play: async () => {
        await settingsDialog();
        await expect(await screen.findAllByRole("textbox", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};

/** Toggles, selects and sliders in rows: the first tab. */
export const Customization: Story = {
    args: openAt("app-customization"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findAllByRole("switch", undefined, PAGE_WAIT)).not.toHaveLength(0);

        // Appearance leads, with the System / Light / Dark tiles; Privacy follows it.
        const modes = await screen.findByRole("radiogroup", { name: "Color mode" }, PAGE_WAIT);

        await expect(screen.getAllByRole("radio", { name: /^(System|Light|Dark)$/ })).toHaveLength(3);
        const privacy = screen.getByRole("switch", { name: "Hide Personal Information" });

        await expect(modes.compareDocumentPosition(privacy)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    },
};

/** The tabs that were pages of their own before settings moved into the modal. */
export const Usage: Story = {
    args: openAt("chat-usage"),
    play: async () => {
        await settingsDialog();
    },
};

export const Connectors: Story = {
    args: openAt("connectors"),
    play: async () => {
        await settingsDialog();
    },
};

export const Devices: Story = {
    args: openAt("chat-devices"),
    play: async () => {
        await settingsDialog();
    },
};

export const Triggers: Story = {
    args: openAt("chat-triggers"),
    play: async () => {
        await settingsDialog();
    },
};
