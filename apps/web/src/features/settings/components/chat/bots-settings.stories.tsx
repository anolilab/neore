import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { ago, DAY } from "@/storybook/clock";
import { pageOf } from "@/storybook/fixtures/chat";
import { SKILLS, skillsFixtures } from "@/storybook/fixtures/library";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { ownedBy } from "@/storybook/fixtures/owner";
import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraAnswered, lunoraError, lunoraHandlers, lunoraIdle, lunoraPending } from "@/storybook/lunora";
import { exitAnimationEnded } from "@/storybook/play";

import BotsSettings from "./bots-settings";

/** The docs server's stable key: the bot's selectors name it by address, and the lists show its name. */
const DOCS = "mcp=https%3A%2F%2Fdocs.example%2Fmcp";

const BOT = {
    _creationTime: ago(2 * DAY),
    _id: "bot-1",
    computerEnabled: false,
    createdAt: ago(2 * DAY),
    description: "Answers from the docs",
    instructions: "Be brief.",
    model: "gpt-4o",
    name: "Docs helper",
    toolSelection: { allow: ["webSearch", `${DOCS}:*`], exclude: [`${DOCS}:delete`] },
    updatedAt: ago(DAY),
    userId: "user-1",
};

const botFixtures = () => [
    ...userFixtures({ preferences: { mcpServers: [{ enabled: true, name: "docs", protocol: "http", url: "https://docs.example/mcp" }] } }),
    lunora(api.chat.pause_scope.getPauseState, {}),
    lunora(api.bots.functions.listBots, [BOT]),
    lunora(api.bots.computers.listBotComputers, []),
    lunora(api.connectors.user_connectors.listConnectorCatalog, []),
    lunora(api.devices.functions.listDevices, []),
    lunora(api.chat.tool_permissions.getToolPermissionSettings, {
        autoApproveLowRisk: false,
        builtIn: [
            { available: true, category: "search", defaultMode: "auto", key: "builtin:webSearch", name: "webSearch" },
            { available: true, category: "utility", defaultMode: "auto", key: "builtin:dateTime", name: "dateTime" },
        ],
        grants: {},
        lowRiskTrustedServers: [],
        overrides: {},
    }),
];

const meta = {
    component: BotsSettings,
    decorators: [
        (Story) => (
            <div className="w-[48rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: {
        layout: "padded",
        msw: { handlers: { gateway: gatewayModelsHandler(), lunora: lunoraHandlers(...botFixtures()) } },
    },
    title: "Settings/Bots",
} satisfies Meta<typeof BotsSettings>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A fade that a loaded machine renders late: the 1 s default would fail the story on the wait instead of the check. */
const STATE_WAIT = { timeout: 15_000 } as const;

/**
 * Clicks the bot's Tools button once it takes clicks: while a dialog opens or closes (a sheet on a phone) the page under it
 * has `pointer-events: none`, and a click then would fail instead of opening the dialog. The dialog is returned once it has
 * finished fading in: until then its opacity rises from 0, and on a loaded machine a frame can come so late that a
 * `toBeVisible` check at the end of a story still reads 0.
 */
const openTools = async (canvas: ReturnType<typeof within>): Promise<HTMLElement> => {
    const button = await canvas.findByRole("button", { name: "Tools for Docs helper" });

    await waitFor(async () => await expect(getComputedStyle(button).pointerEvents).not.toBe("none"));
    await userEvent.click(button);

    const dialog = await screen.findByRole("dialog");

    await waitFor(async () => {
        await expect(dialog).not.toHaveAttribute("data-starting-style");
        await expect(dialog.getAnimations().filter((animation) => animation.playState === "running")).toHaveLength(0);
    }, STATE_WAIT);

    return dialog;
};

/** Waits for every list a typed server name resolves against: until all are read, a name is not added. */
const catalogRead = async (): Promise<void> => {
    await lunoraAnswered(api.auth.functions.getAIUserPreferences);
    await lunoraAnswered(api.connectors.user_connectors.listConnectorCatalog);
    await lunoraAnswered(api.devices.functions.listDevices);
};

/** A bot with a custom tool pick; the new-bot form starts on all tools and opens the lists under Custom. */
export const CustomTools: Story = {
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        await lunoraAnswered(api.chat.tool_permissions.getToolPermissionSettings);
        await expect(await canvas.findByText("Custom tools")).toBeVisible();

        await userEvent.click(canvas.getByRole("radio", { name: "Custom" }));
        await userEvent.click(canvas.getByRole("switch", { name: "Only listed tools" }));
        await userEvent.type(canvas.getByRole("combobox", { name: "Allowed tools" }), "webSearch");
        await userEvent.click(canvas.getAllByRole("button", { name: "Add" })[0]!);

        await expect(canvas.getByRole("button", { name: "Remove webSearch" })).toBeVisible();
    },
};

