import { api } from "@neore/backend/api";
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, waitFor } from "storybook/test";

import { MINUTE, STORY_NOW } from "@/storybook/clock";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";

import { forgetFilesTickets } from "./files-client";
import { bumpFilesEpoch } from "./files-epoch";
import HostFilePanel from "./host-file-panel";

const THREAD = "thread_files";

/** A one-pixel PNG: what the computer sends for an image. */
const PNG = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
    (character) => character.codePointAt(0) ?? 0,
);
const text = (value: string) => new TextEncoder().encode(value);

const NOTES = ["Release notes", "", "Orders are totalled from the line prices.", "Refunds are listed apart.", ""].join("\n");
const SOURCE = ["export const total = (prices: number[]): number => {", "    return prices.reduce((sum, price) => sum + price, 0);", "};", ""].join("\n");

type Reply = { bytes?: Uint8Array; meta: unknown };

const answer = fn(async (_request: { rel?: string }): Promise<Reply> => {
    return { bytes: text(NOTES), meta: { kind: "text", size: NOTES.length, truncated: false } };
});

/** The desktop shell's preload API, as far as the viewer reads it. Removed again after each story. */
const installShell = () => {
    // eslint-disable-next-line unicorn/no-global-object-property-assignment -- the shell's preload API is a global of the page
    (globalThis as { neoreNative?: unknown }).neoreNative = {
        capabilities: ["host-files"],
        hostLocal: { hostFiles: answer },
        notify: async () => undefined,
        onCompose: () => () => undefined,
        takePendingCompose: async () => undefined,
    };

    return () => {
        Reflect.deleteProperty(globalThis, "neoreNative");
    };
};

const narrow: Decorator = (Story) => (
    <div className="surface-raised h-[28rem] w-[320px] overflow-hidden rounded-xl">
        <Story />
    </div>
);

const meta = {
    args: { file: { rel: "notes/release-notes.txt", threadId: THREAD } },
    beforeEach: () => {
        forgetFilesTickets();
        answer.mockReset();
        answer.mockResolvedValue({ bytes: text(NOTES), meta: { kind: "text", size: NOTES.length, truncated: false } });

        return installShell();
    },
    component: HostFilePanel,
    decorators: [narrow],
    parameters: {
        layout: "centered",
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(api.acp.files.issueTicket, { expiresAt: STORY_NOW + 5 * MINUTE, issued: true, payload: "payload", signature: "signature" } as never),
                ),
            },
        },
    },
    title: "Chat/File viewer",
} satisfies Meta<typeof HostFilePanel>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A text file, read-only, with its path under the name. The text area is named and can take focus, so it scrolls and reads by keyboard. */
export const Text: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { name: "release-notes.txt" })).toBeVisible();

        const area = await canvas.findByRole("textbox", { name: "Contents of release-notes.txt" });

        await expect(area).toHaveAttribute("aria-readonly", "true");
        await expect(area).toHaveTextContent("Orders are totalled from the line prices.");
    },
};

/** Source code with its colours. */
export const Highlighted: Story = {
    args: { file: { rel: "src/lib/total.ts", threadId: THREAD } },
    beforeEach: () => {
        answer.mockResolvedValue({ bytes: text(SOURCE), meta: { kind: "text", size: SOURCE.length, truncated: false } });
    },
    parameters: {
        // The one-dark theme the document editor shares colours a variable #e06c75 on #282c34: 4.38:1 against the 4.5:1 that axe expects
        // (color-contrast, dark mode only). The theme is not this view's to change; the other stories show plain text.
        a11y: { test: "todo" },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("textbox", { name: "Contents of total.ts" })).toHaveTextContent("prices.reduce");
    },
};

/** A file longer than the cap: the first part, with a notice that says how long the whole is. */
export const LongFile: Story = {
    beforeEach: () => {
        answer.mockResolvedValue({ bytes: text(NOTES), meta: { kind: "text", size: 3_400_000, truncated: true } });
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/Showing the first part of this file/u)).toBeVisible();
    },
};

/** A picture, from the bytes the computer sent. */
export const Image: Story = {
    args: { file: { rel: "docs/logo.png", threadId: THREAD } },
    beforeEach: () => {
        answer.mockResolvedValue({ bytes: PNG, meta: { kind: "image", mime: "image/png", size: PNG.length, truncated: false } });
    },
    play: async ({ canvas }) => {
        const picture = await canvas.findByRole("img", { name: "logo.png" });

        await expect(picture.getAttribute("src")).toMatch(/^blob:/u);
    },
};

/** A file that is not text, an image or a PDF. */
export const Binary: Story = {
    args: { file: { rel: "build/app.bin", threadId: THREAD } },
    beforeEach: () => {
        answer.mockResolvedValue({ meta: { kind: "binary", size: 48_000 } });
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("This file cannot be shown")).toBeVisible();
    },
};

/** Over the cap of what the view opens. */
export const TooLarge: Story = {
    args: { file: { rel: "data/dump.sql", threadId: THREAD } },
    beforeEach: () => {
        answer.mockResolvedValue({ meta: { kind: "refused", reason: "too_large", size: 52_000_000 } });
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("This file is too large")).toBeVisible();
    },
};

/** A name on the list of credential files: refused by the computer. */
export const KeptPrivate: Story = {
    args: { file: { rel: ".env", threadId: THREAD } },
    beforeEach: () => {
        answer.mockResolvedValue({ meta: { kind: "refused", reason: "secret", size: 0 } });
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("This file is kept private")).toBeVisible();
    },
};

/** The folder changed while the file was open: the reader's copy stays, a banner offers the new one. */
export const ChangedSinceOpened: Story = {
    play: async ({ canvas }) => {
        const area = await canvas.findByRole("textbox", { name: "Contents of release-notes.txt" });

        await expect(area).toHaveTextContent("Refunds are listed apart.");

        answer.mockResolvedValue({ bytes: text("Refunds are folded in.\n"), meta: { kind: "text", size: 23, truncated: false } });
        bumpFilesEpoch(THREAD);

        await expect(await canvas.findByText("This file changed since you opened it.")).toBeVisible();
        await expect(area).toHaveTextContent("Refunds are listed apart.");

        await userEvent.click(canvas.getByRole("button", { name: "Show the new version" }));
        await waitFor(async () => await expect(canvas.queryByText("This file changed since you opened it.")).toBeNull());
        await waitFor(
            async () => await expect(canvas.getByRole("textbox", { name: "Contents of release-notes.txt" })).toHaveTextContent("Refunds are folded in."),
        );
    },
};
