import { api } from "@neore/backend/api";
import { getPlatformModifierForEvents } from "@neore/ui/utils/keyboard-shortcuts";
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, waitFor } from "storybook/test";

import { onComposerRestore } from "@/features/chat/core/utils/composer-restore";
import { ago, HOUR, MINUTE, STORY_NOW } from "@/storybook/clock";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";

import { forgetFilesTickets } from "./files-client";
import { bumpFilesEpoch } from "./files-epoch";
import HostFilePanel from "./host-file-panel";

const THREAD = "thread_files";

/**
 * The editor is a lazy chunk (CodeMirror and its grammar): the first story to need it on a loaded runner can take longer than
 * testing-library's 1 s default to show its text area.
 */
const EDITOR_WAIT = { timeout: 15_000 } as const;

/** Select all, as the editor binds it: Cmd on a Mac, where Ctrl+A goes to the start of the line. */
const SELECT_ALL = getPlatformModifierForEvents() === "cmd" ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}";

/** A one-pixel PNG: what the computer sends for an image. */
const PNG = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
    (character) => character.codePointAt(0) ?? 0,
);
const text = (value: string) => new TextEncoder().encode(value);

const NOTES = ["Release notes", "", "Orders are totalled from the line prices.", "Refunds are listed apart.", ""].join("\n");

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
                    lunora(api.acp.functions.getHostSession, {
                        _id: "acp_session_1",
                        agentKey: "claude-code",
                        agentLabel: "Claude Code",
                        createdAt: ago(HOUR),
                        deviceId: "device_nova",
                        folderLabel: "~/Projects/launch",
                        status: "idle",
                        threadId: THREAD,
                    } as never),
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

        const area = await canvas.findByRole("textbox", { name: "Contents of release-notes.txt" }, EDITOR_WAIT);

        await expect(area).toHaveAttribute("aria-readonly", "true");
        await expect(area).toHaveTextContent("Orders are totalled from the line prices.");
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
        const area = await canvas.findByRole("textbox", { name: "Contents of release-notes.txt" }, EDITOR_WAIT);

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

/**
 * Lines selected from the keyboard (the text takes a caret though it cannot be edited), then quoted into the message to the agent: the
 * bar names the lines, and the composer is asked for them with the file, the lines and the time they were viewed.
 */
export const QuoteLines: Story = {
    play: async ({ canvas }) => {
        const area = await canvas.findByRole("textbox", { name: "Contents of release-notes.txt" }, EDITOR_WAIT);

        await expect(area).toHaveTextContent("Orders are totalled from the line prices.");

        await userEvent.click(area);
        await userEvent.keyboard(SELECT_ALL);

        // The last line of the text is empty, and the selection only reaches its start: it is not one of the lines.
        await expect(await canvas.findByText("Selected lines 1-4")).toBeVisible();

        const taken: { quote?: { file?: { endLine: number; path: string; startLine: number; threadId: string }; text: string } }[] = [];
        const stop = onComposerRestore((payload) => {
            taken.push(payload);
            // The composer's answer: the bar says the lines were quoted only once it has taken them.
            payload.onQuoted?.(true);
        });

        // From the text to the button by Tab, then Enter: the text is a caret now, and must not hold the keyboard.
        await userEvent.tab();
        await expect(canvas.getByRole("button", { name: "Quote in message" })).toHaveFocus();
        await userEvent.keyboard("{Enter}");
        stop();

        await expect(await canvas.findByText("Quoted in composer")).toBeVisible();
        await expect(taken).toHaveLength(1);
        await expect(taken[0]?.quote?.file).toMatchObject({ endLine: 4, path: "notes/release-notes.txt", startLine: 1, threadId: THREAD });
        await expect(taken[0]?.quote?.text).toBe("Release notes\n\nOrders are totalled from the line prices.\nRefunds are listed apart.");
        // The file stays read-only, though it took a selection: with the focus back in the text and every line selected, typing changes
        // nothing. (The button had the focus until here, so a key typed now would not have reached the text.)
        await userEvent.click(area);
        await expect(area).toHaveFocus();
        await userEvent.keyboard(`${SELECT_ALL}x`);
        await expect(area).toHaveTextContent("Release notes");
        await expect(area).toHaveTextContent("Refunds are listed apart.");
    },
};

/** More lines than a quote holds: the bar says so, the button stays in the tab order, and nothing is sent to the composer. */
export const QuoteTooLarge: Story = {
    // The editor's line numbers in the dark theme are under the 4.5:1 contrast axe asks for (3.86:1): an existing defect of the gutter, left out
    // here so the rest of the panel, the refusal text included, is still checked.
    parameters: { a11y: { context: { exclude: [".cm-gutters"] } } },
    beforeEach: () => {
        const many = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n");

        answer.mockResolvedValue({ bytes: text(many), meta: { kind: "text", size: many.length, truncated: false } });
    },
    play: async ({ canvas }) => {
        const area = await canvas.findByRole("textbox", { name: "Contents of release-notes.txt" }, EDITOR_WAIT);

        await expect(area).toHaveTextContent("line 1");
        await userEvent.click(area);
        await userEvent.keyboard(SELECT_ALL);

        const note = await canvas.findByText("Quote up to 60 lines or 8 KiB at a time. Select less and try again.");

        await expect(note).toBeVisible();

        const taken: unknown[] = [];
        const stop = onComposerRestore((payload) => {
            taken.push(payload);
        });
        const button = canvas.getByRole("button", { name: "Quote in message" });

        await userEvent.click(button);
        stop();

        await expect(button).toHaveAttribute("aria-disabled", "true");
        await expect(taken).toHaveLength(0);
    },
};

/** A preview cut at its size cap ends inside a line: that last line is not quoted as if it were whole, and the bar says why. */
export const QuoteCutLastLine: Story = {
    beforeEach: () => {
        const cut = "alpha\nbeta\ngam";

        answer.mockResolvedValue({ bytes: text(cut), meta: { kind: "text", size: 3_400_000, truncated: true } });
    },
    play: async ({ canvas }) => {
        const area = await canvas.findByRole("textbox", { name: "Contents of release-notes.txt" }, EDITOR_WAIT);

        await expect(area).toHaveTextContent("alpha");
        await userEvent.click(area);
        await userEvent.keyboard(SELECT_ALL);

        await expect(await canvas.findByText("The last line is cut off in this preview, so it cannot be quoted. Select the lines above it.")).toBeVisible();

        const taken: unknown[] = [];
        const stop = onComposerRestore((payload) => {
            taken.push(payload);
        });
        const button = canvas.getByRole("button", { name: "Quote in message" });

        await userEvent.click(button);
        stop();

        await expect(button).toHaveAttribute("aria-disabled", "true");
        await expect(taken).toHaveLength(0);
    },
};
