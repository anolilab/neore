import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import LandingChatPage from "@/features/marketing/landing-chat/landing-chat-page";
import { chatFixtures } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler, MODELS } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { exitAnimationEnded } from "@/storybook/play";

const PAGE_WAIT = { timeout: 15_000 } as const;

/** The main page: a chat whose answers are parts of the app. */
const meta = {
    args: { levels: [{ component: LandingChatPage, path: "/" }], url: "/" },
    component: StoryPage,
    parameters: {
        // Base UI's focus guards around an open menu: focusable on purpose, and they pass the focus on at once.
        a11y: { context: { exclude: ["[data-base-ui-focus-guard]"] } },
        layout: "fullscreen",
        msw: { handlers: { gateway: gatewayModelsHandler(), lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures()) } },
        persona: "signed-out",
    },
    title: "Pages/Landing",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Chat: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: /Go to bed/u }, PAGE_WAIT)).toBeVisible();
    },
};

/** Without the model service the page lists models from the built-in catalogue, never an empty picker. */
export const ModelServiceDown: Story = {
    parameters: {
        msw: { handlers: { gateway: gatewayModelsHandler("error"), lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures()) } },
    },
    play: async ({ canvas }) => {
        const models = within(await canvas.findByRole("region", { name: "Which models can I use?" }, PAGE_WAIT));

        await expect(models.getByRole("link", { name: "Veo 3.1" })).toBeVisible();
        await expect(models.queryByText("No models found.")).toBeNull();
    },
};

/** The empty message box says what to write, and changes with the mode. */
export const Hint: Story = {
    beforeEach: () => () => {
        useModelStore.setState(useModelStore.getInitialState());
    },
    play: async ({ canvas, canvasElement }) => {
        const hint = () => {
            const line = canvasElement.querySelector(":scope #hero .is-editor-empty");

            return line && getComputedStyle(line, "::before").content;
        };

        await waitFor(() => expect(hint()).toBe('"Read the new support tickets and write a summary"'), PAGE_WAIT);

        const [image] = await canvas.findAllByRole("button", { name: "Image" });

        if (image) {
            await userEvent.click(image);
        }

        await waitFor(() => expect(hint()).toBe('"A yellow poster for our bakery"'));
    },
};

/** The hour decides what sending does, and an example fills the composer and shows what comes back. */
export const Later: Story = {
    beforeEach: () => () => {
        useModelStore.setState(useModelStore.getInitialState());
        useChatUIStore.getState().setComposerText("");
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/^Becomes a task once you/u, undefined, PAGE_WAIT)).toBeVisible();

        await userEvent.click(canvas.getByRole("button", { name: "Prices" }));
        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(/^Look at the prices/u));
        await expect(canvas.getByRole("heading", { level: 2, name: "One price went up" })).toBeVisible();

        // The visitor's own words are not replaced by an example.
        useChatUIStore.getState().setComposerText("My own request");
        await userEvent.click(canvas.getByRole("button", { name: "News" }));
        await expect(canvas.getByRole("heading", { level: 2, name: "5 articles, 1 worth reading" })).toBeVisible();
        await expect(useChatUIStore.getState().composerText).toBe("My own request");

        await userEvent.click(canvas.getByRole("button", { name: /^When: Every night/u }));

        const menu = await screen.findByRole("menu");

        await userEvent.click(await screen.findByRole("menuitemradio", { name: /^Every Monday/u }));
        await expect(await canvas.findByText("On Monday")).toBeVisible();
        await exitAnimationEnded(menu);
        await waitFor(() => expect(screen.queryByRole("menuitemradio")).toBeNull());

        await userEvent.click(canvas.getByRole("button", { name: /^When: Every Monday/u }));
        await userEvent.click(await screen.findByRole("menuitemradio", { name: "Now" }));
        await expect(await canvas.findByText("Starts a chat. 20 messages a day are free with an account.")).toBeVisible();
        await expect(canvas.queryByRole("heading", { level: 2, name: "5 articles, 1 worth reading" })).toBeNull();
    },
};

