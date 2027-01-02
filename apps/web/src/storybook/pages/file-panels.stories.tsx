import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import type { PreviewFile } from "@/features/chat/core/stores/chat-ui-store";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { Route as ThreadRoute } from "@/routes/(chat)/chat/$threadId";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import { chatFixtures, THREAD_IDS } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { expectInPage, PHONE } from "@/storybook/play";

// The page loads first, then the panel, whose viewer is a chunk of its own.
const PAGE_WAIT = { timeout: 20_000 } as const;

/** What opens beside a chat and is not a document: a PDF of the chat, and a file of a coding agent's folder. */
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
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures()),
            },
        },
    },
    title: "Pages/File panels",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Opens the file as a control of the chat does, and gives that control with the panel. */
const open = async (file: PreviewFile, name: string) => {
    const opener = await screen.findByRole("button", { name: "Toggle chat list" }, PAGE_WAIT);

    opener.focus();
    useChatUIStore.getState().openPreviewFile({ ...file, opener });

    const heading = await screen.findByRole("heading", { name }, PAGE_WAIT);

    return { opener, region: heading.closest<HTMLElement>("[role=region]") as HTMLElement };
};

/** The panel is the page, its controls are in it, Tab stays in it, and Escape goes back to what opened it. */
const expectCover = async (region: HTMLElement, name: string, opener: HTMLElement) => {
    const cover = within(region).getByRole("dialog", { name });
    const { height, left, top, width } = cover.getBoundingClientRect();

    await expect([left, top, width, height]).toEqual([0, 0, globalThis.innerWidth, globalThis.innerHeight]);

    for (const button of within(cover).getAllByRole("button")) {
        await expectInPage(button);
    }

    for (let stop = 0; stop < 12; stop += 1) {
        await userEvent.tab();
        await expect(cover.contains(document.activeElement)).toBe(true);
    }

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(cover).not.toBeInTheDocument());
    await expect(opener).toHaveFocus();
};

/** On a phone a PDF covers the page. */
export const PhonePdf: Story = {
    ...PHONE,
    play: async () => {
        // Not a real PDF: the viewer's worker does not run in Storybook, and its bar does not need a page.
        const url = `data:application/pdf;base64,${btoa("not a pdf")}`;
        const { opener, region } = await open({ filename: "handbook.pdf", threadId: THREAD_IDS.main, url }, "handbook.pdf");

        await within(region).findByRole("button", { name: "Zoom in" }, PAGE_WAIT);
        await expectCover(region, "PDF preview", opener);
    },
};

/** On a phone a file of a coding agent's folder covers the page. Out of the desktop app it cannot be read, and the panel says so. */
export const PhoneHostFile: Story = {
    ...PHONE,
    play: async () => {
        const { opener, region } = await open({ rel: "notes/release-notes.txt", threadId: THREAD_IDS.main }, "release-notes.txt");

        await expectCover(region, "File preview", opener);
    },
};
