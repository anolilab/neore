import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useBoundDraftStore } from "@/features/chat/split/composer-drafts";
import { Route as ThreadRoute } from "@/routes/(chat)/chat/$threadId";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import type { ChatMessage } from "@/storybook/fixtures/chat";
import { assistantMessage, chatFixtures, THREAD_IDS, userMessage } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraHandlers, lunoraIdle } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { expectInPage, PHONE } from "@/storybook/play";

// The page loads first, then the editor, which is a large chunk of its own.
const PAGE_WAIT = { timeout: 20_000 } as const;

const DESIGN_ID = "doc_poster";

/** A poster as the design tool makes it: 1080 pixels square, wider than any phone. */
const POSTER = {
    _creationTime: 1,
    _id: DESIGN_ID,
    canEdit: true,
    content: "",
    contentJson: {
        background: "#ffffff",
        height: 1080,
        objects: [
            { fill: "#1d4ed8", height: 1080, left: 0, originX: "left", originY: "top", top: 0, type: "Rect", width: 1080 },
            { fill: "#facc15", left: 340, originX: "left", originY: "top", radius: 200, top: 340, type: "Circle" },
        ],
        version: "6.0.0",
        width: 1080,
    },
    kind: "design",
    status: "idle",
    threadId: THREAD_IDS.main,
    title: "Launch poster",
    version: 1,
} as never;

/** The reply that made the poster, with its card. */
const MESSAGES: ChatMessage[] = [
    userMessage("Make a poster for the launch", 0),
    {
        ...assistantMessage("Here is a first version.", 0),
        parts: [
            { state: "done", text: "Here is a first version.", type: "text" },
            {
                input: { kind: "design", title: "Launch poster" },
                output: { documentId: DESIGN_ID, kind: "design", threadId: THREAD_IDS.main, title: "Launch poster", version: 1 },
                state: "output-available",
                toolCallId: "call_poster",
                type: "tool-createDocument",
            },
        ],
    } as unknown as ChatMessage,
];

/** A design document open beside its chat: the canvas with its tools, the elements to add and the properties of what is selected. */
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
                    lunora(api.agent.documents.getDocument, () => POSTER),
                    lunora(api.agent.documents.updateDocument, () => POSTER),
                    lunora(api.chat.pins.functions.getDocumentPin, null),
                ),
            },
        },
    },
    title: "Pages/Design editor",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Opens the poster by its card in the chat, and gives the card and the panel once the editor is ready. */
const openPoster = async () => {
    const card = await screen.findByRole("button", { name: /Launch poster/u }, PAGE_WAIT);

    await userEvent.click(card);

    const element = await screen.findByRole("region", { name: "Canvas" }, PAGE_WAIT);
    const panel = within(element);

    await panel.findByRole("button", { name: "Undo" }, PAGE_WAIT);
    await waitFor(() => expect(element.querySelector(":scope canvas.upper-canvas")).not.toBeNull(), PAGE_WAIT);

    return { card, element, panel };
};

