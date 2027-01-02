import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { SettingsModal } from "@/components/settings/settings-modal";
import { cancelLargeKnowledgeUploads } from "@/features/knowledge/lib/large-upload-session";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { Route as ChatIndexRoute } from "@/routes/(chat)/chat/index";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import { apiKeyHandlers } from "@/storybook/fixtures/api-keys";
import { APP_SETTINGS, appSettingsFixtures, KNOWLEDGE_ENDED_FILES, KNOWLEDGE_READING_FILES } from "@/storybook/fixtures/app-settings";
import { chatFixtures } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { uploadHandlers } from "@/storybook/fixtures/uploads";
import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraAnswered, lunoraError, lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { pressable, transitionsEnded } from "@/storybook/play";

// A tab's content waits for the modal's chunk, then its own, then its data; with four browser projects running at once
// that can outlast a few seconds.
const PAGE_WAIT = { timeout: 15_000 } as const;

/**
 * The settings tabs of the app group, each in its populated state: keyboard shortcuts, personalization, system prompt
 * presets, the knowledge base, default models, the model list, model restrictions and notifications.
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
                lunora: lunoraHandlers(...userFixtures({ settings: APP_SETTINGS }), ...shellFixtures(), ...chatFixtures(), ...appSettingsFixtures()),
            },
        },
    },
    title: "Pages/Settings/App",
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

/** The appearance card, with pure black picked for dark mode. */
export const Customization: Story = {
    args: openAt("app-customization"),
    beforeEach: () => () => useUIStateStore.getState().resetAppearance(),
    play: async () => {
        await settingsDialog();

        const black = await screen.findByRole("radio", { name: "Pure black" }, PAGE_WAIT);

        await userEvent.click(black);
        await expect(black).toBeChecked();
        await expect(useUIStateStore.getState().appearance.darkStyle).toBe("black");
    },
};