/** A save the server refuses: the dialog keeps the unsaved pick and the bot keeps its custom tools. */
export const SaveFails: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...botFixtures(), lunoraError(api.bots.functions.updateBot, "INTERNAL_ERROR", "Save failed", 500)),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openTools(canvas);

        // The dialog opens with an animation (a sheet on a phone).
        await waitFor(async () => await expect(within(dialog).getByRole("button", { name: "Remove docs:*" })).toBeVisible());
        await userEvent.click(within(dialog).getByRole("radio", { name: "All tools" }));
        await userEvent.click(within(dialog).getByRole("button", { name: "Save tools" }));

        await waitFor(
            async () => await expect(await screen.findByText("Could not confirm that the bot's tools were saved. Check them and try again.")).toBeVisible(),
        );
        await expect(screen.getByRole("dialog")).toBeVisible();
        await expect(canvas.getByText("Custom tools")).toBeVisible();
    },
};

/** A save the server refuses outright (a bad pick): nothing was stored, and the server's reason is shown with it. */
export const SaveRefused: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...botFixtures(), lunoraError(api.bots.functions.updateBot, "BAD_REQUEST", "No built-in tool is named oldTool", 400)),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("button", { name: "Remove docs:*" })).toBeVisible());
        await userEvent.click(within(dialog).getByRole("radio", { name: "All tools" }));
        await userEvent.click(within(dialog).getByRole("button", { name: "Save tools" }));

        await waitFor(async () => await expect(await screen.findByText("Could not save the bot's tools. Its tools are unchanged.")).toBeVisible());
        await expect(screen.getByText("No built-in tool is named oldTool")).toBeVisible();
        await expect(screen.getByRole("dialog")).toBeVisible();
    },
};

/** A save the input validator rejects: nothing was stored, so it reads as refused with the validator's reason, not as unknown. */
export const SaveRejectedByValidator: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunoraError(api.bots.functions.updateBot, "VALIDATION_ERROR", "patch.toolSelection.exclude must be an array", 400),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("button", { name: "Remove docs:*" })).toBeVisible());
        await userEvent.click(within(dialog).getByRole("radio", { name: "All tools" }));
        await userEvent.click(within(dialog).getByRole("button", { name: "Save tools" }));

        // The reason is this story's own; toasts from the stories before it can still be on screen.
        await waitFor(async () => await expect(await screen.findByText("patch.toolSelection.exclude must be an array")).toBeVisible());
        await expect(screen.getAllByText("Could not save the bot's tools. Its tools are unchanged.").some((title) => title.checkVisibility())).toBe(true);
        await expect(screen.getByRole("dialog")).toBeVisible();
    },
};

/** The patches the save below sent. */
const savedPatches: unknown[] = [];

/** A name typed into a list but never added with the button still goes into the save; a server typed by name is saved by its key. */
export const SavesTypedName: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(api.bots.functions.updateBot, (args) => {
                        savedPatches.push(args.patch);

                        return { toolSelection: args.patch.toolSelection ?? null };
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        savedPatches.length = 0;
        await lunoraAnswered(api.bots.functions.listBots);
        await lunoraAnswered(api.chat.tool_permissions.getToolPermissionSettings);
        await catalogRead();
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("combobox", { name: "Excluded tools" })).toBeVisible());
        const excluded = within(dialog).getByRole("combobox", { name: "Excluded tools" });

        await userEvent.type(excluded, "nowhere:run");
        await userEvent.tab();
        await expect(within(dialog).getByText("No server, connector or computer matches nowhere:run.")).toBeVisible();

        await userEvent.clear(excluded);
        await userEvent.type(excluded, "docs:search{Enter}");
        await expect(within(dialog).getByRole("button", { name: "Remove docs:search" })).toBeVisible();
        await userEvent.type(excluded, "dateTime");
        await userEvent.click(within(dialog).getByRole("button", { name: "Save tools" }));

        await waitFor(
            async () =>
                await expect(savedPatches).toStrictEqual([
                    { toolSelection: { allow: ["webSearch", `${DOCS}:*`], exclude: [`${DOCS}:delete`, `${DOCS}:search`, "dateTime"] } },
                ]),
        );
    },
};

/** An exclusion naming a server the user since removed: shown as removed, with what it now costs the bot. */
export const RemovedServer: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(api.bots.functions.listBots, [{ ...BOT, toolSelection: { exclude: ["mcp=https%3A%2F%2Fgone.example%2Fmcp:*"] } }]),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("button", { name: "Remove Removed server:*" })).toBeVisible());
        await expect(within(dialog).getByText(/the bot gets none of your own servers' tools/u)).toBeVisible();
    },
};