/** Closes the document, and waits until the edit it saves on the way out has been answered. */
const closeEdited = async (panel: ReturnType<typeof within>) => {
    await userEvent.click(panel.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Canvas" })).toBeNull());
    await lunoraAnswered(api.agent.documents.updateDocument);
    await lunoraIdle();
};

/** The design's card in the chat, which opens it. */
export const Card: Story = {
    play: async () => {
        await expect(await screen.findByRole("button", { name: /Launch poster/u }, PAGE_WAIT)).toBeVisible();
    },
};

/** The editor beside its chat: a key typed in the message box stays there, whatever is selected in the design. */
export const Editor: Story = {
    play: async () => {
        const { element, panel } = await openPoster();

        if (globalThis.matchMedia("(max-width: 767px)").matches) {
            // No message box beside the document there: `PhoneEditor` has the phone's.
            return;
        }

        // It opens on the middle of a design larger than the editor, and scrolls to each edge.
        const view = panel.getByRole("region", { name: "Design" });
        const design = element.querySelector<HTMLElement>(":scope canvas.upper-canvas") as HTMLElement;
        const isInside = (edge: "bottom" | "left" | "right" | "top") => Math.abs(design.getBoundingClientRect()[edge] - view.getBoundingClientRect()[edge]) < 2;

        await waitFor(() => expect(view.scrollLeft).toBeCloseTo((view.scrollWidth - view.clientWidth) / 2, -1));
        view.scrollTo(0, 0);
        await waitFor(() => expect([isInside("left"), isInside("top")]).toEqual([true, true]));
        view.scrollTo(view.scrollWidth, view.scrollHeight);
        await waitFor(() => expect([isInside("right"), isInside("bottom")]).toEqual([true, true]));

        // Stories share `localStorage`: the draft another story left in this chat (search's "An unsent thought") is brought back once its chunk has
        // loaded, which `lunoraIdle` does not see. The box is emptied after that, so the keys below land in an empty one.
        await waitFor(() => expect(useBoundDraftStore.getState().owners).toContain(THREAD_IDS.main), PAGE_WAIT);
        useChatUIStore.setState({ attachedReferences: [], composerAttachments: [], composerText: "" });

        await userEvent.click(panel.getByRole("button", { name: "Add Text" }));
        await expect(await panel.findByRole("spinbutton", { name: "X position" })).toBeVisible();

        const box = screen.getByRole("textbox", { name: "Message" });

        await userEvent.click(box);
        await userEvent.keyboard("Nice{Backspace}");
        await waitFor(() => expect(box).toHaveTextContent(/^Nic$/u));
        await expect(panel.getByRole("spinbutton", { name: "X position" })).toBeVisible();
        await closeEdited(panel);
    },
};

/** On a phone Escape closes the document from any of its buttons, and goes back to its card. */
export const PhoneEscape: Story = {
    ...PHONE,
    play: async () => {
        const { card, element, panel } = await openPoster();

        panel.getByRole("button", { name: "Select" }).focus();
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(element).not.toBeInTheDocument());
        await expect(card).toHaveFocus();
    },
};

/** On a phone the document covers the page with the whole design in view, its panels open under it, and closing it goes back to its card. */
export const PhoneEditor: Story = {
    ...PHONE,
    play: async () => {
        const { card, element, panel } = await openPoster();

        // The panel is the page now, and the design is as wide as the page allows.
        await expect(panel.getByRole("dialog", { name: "Launch poster" })).toHaveFocus();

        const design = element.querySelector<HTMLElement>(":scope canvas.upper-canvas") as HTMLElement;

        await waitFor(() => expect(design.getBoundingClientRect().width).toBeLessThanOrEqual(globalThis.innerWidth));
        await expectInPage(design);
        await expect(design.getBoundingClientRect().width).toBeGreaterThan(300);

        for (const name of ["Close", "Toggle element palette", "Toggle property panel", "Select", "Freehand Draw", "Undo"]) {
            await expectInPage(panel.getByRole("button", { name }));
        }

        // An element from the palette lands in the design, which stays in view above it.
        await userEvent.click(panel.getByRole("button", { name: "Toggle element palette" }));
        await userEvent.click(await panel.findByRole("button", { name: "Add Star" }));
        await expectInPage(design);
        await userEvent.click(panel.getByRole("button", { name: "Toggle property panel" }));
        await expectInPage(await panel.findByRole("spinbutton", { name: "X position" }));
        await expect(panel.queryByRole("button", { name: "Add Star" })).toBeNull();

        // The rest of the tools unfold.
        const [, moreTools] = panel.getAllByRole("button", { name: "More actions" });

        await expect(panel.queryByRole("button", { name: "Delete Selected" })).toBeNull();
        await userEvent.click(moreTools as HTMLElement);

        for (const name of ["Add Text", "Add Rectangle", "Bring Forward", "Delete Selected", "Zoom In"]) {
            await expectInPage(panel.getByRole("button", { name }));
        }

        await closeEdited(panel);
        await expect(card).toHaveFocus();
    },
};

/** A quick action writes into the chat's message box, so a phone closes the document to show it. */
export const PhoneQuickAction: Story = {
    ...PHONE,
    play: async () => {
        const { panel } = await openPoster();
        const [more] = panel.getAllByRole("button", { name: "More actions" });

        await userEvent.click(more as HTMLElement);
        await expectInPage(panel.getByRole("button", { name: "Download" }));
        await userEvent.click(panel.getByRole("button", { name: "Change colors" }));
        await waitFor(() => expect(screen.queryByRole("region", { name: "Canvas" })).toBeNull());
        await expect(screen.getByRole("textbox", { name: "Message" })).toHaveTextContent(/color scheme/u);
    },
};