/** The keybinding table: every command with its keys and when it runs. A row that can be changed has a recorder and a clear button. */
export const Keyboard: Story = {
    args: openAt("app-keyboard"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findAllByRole("textbox", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};

/** The table filtered by its When column: only the commands that need the split view. */
export const KeyboardFiltered: Story = {
    args: openAt("app-keyboard"),
    play: async () => {
        await settingsDialog();
        await userEvent.type(await screen.findByRole("searchbox", { name: "Filter shortcuts" }, PAGE_WAIT), "split view");
        await expect(await screen.findByText("Next chat tab (split view)")).toBeVisible();
        await expect(screen.queryByRole("button", { name: "Record New chat" })).not.toBeInTheDocument();
    },
};

/** Three text sections, the memory list with a digest, the learned procedures, and the replay-onboarding action. */
export const Personalization: Story = {
    args: openAt("chat-personalization"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findByDisplayValue("Dani", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await screen.findByText("Cut a release", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** Presets as rows, with their model and size. */
export const SystemPrompts: Story = {
    args: openAt("chat-system-prompts"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findByText("Strict JSON coder", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** A collection picker, the upload zone, and indexed, processing and failed files as rows. */
export const Knowledge: Story = {
    args: openAt("chat-knowledge"),
    play: async () => {
        await settingsDialog();
        await expect(await screen.findByText("Product spec v3.pdf", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** The knowledge tab over `files`, with the large-file flag on and Stop and Try again answering. */
const knowledgeWith = (
    files: typeof KNOWLEDGE_READING_FILES | typeof KNOWLEDGE_ENDED_FILES,
    stop: LunoraFixture = lunora(api.knowledge.extraction_jobs.stopKnowledgeFile, null),
) => {
    return {
        featureFlags: ["knowledgeParserJobs"],
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures({ settings: APP_SETTINGS }),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...appSettingsFixtures(),
                    lunora(api.knowledge.functions.listFiles, files),
                    stop,
                    lunora(api.knowledge.extraction_jobs.retryKnowledgeFile, null),
                    lunora(api.knowledge.uploads.finalizeKnowledgeUpload, "file_uploaded" as never),
                ),
            },
        },
    };
};

/** Large files being read, indexed and cleared: each says how far it is, and the ones being read or indexed can be stopped. */
export const KnowledgeReading: Story = {
    args: openAt("chat-knowledge"),
    parameters: knowledgeWith(KNOWLEDGE_READING_FILES),
    play: async () => {
        const dialog = within(await settingsDialog());

        await expect(await dialog.findByText("Reading — page 1,240 of 4,397", undefined, PAGE_WAIT)).toBeVisible();
        await expect(dialog.getByText("Reading — page 12")).toBeVisible();
        await expect(dialog.getByText("Indexing — 2,816 passages")).toBeVisible();
        await expect(dialog.getByText("Clearing the previous passages…")).toBeVisible();
        // No page is done yet, although the file has a page count.
        await expect(dialog.getByText("Reading…")).toBeVisible();
        await expect(dialog.getAllByRole("button", { name: /^Stop reading / })).toHaveLength(4);

        await userEvent.click(await pressable(dialog, "Stop reading Service manual.pdf"));
        await lunoraAnswered(api.knowledge.extraction_jobs.stopKnowledgeFile);
    },
};

/** The knowledge tab with the large-file flag on and an upload route slow enough to watch. */
const SLOW_UPLOAD = {
    featureFlags: ["knowledgeParserJobs"],
    msw: { handlers: { ...knowledgeWith([]).msw.handlers, uploads: uploadHandlers({ delayMs: 4000 }) } },
};

/** Drops a large file on the knowledge tab. */
const dropManual = async () => {
    const dialog = within(await settingsDialog());

    // The larger limit is offered once the flag is known.
    await dialog.findByText("Up to 2GB a file", undefined, PAGE_WAIT);

    const dataTransfer = new DataTransfer();

    dataTransfer.items.add(new File([new Uint8Array(12 * 1024 * 1024)], "Service manual.pdf", { type: "application/pdf" }));
    // The browser's own event: the test library's `fireEvent.drop` loses a real `DataTransfer`'s files.
    dialog.getByText("Drag & drop files here, or click to browse").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));

    await expect(await dialog.findByRole("progressbar", { name: "Uploading Service manual.pdf" })).toBeVisible();

    return dialog;
};

/** The toast that lists the uploads while no page does, once it has faded in. */
const uploadToast = async () => {
    const title = await screen.findByText("Uploading to your knowledge base", undefined, PAGE_WAIT);
    const card = title.closest<HTMLElement>("[data-sonner-toast]")!;

    await transitionsEnded(card);
    await expect(within(card).getByRole("progressbar", { name: "Uploading Service manual.pdf" })).toBeVisible();

    return within(card);
};

// The uploads outlive the page, and so a story: each ends its own.
const endUploads = () => () => cancelLargeKnowledgeUploads();

/** A file over 5 MB on its way: how far it is, and a Cancel. */
export const KnowledgeUploading: Story = {
    args: openAt("chat-knowledge"),
    beforeEach: endUploads,
    parameters: SLOW_UPLOAD,
    play: async () => {
        const dialog = await dropManual();

        await expect(dialog.getByRole("button", { name: "Cancel upload of Service manual.pdf" })).toBeEnabled();
        await expect(screen.queryByText("Uploading to your knowledge base")).not.toBeInTheDocument();
    },
};

/** Settings closed over a large upload: it goes on, listed in a toast with its Cancel. */
export const KnowledgeUploadingClosed: Story = {
    args: openAt("chat-knowledge"),
    beforeEach: endUploads,
    parameters: { ...SLOW_UPLOAD, a11y: { context: { include: ["[data-sonner-toaster]"] } } },
    play: async () => {
        const dialog = await dropManual();

        await userEvent.click(dialog.getByRole("button", { name: "Close" }));

        const card = await uploadToast();

        await expect(card.getByRole("button", { name: "Cancel upload of Service manual.pdf" })).toBeEnabled();
    },
};

/** Another settings tab over a large upload: the toast's Cancel works over the dialog, which stays open. */
export const KnowledgeUploadingOtherTab: Story = {
    args: openAt("chat-knowledge"),
    beforeEach: endUploads,
    parameters: SLOW_UPLOAD,
    play: async () => {
        const dialog = await dropManual();

        await userEvent.click(dialog.getByRole("button", { name: "Keyboard shortcuts" }));

        const card = await uploadToast();

        await userEvent.click(card.getByRole("button", { name: "Cancel upload of Service manual.pdf" }));
        await expect(await screen.findByText("Cancelled the upload of Service manual.pdf")).toBeInTheDocument();
        await expect(screen.getByRole("dialog")).toBeVisible();
    },
};

/** A Stop the server refuses, as for a file that finished meanwhile: its own words are shown. */
export const KnowledgeStopRefused: Story = {
    args: openAt("chat-knowledge"),
    parameters: knowledgeWith(
        KNOWLEDGE_READING_FILES,
        lunoraError(api.knowledge.extraction_jobs.stopKnowledgeFile, "BAD_REQUEST", "This file is not being read."),
    ),
    play: async () => {
        const dialog = within(await settingsDialog());

        await userEvent.click(await dialog.findByRole("button", { name: "Stop reading Service manual.pdf" }, PAGE_WAIT));

        const toast = await screen.findByText("This file is not being read.", undefined, PAGE_WAIT);

        await transitionsEnded(toast.closest("li") ?? toast);
        await expect(toast).toBeVisible();
    },
};

/** A stopped file and one the reader failed on offer Try again; one the parser failed on does not. */
export const KnowledgeEnded: Story = {
    args: openAt("chat-knowledge"),
    parameters: knowledgeWith(KNOWLEDGE_ENDED_FILES),
    play: async () => {
        const dialog = within(await settingsDialog());

        await expect(await dialog.findByText("Stopped", undefined, PAGE_WAIT)).toBeVisible();
        await expect(dialog.queryByText("Stopped.")).toBeNull();
        await expect(dialog.getAllByRole("button", { name: /^Try again: / })).toHaveLength(2);

        await userEvent.click(await pressable(dialog, "Try again: Service manual.pdf"));
        await lunoraAnswered(api.knowledge.extraction_jobs.retryKnowledgeFile);
    },
};

/** One row per default model, grouped by text, image and video, with the backup models list. */
export const DefaultModels: Story = {
    args: openAt("chat-default-models"),
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures({
                        preferences: {
                            defaultModels: { textToImage: "cf-flux-1-schnell", textToText: "anthropic/claude-sonnet-4.5" },
                        },
                        settings: { ...APP_SETTINGS, backupModels: ["google/gemini-3-flash-preview", "cf-kimi-k2.5"] },
                    }),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...appSettingsFixtures(),
                ),
            },
        },
    },
    play: async () => {
        await settingsDialog();
        await expect(await screen.findByRole("combobox", { name: "Text to text" }, PAGE_WAIT)).toBeVisible();
    },
};

/** Favourite models with nicknames, then every model with its switch. */
export const Models: Story = {
    args: openAt("chat-models"),
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures({
                        preferences: { modelOverrides: { "cf-llama-4-scout": false, "openai/gpt-5": true } },
                        settings: APP_SETTINGS,
                    }),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...appSettingsFixtures(),
                ),
            },
        },
    },
    play: async () => {
        await settingsDialog();
        await expect(await screen.findAllByRole("switch", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};

/** Region and provider rules set, a hidden lab, a blocked model and one privacy switch on. */
export const ModelFilters: Story = {
    args: openAt("chat-model-filters"),
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures({
                        preferences: {
                            modelFilterRules: {
                                allowedRegions: ["EU"],
                                blockedCreators: ["meta", "xai"],
                                blockedModels: ["llama-4-scout"],
                                blockedProviders: ["groq"],
                                requireZDR: true,
                            },
                        },
                        settings: APP_SETTINGS,
                    }),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...appSettingsFixtures(),
                ),
            },
        },
    },
    play: async () => {
        await settingsDialog();
        await expect(await screen.findAllByRole("switch", undefined, PAGE_WAIT)).not.toHaveLength(0);
    },
};

