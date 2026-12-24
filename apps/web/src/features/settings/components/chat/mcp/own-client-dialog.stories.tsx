import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraError, lunoraHandlers } from "@/storybook/lunora";
import { pressable, transitionsEnded } from "@/storybook/play";

import { OwnClientDialog } from "./own-client-dialog";

const REDIRECT = "https://app.neore.example/dashboard/settings/connectors/callback";
const SECRET = "typed-secret-value";

/** The longest a loaded runner may hold the dialog's fade-in back, as it moves on only when the browser draws frames. */
const FADE_IN_WAIT = 5000;

/** Waits until the opened dialog is shown: it fades in from `opacity: 0`, which `toBeVisible` reads. */
const shown = async (popup: Element): Promise<void> => {
    await waitFor(async () => await expect(getComputedStyle(popup).opacity).not.toBe("0"), { timeout: FADE_IN_WAIT });
    await transitionsEnded(popup);
};

const onSaved = fn();
const onOpenChange = fn();

const meta = {
    args: { onOpenChange, onSaved, serverName: "Docs" },
    beforeEach: () => {
        onSaved.mockReset();
        onOpenChange.mockReset();
    },
    component: OwnClientDialog,
    parameters: {
        layout: "padded",
        msw: {
            handlers: {
                lunora: lunoraHandlers(...userFixtures(), lunora(api.connectors.mcp_oauth_clients.saveMcpOAuthClient, { hasSecret: true, updatedAt: 1 })),
            },
        },
    },
    title: "Settings/MCP own OAuth client dialog",
} satisfies Meta<typeof OwnClientDialog>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A sign-in needs a client: the sign-in site, the redirect address to register with a copy button, then the client id and an optional secret. */
export const NeedsClient: Story = {
    args: { authorizationServerHost: "auth.docs.example", redirectUri: REDIRECT },
    play: async () => {
        const dialog = await screen.findByRole("dialog");

        await shown(dialog);
        await expect(screen.getByText(/auth\.docs\.example does not register apps automatically/u)).toBeVisible();
        await expect(screen.getByLabelText("Redirect URI to register")).toHaveValue(REDIRECT);
        await expect(screen.getByLabelText("Client secret (optional)")).toHaveAttribute("type", "password");
        await expect(screen.getByRole("button", { name: "Save and continue" })).toBeDisabled();

        await userEvent.type(screen.getByLabelText("Client ID"), "my-client");
        await userEvent.type(screen.getByLabelText("Client secret (optional)"), SECRET);
        await userEvent.click(await pressable(screen, "Save and continue"));
        await lunoraAnswered(api.connectors.mcp_oauth_clients.saveMcpOAuthClient);

        await waitFor(async () => await expect(onSaved).toHaveBeenCalled());
        await expect(screen.getByLabelText("Client secret (optional)")).toHaveValue("");
    },
};

/** Editing a saved client: the id is filled, the secret field is empty (it is write-only) and says one is saved. */
export const EditSaved: Story = {
    args: { existing: { clientId: "saved-client", hasSecret: true, serverName: "Docs", serverUrl: "https://docs.example/mcp", updatedAt: 1 } },
    play: async () => {
        await shown(await screen.findByRole("dialog"));

        await expect(screen.getByLabelText("Client ID")).toHaveValue("saved-client");
        await expect(screen.getByLabelText("Client secret (optional)")).toHaveValue("");
        await expect(screen.getByLabelText("Client secret (optional)")).toHaveAttribute("placeholder", "A secret is saved. Type a new one to replace it.");
        await expect(screen.getByRole("checkbox", { name: "Remove the saved secret (a public client)" })).toBeVisible();

        await userEvent.type(screen.getByLabelText("Client ID"), "-2");
        await expect(screen.getByText(/the saved secret is removed/u)).toBeVisible();
    },
};

/** The save was refused: the dialog stays open, says so, and the secret field is empty again. */
export const SaveFails: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...userFixtures(), lunoraError(api.connectors.mcp_oauth_clients.saveMcpOAuthClient, "INTERNAL", "Save failed", 500)),
            },
        },
    },
    play: async () => {
        await shown(await screen.findByRole("dialog"));

        await userEvent.type(screen.getByLabelText("Client ID"), "my-client");
        await userEvent.type(screen.getByLabelText("Client secret (optional)"), SECRET);
        await userEvent.click(await pressable(screen, "Save"));

        await expect(await screen.findByRole("alert")).toHaveTextContent("Save failed");
        await expect(screen.getByLabelText("Client secret (optional)")).toHaveValue("");
        await expect(onSaved).not.toHaveBeenCalled();
    },
};