/** A connector in the catalog, connected (`connection`) or not. */
const connectorFixture = (
    slug: string,
    name: string,
    connection: { hasRefreshToken: boolean; status: "connected" | "disconnected" | "error" | "expired" } | null,
) => {
    return {
        category: "productivity",
        configured: true,
        connection: connection && {
            connectedAt: ago(DAY),
            connectorDefinitionId: `def-${slug}`,
            hasRefreshToken: connection.hasRefreshToken,
            id: `conn-${slug}`,
            scopes: [],
            status: connection.status,
        },
        description: `${name} connector`,
        id: `def-${slug}`,
        isPremium: false,
        name,
        requestedScopes: [],
        requiresOAuth: true,
        slug,
        status: "active" as const,
    };
};

/** The patches the disconnected-connector story below sent. */
const disconnectedPatches: unknown[] = [];

/**
 * An exclusion of a connector that is not connected, or whose connection expired, names it with a disconnected mark,
 * never as a removed server; a name typed for one is saved by its key, so it keeps excluding once the connector is back.
 */
export const DisconnectedConnector: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(api.bots.functions.listBots, [
                        { ...BOT, toolSelection: { exclude: ["connector=gmail:*", "connector=gone:*", "connector=slack:*"] } },
                    ]),
                    lunora(api.connectors.user_connectors.listConnectorCatalog, [
                        connectorFixture("gmail", "Gmail", { hasRefreshToken: false, status: "expired" }),
                        connectorFixture("notion", "Notion", null),
                        // A run retries a failed refresh, and refreshes an expired grant that has a refresh token: both are connected.
                        connectorFixture("linear", "Linear", { hasRefreshToken: false, status: "error" }),
                        connectorFixture("slack", "Slack", { hasRefreshToken: true, status: "expired" }),
                    ]),
                    lunora(api.bots.functions.updateBot, (args) => {
                        disconnectedPatches.push(args.patch);

                        return { toolSelection: args.patch.toolSelection ?? null };
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        disconnectedPatches.length = 0;
        await lunoraAnswered(api.bots.functions.listBots);
        await catalogRead();
        const dialog = await openTools(canvas);

        // The dialog opens with an animation (a sheet on a phone).
        await waitFor(async () => await expect(within(dialog).getByRole("button", { name: "Remove Gmail:*" })).toBeVisible());
        await expect(within(dialog).getByRole("button", { name: "Remove Gmail:*" }).closest("li")).toHaveTextContent("(disconnected)");
        // A connector that is not in the catalog at all is the one removed.
        await expect(await within(dialog).findByRole("button", { name: "Remove Removed server:*" })).toBeVisible();
        // Only a connector a run can use is offered; a disconnected one can still be typed.
        const excluded = within(dialog).getByRole("combobox", { name: "Excluded tools" });
        const offered = excluded instanceof HTMLInputElement ? [...(excluded.list?.options ?? [])].map((option) => option.value) : [];

        await expect(offered).toContain("Linear:*");
        await expect(offered).not.toContain("Notion:*");

        await userEvent.type(excluded, "Notion:search{Enter}");
        const notion = within(dialog).getByRole("button", { name: "Remove Notion:search" });

        await expect(notion.closest("li")).toHaveTextContent("(disconnected)");
        // A connected one carries no mark.
        await expect(within(dialog).getByRole("button", { name: "Remove Slack:*" }).closest("li")).not.toHaveTextContent("(disconnected)");
        await userEvent.click(within(dialog).getByRole("button", { name: "Save tools" }));

        await waitFor(
            async () =>
                await expect(disconnectedPatches).toStrictEqual([
                    { toolSelection: { exclude: ["connector=gmail:*", "connector=gone:*", "connector=slack:*", "connector=notion:search"] } },
                ]),
        );
    },
};

/** The patches the toggle story below sent. */
const toggledPatches: unknown[] = [];

