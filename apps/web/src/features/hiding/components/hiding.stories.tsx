import { Input } from "@neore/ui/components/input";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { expect, userEvent, waitFor } from "storybook/test";

import ChangeEmailCard from "@/features/auth/components/settings/security/change-email-card";
import { sessionFor } from "@/storybook/session";

import { setHiding } from "../lib/hiding";
import HidingHost from "./hiding-host";
import { Private, PrivateBlock, PrivateField } from "./private";

const ADDRESS = "ada@example.test";
/** Fully transparent, as `rgba(0, 0, 0, 0)` or with a `/ 0` alpha. */
const TRANSPARENT = /^transparent$|[,/] 0\)$/;

const Page = () => (
    <div className="flex h-dvh w-screen flex-col justify-between p-4">
        <div className="flex max-w-sm flex-col gap-4 text-sm">
            <p>
                Signed in as <Private label="Email">{ADDRESS}</Private> on this device.
            </p>
            <PrivateField label="Email" value={ADDRESS}>
                <Input aria-label="Email" readOnly value={ADDRESS} />
            </PrivateField>
            <PrivateBlock label="Backup codes">
                <pre>1111-2222</pre>
            </PrivateBlock>
        </div>
        <button className="self-start" type="button">
            Last control of the page
        </button>
        <HidingHost />
    </div>
);

const meta = {
    beforeEach: () => {
        setHiding(true);

        return () => setHiding(false);
    },
    component: Page,
    parameters: { layout: "fullscreen" },
    title: "Settings/Hide while sharing",
} satisfies Meta<typeof Page>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The three covers and the sign, which lies under the page's last control, not on it. */
export const Covered: Story = {
    play: async ({ canvas, canvasElement }) => {
        await canvas.findByRole("button", { name: "Email, hidden. Show it for a moment" });

        const last = canvas.getByRole("button", { name: "Last control of the page" }).getBoundingClientRect();
        const sign = canvas.getByRole("button", { name: "Turn off" }).closest("[data-hiding-sign]")?.getBoundingClientRect();

        await expect(canvasElement.ownerDocument.documentElement.outerHTML).not.toContain(ADDRESS);

        // A cover nobody can see looks like an empty place.
        for (const cover of canvasElement.querySelectorAll("[data-cover]")) {
            await expect(getComputedStyle(cover).backgroundColor).not.toMatch(TRANSPARENT);
        }

        await expect(last.bottom).toBeLessThanOrEqual(sign?.top ?? 0);
        await expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(globalThis.innerHeight);
    },
};

/** Copying a part of the page gives the text behind the covers in it. */
export const CopiedText: Story = {
    play: async ({ canvas }) => {
        const cover = await canvas.findByRole("button", { name: "Email, hidden. Show it for a moment" });
        const line = cover.closest("p");
        const clipboardData = new DataTransfer();

        globalThis.getSelection()?.selectAllChildren(line ?? document.body);
        line?.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }));

        await expect(clipboardData.getData("text/plain")).toBe(`Signed in as ${ADDRESS} on this device.`);
        globalThis.getSelection()?.removeAllRanges();
    },
};

/** At 200 % of the text size, and with a wide font, the cover grows with the text and stays in its line. */
export const LargeTextAndOwnFont: Story = {
    render: () => (
        <p className="w-64 p-4" style={{ fontFamily: "Courier New, monospace", fontSize: "200%" }}>
            <Private label="Email">{ADDRESS}</Private>
        </p>
    ),
    play: async ({ canvas, canvasElement }) => {
        await canvas.findByRole("button", { name: "Email, hidden. Show it for a moment" });

        const cover = canvasElement.querySelector("[data-cover]")?.getBoundingClientRect();
        const line = canvasElement.querySelector("p")?.getBoundingClientRect();

        await expect(cover?.height).toBe(32);
        await expect(cover?.right).toBeLessThanOrEqual(line?.right ?? 0);
    },
};

const saved: { newEmail?: string } = {};

/** The account's email address: saved as typed, never as its cover, and covered again once the field is left. */
export const EmailForm: Story = {
    parameters: {
        layout: "centered",
        msw: {
            handlers: {
                changeEmail: http.post("*/api/auth/change-email", async ({ request }) => {
                    Object.assign(saved, await request.json());

                    return HttpResponse.json({ status: true });
                }),
            },
        },
    },
    render: () => <ChangeEmailCard />,
    play: async ({ canvas, canvasElement }) => {
        const address = sessionFor("pro")?.user.email ?? "";

        await userEvent.click(await canvas.findByRole("button", { name: "Email address, hidden. Show it to read or edit it" }));

        const field = await canvas.findByRole("textbox", { name: "Email address" });

        await expect(field).toHaveValue(address);
        await userEvent.type(field, ".example");
        await userEvent.click(canvas.getByRole("button", { name: "Save" }));
        await waitFor(async () => {
            await expect(saved.newEmail).toBe(`${address}.example`);
        });
        await expect(canvasElement.ownerDocument.documentElement.outerHTML).not.toContain(address);
    },
};
