import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent } from "storybook/test";

import ErrorComponent from "@/components/error-component";
import type { PublicPage } from "@/features/pages/components/public-page-view";
import PublicPageView from "@/features/pages/components/public-page-view";
import { Route as InviteRoute } from "@/routes/(public)/invite/$inviteToken";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraError, lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

const PAGE_WAIT = { timeout: 15_000 } as const;

const SHARED_PAGE: PublicPage = {
    contentJson: {
        content: [{ content: [{ text: "We open at seven, and the first loaves come out at half past.", type: "text" }], type: "paragraph" }],
        type: "doc",
    },
    icon: null,
    title: "How we open the bakery",
    updatedAt: Date.UTC(2026, 0, 15),
};

/** What a link someone sent opens, and what is said when it does not. */
const meta = {
    args: { levels: [{ component: InviteRoute.options.component, path: "/invite/$inviteToken" }], url: "/invite/story-token" },
    component: StoryPage,
    parameters: { layout: "fullscreen", msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures()) } } },
    title: "Pages/Opened by a link",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

export const ChatInvitation: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: "You are invited to a chat" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Accept invitation" })).toBeEnabled();
    },
};

/** The invitation was used or withdrawn: the page says so, and leads on. */
export const ChatInvitationRefused: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    lunoraError(api.chat.sharing.acceptThreadInvite, "BAD_REQUEST", "Invite has expired"),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Accept invitation" }, PAGE_WAIT));
        await expect(await canvas.findByRole("heading", { level: 1, name: "This invite is not valid" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("link", { name: "Go to chat" })).toHaveAttribute("href", "/chat");
    },
};

export const SharedPage: Story = {
    args: { levels: [{ component: () => <PublicPageView page={SHARED_PAGE} status="ok" />, path: "/p/one" }], url: "/p/one" },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: SHARED_PAGE.title }, PAGE_WAIT)).toBeVisible();
        await expect(await canvas.findByText(/the first loaves/u, undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const SharedPageUnavailable: Story = {
    args: { levels: [{ component: () => <PublicPageView page={null} status="unavailable" />, path: "/p/one" }], url: "/p/one" },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: "This page is not available" }, PAGE_WAIT)).toBeVisible();
    },
};

/** A page that failed to load. */
export const PageFailed: Story = {
    args: { levels: [{ component: () => <ErrorComponent error={new Error("Story error")} />, path: "/failed" }], url: "/failed" },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: "This page could not be loaded" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Try again" })).toBeEnabled();
    },
};