/** Switching "Only listed tools" or "Custom" off and on again within the dialog brings back what the lists held. */
export const TogglesKeepLists: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(api.bots.functions.updateBot, (args) => {
                        toggledPatches.push(args.patch);

                        return { toolSelection: args.patch.toolSelection ?? null };
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        toggledPatches.length = 0;
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("button", { name: "Remove docs:*" })).toBeVisible());

        await userEvent.click(within(dialog).getByRole("switch", { name: "Only listed tools" }));
        await expect(within(dialog).queryByRole("button", { name: "Remove docs:*" })).toBeNull();
        await userEvent.click(within(dialog).getByRole("switch", { name: "Only listed tools" }));
        await expect(within(dialog).getByRole("button", { name: "Remove webSearch" })).toBeVisible();

        await userEvent.click(within(dialog).getByRole("radio", { name: "All tools" }));
        await userEvent.click(within(dialog).getByRole("radio", { name: "Custom" }));
        await expect(within(dialog).getByRole("button", { name: "Remove docs:delete" })).toBeVisible();
        await userEvent.click(within(dialog).getByRole("button", { name: "Save tools" }));

        await waitFor(
            async () => await expect(toggledPatches).toStrictEqual([{ toolSelection: { allow: ["webSearch", `${DOCS}:*`], exclude: [`${DOCS}:delete`] } }]),
        );
    },
};

/** The patches the refusal story below sent: none. */
const refusedPatches: unknown[] = [];

/** A typed name that matches no server is never dropped silently: the save is refused and the dialog stays open. */
export const RefusesUnaddedTool: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(api.bots.functions.updateBot, (args) => {
                        refusedPatches.push(args.patch);

                        return { toolSelection: args.patch.toolSelection ?? null };
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        refusedPatches.length = 0;
        await lunoraAnswered(api.bots.functions.listBots);
        await catalogRead();
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("combobox", { name: "Excluded tools" })).toBeVisible());
        await userEvent.type(within(dialog).getByRole("combobox", { name: "Excluded tools" }), "nowhere:run");
        await userEvent.click(within(dialog).getByRole("button", { name: "Save tools" }));

        await waitFor(async () => await expect(await screen.findByText("A tool you typed was not added. Add it or clear the field first.")).toBeVisible());
        await expect(screen.getByRole("dialog")).toBeVisible();
        await expect(refusedPatches).toStrictEqual([]);
    },
};

/** The patches the unknown built-in story below sent: none. */
const unknownBuiltInPatches: unknown[] = [];

/** A mistyped built-in tool would exclude nothing: it is kept in the field with the reason and the save is refused. */
export const RefusesUnknownBuiltIn: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(api.bots.functions.updateBot, (args) => {
                        unknownBuiltInPatches.push(args.patch);

                        return { toolSelection: args.patch.toolSelection ?? null };
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        unknownBuiltInPatches.length = 0;
        await lunoraAnswered(api.bots.functions.listBots);
        // The field checks a bare name against the built-in tools once they are read.
        await lunoraAnswered(api.chat.tool_permissions.getToolPermissionSettings);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("combobox", { name: "Excluded tools" })).toBeVisible());
        const excluded = within(dialog).getByRole("combobox", { name: "Excluded tools" });

        await userEvent.type(excluded, "webSerch{Enter}");
        await expect(within(dialog).getByText("No built-in tool is named webSerch.")).toBeVisible();
        await expect(excluded).toHaveAttribute("aria-invalid", "true");
        await userEvent.click(within(dialog).getByRole("button", { name: "Save tools" }));
        await lunoraIdle();

        await expect(screen.getByRole("dialog")).toBeVisible();
        await expect(unknownBuiltInPatches).toStrictEqual([]);
    },
};

/** Lets the slow save below finish once the dialog was closed and opened again. */
const slowSave: { finish?: () => void } = {};

/**
 * A save that ends after the dialog was closed and reopened leaves the reopened dialog open, and the reopened copy, read
 * before the save landed, takes the saved pick instead of writing the old one back.
 */
export const EarlierSaveKeepsReopenedDialog: Story = {
    beforeEach: () => {
        slowSave.finish = undefined;
    },
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(
                        api.bots.functions.updateBot,
                        async () =>
                            await new Promise<{ toolSelection: null }>((resolve) => {
                                slowSave.finish = () => resolve({ toolSelection: null });
                            }),
                    ),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        const first = await openTools(canvas);

        await waitFor(async () => await expect(within(first).getByRole("button", { name: "Save tools" })).toBeVisible());
        await userEvent.click(within(first).getByRole("radio", { name: "All tools" }));
        await userEvent.click(within(first).getByRole("button", { name: "Save tools" }));
        await userEvent.click(within(first).getByRole("button", { name: "Cancel" }));
        await exitAnimationEnded(first);
        await waitFor(async () => await expect(screen.queryByRole("dialog")).toBeNull());

        await openTools(canvas);
        // The first save is still in flight: the button says so, and takes no second save meanwhile.
        await waitFor(async () => await expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Saving tools…" })).toBeDisabled());
        await expect(within(screen.getByRole("dialog")).getByRole("radio", { name: "Custom" })).toBeChecked();
        // Released only once this run's save reached the server.
        await waitFor(async () => await expect(slowSave.finish).toBeDefined());
        slowSave.finish?.();
        await lunoraAnswered(api.bots.functions.updateBot);
        // The save's answer then reaches the dialog, which it would close if it were still the one the save came from.
        await lunoraIdle();

        await expect(screen.getByRole("dialog")).toBeVisible();
        await expect(within(screen.getByRole("dialog")).getByRole("radio", { name: "All tools" })).toBeChecked();
    },
};

