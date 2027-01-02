import type { GatewayModel } from "@neore/ai/models";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { Route as ThreadRoute } from "@/routes/(chat)/chat/$threadId";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import type { ChatMessage } from "@/storybook/fixtures/chat";
import { assistantMessage, chatFixtures, thread, THREAD_IDS, userMessage } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler, MODEL_CATALOG } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers, lunoraIdle } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { animationsEnded, expectInPage, PHONE } from "@/storybook/play";

// Page data arrives after the route loads; under a loaded machine that can outlast the 1 s default of `find*`.
const PAGE_WAIT = { timeout: 5000 } as const;

/** The image model the story's chat runs on: it takes reference images and offers three shapes. */
const NANO_BANANA: GatewayModel = {
    aspectRatios: ["1:1", "16:9", "9:16"],
    displayProvider: "Google",
    enabled: true,
    id: "fal-ai/nano-banana",
    maxReferenceImages: 4,
    mode: "image",
    modelApiId: "fal-ai/nano-banana",
    name: "Nano Banana",
    provider: "fal",
    regions: ["US"],
    supportsFileInput: false,
    supportsMultimodal: false,
    supportsTools: false,
    tier: "high-quality",
};

/** A generated image: a flat coloured square, so nothing is fetched. */
const picture = (color: string, label: string): string =>
    `data:image/svg+xml;utf8,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="${color}"/><text x="256" y="270" font-size="40" text-anchor="middle" fill="white">${label}</text></svg>`,
    )}`;

/** The stored image the thread query names `msg:<row>:<n>` for the composer's references, as it stamps each image it would accept. */
const generated = (order: number, images: { color: string; label: string; referenceId: string }[], mediaRun?: Record<string, unknown>): ChatMessage => {
    const reply = assistantMessage("", order, { model: NANO_BANANA.id });

    return {
        ...reply,
        ...(mediaRun && { mediaRun }),
        parts: images.map(({ color, label, referenceId }) => {
            return { mediaType: "image/svg+xml", referenceId, type: "file", url: picture(color, label) };
        }),
    } as unknown as ChatMessage;
};

const LIGHTHOUSE = "A lighthouse at dusk, oil painting";

const FINISHED: ChatMessage[] = [
    userMessage(LIGHTHOUSE, 0),
    generated(0, [
        { color: "#2b4c7e", label: "Dusk", referenceId: "msg:image_reply_1:0" },
        { color: "#7e3b2b", label: "Embers", referenceId: "msg:image_reply_1:1" },
    ]),
];

/** The same images with the record of their run, which the server keeps: the model, the references it used (an image of this chat) and the settings. */
const FINISHED_RECORDED: ChatMessage[] = [
    userMessage(LIGHTHOUSE, 0),
    generated(
        0,
        [
            { color: "#2b4c7e", label: "Dusk", referenceId: "msg:image_reply_1:0" },
            { color: "#7e3b2b", label: "Embers", referenceId: "msg:image_reply_1:1" },
        ],
        { aspectRatio: "16:9", model: NANO_BANANA.id, numImages: 2, referenceIds: ["msg:image_reply_1:1"], seed: 7 },
    ),
];

const failedRun = (): ChatMessage => {
    const row = assistantMessage("*Image generation failed: You've reached your daily image generation limit.*", 1, { model: NANO_BANANA.id });

    return {
        ...row,
        error: "You've reached your daily image generation limit.",
        status: "failed",
    } as unknown as ChatMessage;
};

const pending = (numberImages: number | undefined): ChatMessage => {
    const placeholder = assistantMessage("__IMAGE_GENERATING__", 1, { model: NANO_BANANA.id, status: "pending" });

    return {
        ...placeholder,
        parts: [
            {
                providerMetadata: numberImages === undefined ? undefined : { neoreMedia: { numImages: numberImages, runBy: "story-user" } },
                state: "streaming",
                text: "__IMAGE_GENERATING__",
                type: "text",
            },
        ],
    } as unknown as ChatMessage;
};

const stopped = (): ChatMessage => {
    const row = assistantMessage("*Stopped*", 1, { model: NANO_BANANA.id });

    return {
        ...row,
        parts: [{ providerMetadata: { neoreMedia: { numImages: 2, runBy: "story-user", stopped: true } }, state: "done", text: "*Stopped*", type: "text" }],
    } as unknown as ChatMessage;
};

const IMAGE_THREAD = thread({ _id: THREAD_IDS.main, mode: "image", model: NANO_BANANA.id, title: "Lighthouse studies" } as Parameters<typeof thread>[0]);

const handlersFor = (messages: ChatMessage[]) => {
    return {
        gateway: gatewayModelsHandler([...MODEL_CATALOG, NANO_BANANA]),
        lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures({ messages, thread: IMAGE_THREAD })),
    };
};

/**
 * An image thread: the gallery of what was generated, with ticks for reference images, the preview dialog's two runs, and the state of
 * a run that is pending or was stopped. The images are flat squares inline, so nothing is fetched.
 */
const meta = {
    args: {
        levels: [
            { id: "/(chat)", route: ChatLayoutRoute },
            { path: "chat/$threadId", route: ThreadRoute },
        ],
        url: `/chat/${THREAD_IDS.main}`,
    },
    beforeEach: () => {
        useChatUIStore.getState().setAttachedReferences([]);
    },
    component: StoryPage,
    parameters: { layout: "fullscreen", msw: { handlers: handlersFor(FINISHED) } },
    title: "Pages/Image studio",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The generated images in the gallery, one tick on each that the model can take as a reference. */
export const Gallery: Story = {
    play: async ({ canvas }) => {
        const images = await canvas.findAllByRole("img", { name: "Generated image" }, PAGE_WAIT);

        await expect(images).toHaveLength(2);
        await expect(await canvas.findAllByRole("checkbox", { name: "Select as reference" }, PAGE_WAIT)).toHaveLength(2);
        await lunoraIdle();
    },
};

/** Ticking an image puts it on the composer's reference list and the bar counts it: one list, the one a send reads. */
export const ReferencesTicked: Story = {
    play: async ({ canvas }) => {
        const [first] = await canvas.findAllByRole("checkbox", { name: "Select as reference" }, PAGE_WAIT);

        await userEvent.click(first as HTMLElement);

        await expect(await canvas.findByText("1 of 4 references selected", undefined, PAGE_WAIT)).toBeInTheDocument();
        await waitFor(() => expect(useChatUIStore.getState().attachedReferences.map((reference) => reference.id)).toEqual(["msg:image_reply_1:0"]));
        await lunoraIdle();
    },
};

/** An image opens a preview whose prompt and settings run again as they are, or edited, or go to the composer. */
export const PreviewDialog: Story = {
    play: async ({ canvas }) => {
        const [first] = await canvas.findAllByRole("img", { name: "Generated image" }, PAGE_WAIT);

        await userEvent.click(first as HTMLElement);

        const dialog = await within(document.body).findByRole("dialog", undefined, PAGE_WAIT);

        await animationsEnded(dialog);
        await expect(await within(dialog).findByRole("button", { name: "Run again" })).toBeEnabled();
        await expect(within(dialog).getByRole("button", { name: "Edit and run" })).toBeEnabled();

        if (globalThis.matchMedia("(max-width: 767px)").matches) {
            await userEvent.click(within(dialog).getByRole("button", { name: "More actions" }));
        }

        await expect(within(dialog).getByRole("button", { name: "Use in composer" })).toBeEnabled();
        await expect(within(dialog).getByRole("textbox")).toHaveValue(LIGHTHOUSE);
    },
};

/** On a phone the images are big enough to tap, the preview fills the page with the image over its settings, and what runs it stays in view. */
export const PhonePreviewDialog: Story = {
    ...PHONE,
    play: async ({ canvas }) => {
        const [first] = await canvas.findAllByRole("img", { name: "Generated image" }, PAGE_WAIT);
        const tile = first?.closest("button") as HTMLElement;

        await expect(tile.getBoundingClientRect().width).toBeGreaterThan(150);
        await userEvent.click(tile);

        const element = await within(document.body).findByRole("dialog", { name: "Preview" }, PAGE_WAIT);
        const dialog = within(element);

        await animationsEnded(element);

        const image = await dialog.findByRole("img", { name: "Generated image" });

        // On a busy machine the dialog can be found before its fade has begun, and then there was no animation to wait for yet.
        await waitFor(() => expect(image).toBeVisible(), PAGE_WAIT);
        await expectInPage(image);
        await expect(image.getBoundingClientRect().width).toBeGreaterThan(300);

        for (const name of ["Close", "Run again", "Edit and run"]) {
            await expectInPage(await dialog.findByRole("button", { name }));
        }

        await expect(dialog.queryByRole("button", { name: "Use in composer" })).toBeNull();
        await userEvent.click(dialog.getByRole("button", { name: "More actions" }));

        for (const name of ["Use in composer", "Use Original Prompt"]) {
            await expectInPage(dialog.getByRole("button", { name }));
        }

        await userEvent.click(dialog.getByRole("button", { name: "Close" }));
        await waitFor(() => expect(within(document.body).queryByRole("dialog", { name: "Preview" })).toBeNull());
        await expect(tile).toHaveFocus();
    },
};

/** A tile whose run is on record runs again as it was: the tile's own model and the references it used, and the line above the buttons says so. */
export const PreviewDialogRunsTheTile: Story = {
    parameters: { msw: { handlers: handlersFor(FINISHED_RECORDED) } },
    play: async ({ canvas }) => {
        const [first] = await canvas.findAllByRole("img", { name: "Generated image" }, PAGE_WAIT);

        await userEvent.click(first as HTMLElement);

        const dialog = await within(document.body).findByRole("dialog", undefined, PAGE_WAIT);

        await animationsEnded(dialog);
        await expect(await within(dialog).findByText("Runs with Nano Banana and 1 reference(s) from this image.")).toBeInTheDocument();
        await expect(within(dialog).getByRole("button", { name: "Run again" })).toBeEnabled();
    },
};

/** A run that failed, or was refused after its prompt was saved, shows why and offers Retry: the reply the server left, after a reload too. */
export const Failed: Story = {
    parameters: { msw: { handlers: handlersFor([...FINISHED, userMessage("A red kite over the sea", 1), failedRun()]) } },
    play: async ({ canvas }) => {
        const notice = await canvas.findByTestId("run-failed", undefined, PAGE_WAIT);

        await expect(within(notice).getByText("Image generation failed")).toBeInTheDocument();
        await expect(within(notice).getByText("You've reached your daily image generation limit.")).toBeInTheDocument();
        await expect(within(notice).getByRole("button", { name: "Retry" })).toBeEnabled();
        await expect(canvas.queryAllByTestId("pending-cell")).toHaveLength(0);
    },
};

/** A run on its way: one skeleton cell per image it asked for (two here), with its prompt and the model, whatever the composer says now. */
export const Generating: Story = {
    parameters: { msw: { handlers: handlersFor([...FINISHED, userMessage("A red kite over the sea", 1), pending(2)]) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findAllByTestId("pending-cell", undefined, PAGE_WAIT)).toHaveLength(2);
        await expect(await canvas.findByText("A red kite over the sea", undefined, PAGE_WAIT)).toBeInTheDocument();
        await expect(canvas.getAllByText("Nano Banana").length).toBeGreaterThan(0);
        await expect(canvas.getByText("Generating image...")).toBeInTheDocument();
    },
};

/** A run written before the count was recorded draws one cell. */
export const GeneratingWithoutACount: Story = {
    parameters: { msw: { handlers: handlersFor([...FINISHED, userMessage("A red kite over the sea", 1), pending(undefined)]) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findAllByTestId("pending-cell", undefined, PAGE_WAIT)).toHaveLength(1);
    },
};

/** A run its person stopped is a finished state with its own words, not a failure and not a skeleton. */
export const Stopped: Story = {
    parameters: { msw: { handlers: handlersFor([...FINISHED, userMessage("A red kite over the sea", 1), stopped()]) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Image generation stopped", undefined, PAGE_WAIT)).toBeInTheDocument();
        await expect(canvas.queryAllByTestId("pending-cell")).toHaveLength(0);
        await expect(canvas.queryByRole("alert")).not.toBeInTheDocument();
    },
};