/** Every part answers: the approval can be given and asked again, the hour moves, a memory can go and come back. */
export const PartsWork: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Approve send_email once" }, PAGE_WAIT));
        // It sends, so it is never allowed for good.
        await expect(canvas.queryByRole("button", { name: "Always allow send_email" })).toBeNull();
        await expect(await canvas.findByText("It runs this once. Next time, it asks again.")).toBeVisible();
        await userEvent.click(canvas.getByRole("button", { name: "Ask me again" }));
        await expect(canvas.getByRole("button", { name: "Deny send_email" })).toBeEnabled();

        canvas.getByRole("slider", { name: "Hour of the day" }).focus();
        await userEvent.keyboard("{End}");
        await expect(await canvas.findByText("Every day at 23:00, in your time zone")).toBeVisible();

        const memories = within(canvas.getByRole("region", { name: "Will it remember me?" }));

        const deleteButtons = memories.getAllByRole("button", { name: "Delete memory" });

        for (const button of deleteButtons) {
            await userEvent.click(button);
        }

        await userEvent.click(memories.getByRole("button", { name: "Bring them back" }));
        await expect(await memories.findByText("I live in Berlin.", { selector: "p" })).toBeVisible();

        await userEvent.click(await canvas.findByRole("option", { name: new RegExp(MODELS.gemini.name ?? "", "u") }, PAGE_WAIT));
        await expect(await canvas.findByText(`${MODELS.gemini.name ?? ""} is picked for your next chat. It needs Pro or your own API key.`)).toBeVisible();
    },
};

/** A band opens, the examples change with who they are for, and each request goes to a new chat of its own kind. */
export const MakeBands: Story = {
    beforeEach: () => () => {
        useModelStore.setState(useModelStore.getInitialState());
        useChatUIStore.getState().setComposerText("");
    },
    play: async ({ canvas }) => {
        // The composer has a Video button too, so the band is found by its heading.
        await userEvent.click(within(await canvas.findByRole("heading", { level: 3, name: "Video" }, PAGE_WAIT)).getByRole("button"));
        await expect(await canvas.findByText(/Film a loaf/u)).toBeVisible();
        await userEvent.click(canvas.getByRole("button", { name: "A software team" }));
        await expect(await canvas.findByText(/Film a phone/u)).toBeVisible();
        await userEvent.click(canvas.getByRole("button", { name: "Ask this in the chat" }));
        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(/^Film a phone/u));
        await expect(useModelStore.getState().newThreadMode).toBe("video");
    },
};

/** Asked for code after a look at video, the chat is one that writes. */
export const CodeAfterVideo: Story = {
    ...MakeBands,
    play: async ({ canvas }) => {
        await canvas.findByRole("heading", { level: 3, name: "Code" }, PAGE_WAIT);
        useModelStore.getState().setComposerMode("video", undefined, true);
        await userEvent.click(within(canvas.getByRole("heading", { level: 3, name: "Code" })).getByRole("button"));
        await userEvent.click(await canvas.findByRole("button", { name: "Ask this in the chat" }));
        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(/^Put the opening hours/u));
        await expect(useModelStore.getState().newThreadMode).toBe("text");
    },
};

/** On a wide window the panels open under the words; on a narrow one the same groups are in a sheet. */
export const MenuOpen: Story = {
    play: async ({ canvas }) => {
        await canvas.findByRole("heading", { level: 1 }, PAGE_WAIT);

        const narrow = canvas.queryByRole("button", { name: "Menu" });

        if (narrow) {
            await userEvent.click(narrow);
        }

        await userEvent.click(await screen.findByRole("button", { name: "Use cases" }));
        await waitFor(() => expect(screen.getByRole("link", { name: narrow ? "Approvals" : /^Approvals.+/u })).toBeVisible());
    },
};

/** The footer lists the model makers; a maker opens to its models. */
export const Footer: Story = {
    play: async ({ canvas }) => {
        const footer = await canvas.findByRole("contentinfo", {}, PAGE_WAIT);

        footer.scrollIntoView({ block: "start" });

        // On a phone the makers are behind a button.
        const all = within(footer).queryByRole("button", { name: "Show every maker" });

        if (all) {
            await userEvent.click(all);
        }

        await userEvent.click(within(footer).getByRole("button", { name: "Mistral" }));
        await waitFor(() => expect(within(footer).getByRole("link", { name: "Mistral Large 3" })).toBeVisible());
    },
};