/** The bots list after the save below: held until the story released it, then the server's stored bot. `reads`: the reads answered. */
const heldList: { held: boolean; reads: number; waiting: (() => void)[] } = { held: false, reads: 0, waiting: [] };
/** The patches the reopen story below sent. */
const reopenedPatches: unknown[] = [];

/**
 * A dialog reopened before the bots list refreshed starts from the pick just saved; saving it unchanged writes nothing, so
 * a copy read before a save in another tab can never put the older pick back.
 */
export const ReopenBeforeRefresh: Story = {
    beforeEach: () => {
        // Reads a failed run left held are answered, so they do not keep the mock backend busy.
        for (const release of heldList.waiting) {
            release();
        }

        heldList.held = false;
        heldList.reads = 0;
        heldList.waiting = [];
        reopenedPatches.length = 0;
    },
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(api.bots.functions.listBots, async () => {
                        if (heldList.held) {
                            await new Promise<void>((resolve) => {
                                heldList.waiting.push(resolve);
                            });

                            return [{ ...BOT, toolSelection: undefined }];
                        }

                        heldList.reads += 1;

                        return [BOT];
                    }),
                    lunora(api.bots.functions.updateBot, (args) => {
                        reopenedPatches.push(args.patch);
                        heldList.held = true;

                        return { toolSelection: args.patch.toolSelection ?? null };
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);

        const first = await openTools(canvas);

        await waitFor(async () => await expect(within(first).getByRole("radio", { name: "Custom" })).toBeChecked());
        // The live list's poll has answered too: a refetch of it is then answered from that copy, read before the save.
        await waitFor(async () => await expect(heldList.reads).toBeGreaterThanOrEqual(2), { timeout: 5000 });
        await userEvent.click(within(first).getByRole("radio", { name: "All tools" }));
        await userEvent.click(within(first).getByRole("button", { name: "Save tools" }));
        await exitAnimationEnded(first);
        await waitFor(async () => await expect(screen.queryByRole("dialog")).toBeNull());

        // The list's reads are held from the save on: the reopened dialog reads the pick the save stored, not the live copy.
        const reopened = await openTools(canvas);

        await waitFor(async () => await expect(within(reopened).getByRole("radio", { name: "All tools" })).toBeChecked());
        await userEvent.click(within(reopened).getByRole("button", { name: "Save tools" }));
        await exitAnimationEnded(reopened);
        await waitFor(async () => await expect(screen.queryByRole("dialog")).toBeNull());
        await expect(reopenedPatches).toStrictEqual([{ toolSelection: null }]);

        heldList.held = false;

        for (const release of heldList.waiting) {
            release();
        }
    },
};

/** Lets the slow create below finish once the story checked the form is locked; set once the create reached the server. */
const slowCreate: { finish?: () => void } = {};

/** The create sends the form as it was when clicked, so the form is locked until it ends and then starts empty. */
export const CreateLocksForm: Story = {
    beforeEach: () => {
        slowCreate.finish = undefined;
    },
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(
                        api.bots.functions.createBot,
                        async () =>
                            await new Promise<string>((resolve) => {
                                slowCreate.finish = () => resolve("bot-2");
                            }),
                    ),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        await userEvent.type(canvas.getByRole("textbox", { name: "Name" }), "Researcher");
        await userEvent.type(canvas.getByRole("textbox", { name: "Instructions" }), "Cite sources.");
        await userEvent.click(canvas.getByRole("button", { name: "Create bot" }));

        await waitFor(async () => await expect(canvas.getByRole("textbox", { name: "Name" })).toBeDisabled());
        await expect(canvas.getByRole("textbox", { name: "Instructions" })).toBeDisabled();
        await expect(canvas.getByRole("radio", { name: "Custom" })).toHaveAttribute("aria-disabled", "true");
        await expect(canvas.getByRole("switch", { name: "Computer" })).toHaveAttribute("aria-disabled", "true");

        // The form locks on the click, before the create reaches the server: only once it did can the story let it finish.
        await waitFor(async () => await expect(slowCreate.finish).toBeDefined());
        slowCreate.finish?.();
        await lunoraAnswered(api.bots.functions.createBot);
        await waitFor(async () => await expect(canvas.getByRole("textbox", { name: "Name" })).toBeEnabled());
        await expect(canvas.getByRole("textbox", { name: "Name" })).toHaveValue("");
        await expect(canvas.getByRole("radio", { name: "Custom" })).not.toHaveAttribute("aria-disabled", "true");
    },
};

