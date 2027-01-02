import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { Route as ThreadRoute } from "@/routes/(chat)/chat/$threadId";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import type { ChatMessage } from "@/storybook/fixtures/chat";
import { assistantMessage, chatFixtures, THREAD_IDS, userMessage } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { PHONE } from "@/storybook/play";

// The page loads first, then the editor, which is a chunk of its own with the image library behind it.
const PAGE_WAIT = { timeout: 20_000 } as const;

const PHOTO_ID = "doc_photo";

/** A picture as a raster the editor can change: 320 by 200 pixels, drawn when the story loads. */
const picture = (): string => {
    const canvas = document.createElement("canvas");

    canvas.width = 320;
    canvas.height = 200;

    const context = canvas.getContext("2d");

    if (context) {
        context.fillStyle = "#1d4ed8";
        context.fillRect(0, 0, 320, 200);
        context.fillStyle = "#facc15";
        context.fillRect(110, 50, 100, 100);
    }

    return canvas.toDataURL("image/png");
};

const photo = () =>
    ({
        _creationTime: 1,
        _id: PHOTO_ID,
        canEdit: true,
        content: picture(),
        kind: "image",
        status: "idle",
        threadId: THREAD_IDS.main,
        title: "Launch photo",
        version: 1,
    }) as never;

const MESSAGES: ChatMessage[] = [
    userMessage("Make a photo for the launch", 0),
    {
        ...assistantMessage("Here is a photo.", 0),
        parts: [
            { state: "done", text: "Here is a photo.", type: "text" },
            {
                input: { kind: "image", title: "Launch photo" },
                output: { documentId: PHOTO_ID, kind: "image", threadId: THREAD_IDS.main, title: "Launch photo", version: 1 },
                state: "output-available",
                toolCallId: "call_photo",
                type: "tool-createDocument",
            },
        ],
    } as unknown as ChatMessage,
];

/** An image document open in the panel, with the tools of the photo editor. */
const meta = {
    args: {
        levels: [
            { id: "/(chat)", route: ChatLayoutRoute },
            { path: "chat/$threadId", route: ThreadRoute },
        ],
        url: `/chat/${THREAD_IDS.main}`,
    },
    beforeEach: () => () => useChatUIStore.getState().closeCanvas(),
    component: StoryPage,
    parameters: {
        layout: "fullscreen",
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ messages: MESSAGES }),
                    lunora(api.agent.documents.getDocument, photo),
                    lunora(api.agent.documents.updateDocument, photo),
                    lunora(api.chat.pins.functions.getDocumentPin, null),
                ),
            },
        },
    },
    title: "Pages/Photo editor",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** On a phone the photo has the width of the page and the tools are under it, inside the page. */
export const PhoneEditor: Story = {
    ...PHONE,
    play: async () => {
        await userEvent.click(await screen.findByRole("button", { name: /Launch photo/u }, PAGE_WAIT));

        const element = await screen.findByRole("region", { name: "Canvas" }, PAGE_WAIT);
        const panel = within(element);

        await panel.findByText("Ready", undefined, PAGE_WAIT);

        const image = await panel.findByRole("img", { name: "Launch photo" });
        const { bottom, width } = image.getBoundingClientRect();

        // 390 px wide, less the padding: the 320 px photo is shown whole.
        await expect(width).toBeGreaterThanOrEqual(300);

        const tool = panel.getByRole("button", { name: "Lofi" });

        await waitFor(() => expect(tool.getBoundingClientRect().top).toBeGreaterThanOrEqual(bottom));
        await expect(tool.getBoundingClientRect().right).toBeLessThanOrEqual(globalThis.innerWidth);
        await expect(panel.getByRole("button", { name: /Save/u }).getBoundingClientRect().right).toBeLessThanOrEqual(globalThis.innerWidth);
    },
};
