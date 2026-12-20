import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";
import { exitAnimationEnded, pressable, transitionsEnded } from "@/storybook/play";

import McpImportDialog from "./mcp-import-dialog";

/** What the computer sends back after the person ticked rows in its own window: a name, a protocol and an address. */
const TICKED = [
    { name: "Docs", protocol: "http", url: "https://docs.example.com/mcp" },
    { name: "Local tools", protocol: "http", url: "http://localhost:3000/mcp" },
    { name: "Known", protocol: "sse", url: "https://known.example.com/mcp" },
];

const mcpImport = fn();

/** The longest a loaded runner may hold the dialog's fade-in back, as it moves on only when the browser draws frames. */
const FADE_IN_WAIT = 5000;

/**
 * Waits until an opened dialog is shown. It fades in from `opacity: 0`, and `toBeVisible` reads that opacity, so it is what is waited on:
 * the animation list alone can be empty for a moment before the browser has flushed the style that starts the transition.
 */
const shown = async (popup: Element): Promise<void> => {
    await waitFor(async () => await expect(getComputedStyle(popup).opacity).not.toBe("0"), { timeout: FADE_IN_WAIT });
    await transitionsEnded(popup);
};

/** The desktop shell's preload API, as far as the dialog reads it. Removed again after each story. */
const installShell = () => {
    const shell = {
        capabilities: ["mcp-import"],
        hostLocal: { mcpImport },
        notify: async () => undefined,
        onCompose: () => () => undefined,
        takePendingCompose: () => false,
    };

    // eslint-disable-next-line unicorn/no-global-object-property-assignment -- the shell's preload API is a global of the page
    (globalThis as { neoreNative?: unknown }).neoreNative = shell;

    return () => {
        Reflect.deleteProperty(globalThis, "neoreNative");
    };
};

const meta = {
    beforeEach: () => {
        mcpImport.mockReset();
        mcpImport.mockResolvedValue(TICKED);

        return installShell();
    },
    component: McpImportDialog,
    args: { servers: [{ name: "Known", url: "https://known.example.com/mcp" }] },
    parameters: {
        featureFlags: ["mcp-import"],
        layout: "padded",
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(api.auth.mcp_import.importMcpServers, (args: { servers: { name: string }[] }) => {
                        return {
                            results: args.servers.map(() => {
                                return { status: "written" as const };
                            }),
                        };
                    }),
                ),
            },
        },
    },
    title: "Settings/MCP import dialog",
} satisfies Meta<typeof McpImportDialog>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Pick an agent, answer on the computer, see each row's verdict, add the public one: switched off, with the footer. */
export const Default: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Import from other agents" }));

        const dialog = await screen.findByRole("dialog");

        await shown(dialog);
        const claude = await screen.findByRole("checkbox", { name: "Claude Code" });

        await expect(claude).toHaveAttribute("aria-checked", "false");

        // The trap keeps Tab inside the dialog on every press, past the last control and round again. Base UI hands focus back from its
        // guard elements (just outside the popup) a frame later, so each press waits for it to settle.
        for (let press = 0; press < 14; press += 1) {
            await userEvent.tab();
            await waitFor(async () => await expect(dialog.contains(document.activeElement)).toBe(true));
        }

        await userEvent.click(claude);
        await userEvent.click(await pressable(screen, "Look on this computer"));

        await expect(mcpImport).toHaveBeenCalledWith({ scope: "user", tools: ["claude"] });

        await expect(await screen.findByText("Will be added switched off")).toBeVisible();
        await expect(screen.getByText(/Needs this computer/u)).toBeVisible();
        await expect(screen.getByText("Added switched off. Sign-in and secrets are not copied.")).toBeVisible();

        await userEvent.click(await pressable(screen, "Add 1 server switched off"));
        await lunoraAnswered(api.auth.mcp_import.importMcpServers);

        await waitFor(async () => await expect(screen.getByRole("status")).toHaveTextContent("1 server was added, switched off."));
        await userEvent.click(await pressable(screen, "Done"));
        await exitAnimationEnded(dialog);
    },
};

/** The switch in the Computer window is off: the page says so in its own words and offers that window. */
export const SwitchedOff: Story = {
    play: async ({ canvas }) => {
        mcpImport.mockRejectedValue(new Error("importing MCP servers is switched off on this computer"));

        await userEvent.click(await canvas.findByRole("button", { name: "Import from other agents" }));
        await shown(await screen.findByRole("dialog"));
        await userEvent.click(await screen.findByRole("checkbox", { name: "Cursor" }));
        await userEvent.click(await pressable(screen, "Look on this computer"));

        await expect(await screen.findByText(/Importing is switched off on this computer/u)).toBeVisible();
        await expect(screen.getByRole("button", { name: "Open the Computer window" })).toBeVisible();
    },
};

/** Nothing was ticked on the computer: the page says so and sends nothing. */
export const NothingSent: Story = {
    play: async ({ canvas }) => {
        mcpImport.mockResolvedValue([]);

        await userEvent.click(await canvas.findByRole("button", { name: "Import from other agents" }));
        await shown(await screen.findByRole("dialog"));
        await userEvent.click(await screen.findByRole("checkbox", { name: "Gemini CLI" }));
        await userEvent.click(await pressable(screen, "Look on this computer"));

        await expect(await screen.findByText("No servers were sent from this computer.")).toBeVisible();
    },
};