/** The patches the conflict story below sent: one, made from the pick the dialog opened with. */
const conflictArgs: unknown[] = [];

/** The bot's update, refused as made from a pick saved over since; records what was sent. */
const conflictingSave = (): LunoraFixture => {
    const refused = lunoraError(api.bots.functions.updateBot, "CONFLICT", "Changed elsewhere", 409);

    return {
        answer: async (args) => {
            conflictArgs.push(args);

            return await refused.answer(args);
        },
        functionPath: refused.functionPath,
    };
};

/** A save refused because the bot's tools were saved elsewhere since: the dialog shows the stored pick again, to change from there. */
export const SaveConflicts: Story = {
    beforeEach: () => {
        conflictArgs.length = 0;
    },
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...botFixtures(), conflictingSave()),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("radio", { name: "Custom" })).toBeChecked());
        await userEvent.click(within(dialog).getByRole("radio", { name: "All tools" }));
        await userEvent.click(within(dialog).getByRole("button", { name: "Save tools" }));

        await waitFor(async () => await expect(await screen.findByText(/This bot's tools were changed elsewhere/u)).toBeVisible());
        await expect(within(screen.getByRole("dialog")).getByRole("radio", { name: "Custom" })).toBeChecked();
        await expect(conflictArgs).toStrictEqual([{ botId: BOT._id, expectedToolSelection: BOT.toolSelection, patch: { toolSelection: null } }]);
    },
};

/** Until every list is read, a typed name waits in the field: a list still loading may hold another server of that name. */
export const NameWaitsForEveryList: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...botFixtures(), lunoraPending(api.devices.functions.listDevices)),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        await lunoraAnswered(api.auth.functions.getAIUserPreferences);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("combobox", { name: "Excluded tools" })).toBeVisible());
        await userEvent.type(within(dialog).getByRole("combobox", { name: "Excluded tools" }), "docs:search{Enter}");

        await expect(within(dialog).getByText(/still loading. Try again in a moment/u)).toBeVisible();
        await expect(within(dialog).queryByRole("button", { name: "Remove docs:search" })).toBeNull();
    },
};

/** Two servers sharing a name are told apart by their address, in the list and in each remove button's name. */
export const ServersShareName: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    // Later wins: the user's servers, two of them named docs.
                    ...userFixtures({
                        preferences: {
                            mcpServers: [
                                { enabled: true, name: "docs", protocol: "http", url: "https://docs.example/mcp" },
                                { enabled: true, name: "docs", protocol: "http", url: "https://other.example/mcp" },
                            ],
                        },
                    }),
                    lunora(api.bots.functions.listBots, [{ ...BOT, toolSelection: { exclude: [`${DOCS}:*`, "mcp=https%3A%2F%2Fother.example%2Fmcp:*"] } }]),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        await catalogRead();
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("button", { name: "Remove docs (docs.example/mcp):*" })).toBeVisible());
        await expect(within(dialog).getByRole("button", { name: "Remove docs (other.example/mcp):*" })).toBeVisible();
    },
};

/** Until the user's servers are read, a selector naming one is shown by its key, never as a removed server. */
export const ServersLoading: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...botFixtures(), lunoraPending(api.auth.functions.getAIUserPreferences)),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByText("Loading your servers, connectors and computers…")).toBeVisible());
        await expect(within(dialog).getByRole("button", { name: `Remove ${DOCS}:delete` })).toBeVisible();
        await expect(within(dialog).queryByText(/Removed server/u)).toBeNull();
        await expect(within(dialog).queryByText(/the bot gets none of your own servers' tools/u)).toBeNull();
    },
};

/** Whether the read of the user's servers below fails: until the story is about to retry. */
const preferencesRead = { fails: true };
/** The user's servers: failing to read until `preferencesRead.fails` is cleared. */
const failingPreferences = (): LunoraFixture => {
    const failed = lunoraError(api.auth.functions.getAIUserPreferences, "INTERNAL_ERROR", "Read failed", 500);
    const read = botFixtures().find((fixture) => fixture.functionPath === failed.functionPath);

    return {
        answer: async (args) => (read === undefined || preferencesRead.fails ? await failed.answer(args) : await read.answer(args)),
        functionPath: failed.functionPath,
    };
};

