import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen } from "storybook/test";

import { SettingsModal } from "@/components/settings/settings-modal";
import HidingHost from "@/features/hiding/components/hiding-host";
import { setHiding } from "@/features/hiding/lib/hiding";
import { StoryPage } from "@/storybook/page";

import chatMeta, { Thread as ThreadPage } from "./chat.stories";
import accountMeta, { Account as AccountPage, ApiKeys as ApiKeysPage, BillingOwner as BillingPage } from "./settings-account.stories";

const PAGE_WAIT = { timeout: 15_000 } as const;

/** Settings, with the sign the root route shows while hiding is on. */
const SettingsWithSign = () => (
    <>
        <SettingsModal />
        <HidingHost />
    </>
);

/** The account's pages while private details are covered. `hiding-leaks/` looks for a value on every page; these are for the eye and for axe. */
const meta = {
    ...accountMeta,
    beforeEach: () => {
        setHiding(true);

        return () => setHiding(false);
    },
    component: StoryPage,
    title: "Pages/Hiding",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Account: Story = {
    ...AccountPage,
    args: { ...AccountPage.args, overlay: SettingsWithSign },
    play: async () => {
        await expect(await screen.findByRole("button", { name: "Email address, hidden. Show it to read or edit it" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(screen.queryByRole("textbox", { name: "Email address" })).not.toBeInTheDocument();
    },
};

export const Billing: Story = {
    ...BillingPage,
    args: { ...BillingPage.args, overlay: SettingsWithSign },
    play: async () => {
        await expect(await screen.findByRole("button", { name: "Billing email, hidden. Show it to read or edit it" }, PAGE_WAIT)).toBeInTheDocument();
    },
};

export const ApiKeys: Story = {
    ...ApiKeysPage,
    args: { ...ApiKeysPage.args, overlay: SettingsWithSign },
    play: async () => {
        const covers = await screen.findAllByRole("button", { name: "API key, hidden. Show it for a moment" }, PAGE_WAIT);

        await expect(covers.length).toBeGreaterThan(0);
    },
};

/** The chat: the message box ends above the sign, on a phone too, and the page does not scroll. */
export const Chat: Story = {
    ...ThreadPage,
    args: { ...chatMeta.args, ...ThreadPage.args, overlay: HidingHost },
    parameters: { ...chatMeta.parameters, ...ThreadPage.parameters },
    play: async ({ canvasElement }) => {
        const box = await screen.findByRole("textbox", { name: /message/i }, PAGE_WAIT);
        const turnOff = await screen.findByRole("button", { name: "Turn off" }, PAGE_WAIT);
        const sign = turnOff.closest("[data-hiding-sign]");
        const form = box.closest("form") ?? box;

        await expect(form.getBoundingClientRect().bottom).toBeLessThanOrEqual(sign?.getBoundingClientRect().top ?? 0);
        await expect(canvasElement.ownerDocument.documentElement.scrollHeight).toBeLessThanOrEqual(globalThis.innerHeight);
    },
};