/** A link to one part of the Models page opens that part, and the buttons above it switch to the others. */
export const ModelsPartsSwitch: Story = {
    args: openAt("chat-model-filters"),
    play: async () => {
        await settingsDialog();

        const parts = within(await screen.findByRole("navigation", { name: "Models" }, PAGE_WAIT));

        await expect(parts.getByRole("button", { name: "Restrictions" })).toHaveAttribute("aria-current", "page");

        await userEvent.click(parts.getByRole("button", { name: "Defaults" }));
        await waitFor(async () => {
            await expect(parts.getByRole("button", { name: "Defaults" })).toHaveAttribute("aria-current", "page");
        }, PAGE_WAIT);
        await expect(parts.getByRole("button", { name: "Restrictions" })).not.toHaveAttribute("aria-current");
        // The switch stays on screen, also on a phone, so focus stays on it.
        await expect(parts.getByRole("button", { name: "Defaults" })).toHaveFocus();
        await expect(await screen.findByRole("combobox", { name: "Text to text" }, PAGE_WAIT)).toBeVisible();
    },
};

/** The notifications section, at the bottom of Customization: scrolled into view. */
export const Notifications: Story = {
    args: openAt("app-customization"),
    play: async () => {
        const dialog = await settingsDialog();

        await waitFor(async () => {
            const heading = await screen.findByRole("heading", { name: "Notifications" });

            heading.scrollIntoView({ block: "start" });
            await expect(heading).toBeVisible();
        }, PAGE_WAIT);
        await expect(dialog).toBeVisible();
    },
};