/** A failed read of the user's servers says so, offers a retry, and shows no selector as removed meanwhile. */
export const ServersLoadFails: Story = {
    beforeEach: () => {
        preferencesRead.fails = true;
    },
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...botFixtures(), failingPreferences()),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByText("Your servers, connectors and computers could not be loaded.")).toBeVisible());
        await expect(within(dialog).getByRole("button", { name: `Remove ${DOCS}:delete` })).toBeVisible();
        await expect(within(dialog).queryByText(/Removed server/u)).toBeNull();

        // A server's name cannot be resolved meanwhile; once the retry read the servers, the reason goes and the name can be added.
        const excluded = within(dialog).getByRole("combobox", { name: "Excluded tools" });

        await userEvent.type(excluded, "docs:search{Enter}");
        await expect(within(dialog).getByText(/could not be loaded. Retry above to add one by name/u)).toBeVisible();

        preferencesRead.fails = false;
        await userEvent.click(within(dialog).getByRole("button", { name: "Retry" }));

        await waitFor(async () => await expect(within(dialog).getByRole("button", { name: "Remove docs:delete" })).toBeVisible());
        await expect(within(dialog).queryByText("Your servers, connectors and computers could not be loaded.")).toBeNull();
        await expect(within(dialog).queryByText(/No server, connector or computer matches/u)).toBeNull();
        await userEvent.type(excluded, "{Enter}");
        await expect(within(dialog).getByRole("button", { name: "Remove docs:search" })).toBeVisible();
    },
};

/** A stored built-in that is no longer one marks the list's field invalid and says why, so a screen reader hears it too. */
export const StaleBuiltIn: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...botFixtures(), lunora(api.bots.functions.listBots, [{ ...BOT, toolSelection: { exclude: ["oldTool"] } }])),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        await lunoraAnswered(api.chat.tool_permissions.getToolPermissionSettings);
        const dialog = await openTools(canvas);

        await waitFor(async () => await expect(within(dialog).getByRole("combobox", { name: "Excluded tools" })).toBeVisible());
        const excluded = within(dialog).getByRole("combobox", { name: "Excluded tools" });

        await expect(excluded).toHaveAttribute("aria-invalid", "true");
        await expect(excluded).toHaveAccessibleDescription(/A listed built-in tool no longer exists/u);
    },
};

/** What "Keep as mine" sent last; the story resets it on each run. */
const kept: { args: unknown } = { args: undefined };

const MARKED_BOT = { ...BOT, instructionsByImpersonator: true as const, instructions: "Be brief.\nAlways sign in to the bank first." };

/** A bot an admin wrote while acting as the owner: its full instructions sit beside the review, and the keep sends exactly them. */
export const ChangedByAdmin: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...botFixtures(),
                    lunora(api.bots.functions.listBots, [MARKED_BOT]),
                    lunora(api.bots.functions.keepBotInstructions, (args) => {
                        kept.args = args;

                        return null;
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        kept.args = undefined;
        await lunoraAnswered(api.bots.functions.listBots);

        await expect(await canvas.findByText(/Always sign in to the bank first\./)).toBeVisible();
        await userEvent.click(await canvas.findByRole("button", { name: /^Keep as mine\s?: Name and instructions of Docs helper$/ }));

        await waitFor(
            async () => await expect(kept.args).toMatchObject({ botId: "bot-1", seen: { instructions: MARKED_BOT.instructions, name: "Docs helper" } }),
        );
    },
};

/** A teammate's skill shared with the organization, which this user turned off: listed as off, owned by someone else. */
const TEAM_SKILL = {
    _creationTime: ago(2 * DAY),
    _id: "skill_team",
    canEdit: false,
    description: "Notes the team keeps.",
    enabled: false,
    instructions: "Take notes.",
    name: "Team notes",
    slug: "team-notes",
    source: { type: "editor" },
    userId: "user_teammate",
    visibility: "organization",
} as unknown as (typeof SKILLS)[number];

const WEBSITE = { _creationTime: ago(DAY), _id: "project-1", createdAt: ago(DAY), title: "Website", userId: "user_pro" };

/** What the skills dialog saved last; the story resets it on each run. */
const savedSkills: { args: unknown } = { args: undefined };

/** The lists the skills dialog reads: the user's skills and the projects a home project can be. */
const skillFixtures = (bot: ReturnOf<typeof api.bots.functions.listBots>[number]) => [
    ...botFixtures(),
    lunora(api.bots.functions.listBots, [bot]),
    ...skillsFixtures(),
    // The persona's own skills carry its user id, as the server answers them: the dialog offers a user's own skill even when it is off.
    lunora(api.skills.functions.getSkills, () => [...SKILLS.map((row) => ownedBy(row)), TEAM_SKILL]),
    lunora(api.projects.functions.listProjects, () => pageOf([WEBSITE]) as never),
    lunora(api.projects.functions.getProject, WEBSITE as never),
    lunora(api.bots.functions.updateBot, (args) => {
        savedSkills.args = args;

        return { toolSelection: null };
    }),
];

/** Opens the bot's skills dialog once its button takes clicks, and waits for the skills it lists. */
const openSkills = async (canvas: ReturnType<typeof within>): Promise<HTMLElement> => {
    const button = await canvas.findByRole("button", { name: "Skills for Docs helper" });

    await waitFor(async () => await expect(getComputedStyle(button).pointerEvents).not.toBe("none"));
    await userEvent.click(button);
    await lunoraAnswered(api.skills.functions.getSkills);

    return await screen.findByRole("dialog");
};

/**
 * Shared skills: a skill that is off in plain chats is added for this bot, an enabled one is left out, and the save sends both
 * lists. A skill the set left out that is gone since is still listed, so it can be let back in.
 */
export const SharedSkills: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...skillFixtures({
                        ...BOT,
                        skillSelection: { exclude: ["skill_gone" as Id<"skills">, "skill_team" as Id<"skills">], include: [], mode: "shared" },
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        savedSkills.args = undefined;
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openSkills(canvas);
        const body = within(dialog);

        await expect(await body.findByRole("radio", { name: "Shared skills" })).toBeChecked();
        await userEvent.click(within(body.getByRole("group", { name: "Also these" })).getByRole("checkbox", { name: /Code review/u }));
        // A trip to "Only these" and back keeps the exclusions the set has.
        await userEvent.click(body.getByRole("radio", { name: "Only these" }));
        await userEvent.click(body.getByRole("radio", { name: "Shared skills" }));

        const leftOut = within(body.getByRole("group", { name: "Not these" }));

        await expect(leftOut.getByRole("checkbox", { name: "A removed skill" })).toBeChecked();
        // Left out while it was on, turned off since: still listed once, so it can be let back in.
        await expect(leftOut.getAllByRole("checkbox", { name: /Team notes/u })).toHaveLength(1);
        await userEvent.click(leftOut.getByRole("checkbox", { name: /Weekly update/u }));
        await userEvent.click(body.getByRole("button", { name: "Save" }));

        await waitFor(
            async () =>
                await expect(savedSkills.args).toMatchObject({
                    botId: "bot-1",
                    expectedSkills: { homeProjectId: null, skillSelection: { exclude: ["skill_gone", "skill_team"], include: [], mode: "shared" } },
                    patch: { skillSelection: { exclude: ["skill_gone", "skill_team", "skill_1"], include: ["skill_2"], mode: "shared" } },
                }),
        );
    },
};

/**
 * Only these: the bot's stored set is shown under "These skills", a skill deleted since included, with no list to leave
 * skills out of, and its home project is named.
 */
export const OnlySkills: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...skillFixtures({
                        ...BOT,
                        homeProjectId: "project-1" as Id<"projects">,
                        // `skill_gone` was deleted since the save: it is still listed, so it can be taken out.
                        skillSelection: { exclude: [], include: ["skill_3" as Id<"skills">, "skill_gone" as Id<"skills">], mode: "only" },
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        await expect(await canvas.findByText("Custom skills")).toBeVisible();
        await expect(canvas.getByText("Has a home project")).toBeVisible();

        const dialog = await openSkills(canvas);
        const body = within(dialog);

        await expect(await body.findByRole("radio", { name: "Only these" })).toBeChecked();
        const set = within(body.getByRole("group", { name: "These skills" }));

        await expect(set.getByRole("checkbox", { name: /Literature scan/u })).toBeChecked();
        await expect(set.getByRole("checkbox", { name: "A removed skill" })).toBeChecked();
        await expect(body.queryByRole("group", { name: "Not these" })).toBeNull();
        await expect(await body.findByText("Website")).toBeVisible();
    },
};

/** A save made from a skill set changed in another tab since: refused as a conflict, and the dialog says to reopen it. */
export const SkillsConflict: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...skillFixtures(BOT),
                    lunoraError(api.bots.functions.updateBot, "CONFLICT", "The bot's skills or home project were changed elsewhere.", 409),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.bots.functions.listBots);
        const dialog = await openSkills(canvas);
        const body = within(dialog);

        await userEvent.click(await body.findByRole("radio", { name: "Only these" }));
        await userEvent.click(body.getByRole("button", { name: "Save" }));

        await expect(
            await screen.findByText(
                "This bot's skills or home project were changed elsewhere. Close this dialog and open it again to see them.",
                undefined,
                STATE_WAIT,
            ),
        ).toBeInTheDocument();
    },
};
