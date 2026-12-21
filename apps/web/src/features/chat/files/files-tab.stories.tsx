import { api } from "@neore/backend/api";
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, waitFor } from "storybook/test";

import { ago, DAY, MINUTE, STORY_NOW } from "@/storybook/clock";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraError, lunoraHandlers } from "@/storybook/lunora";

import { forgetFilesTickets } from "./files-client";
import FilesTab from "./files-tab";

/** The computer's answers for a small project: a folder, a file, a credential file that is listed and never opened. */
const entry = (name: string, kind: "dir" | "file", hidden: string | null = null) => {
    return { hidden, kind, name, size: 1200 };
};

const hostFiles = fn(async (request: { op: string; rel?: string }) => {
    if (request.op === "search") {
        return { meta: { paths: ["src/lib/format.ts"], truncated: false } };
    }

    return {
        meta: {
            entries:
                request.rel === "src"
                    ? [entry("format.ts", "file"), entry("index.ts", "file")]
                    : [entry("src", "dir"), entry("README.md", "file"), entry(".env", "file", "secret")],
            truncated: false,
        },
    };
});

const SESSION = {
    _id: "acp_session_1",
    agentKey: "claude-code",
    agentLabel: "Claude Code",
    createdAt: ago(60 * MINUTE),
    deviceId: "device_nova",
    folderLabel: "~/Projects/launch",
    status: "idle",
    threadId: "thread_files",
};

const DEVICE = {
    _id: "device_nova",
    appVersion: "1.14.2",
    createdAt: ago(60 * DAY),
    lastSeenAt: ago(MINUTE),
    name: "nova",
    platform: "linux",
    toolNames: ["read_file"],
    updateRequired: false,
};

const ISSUED = { expiresAt: STORY_NOW + 5 * MINUTE, issued: true as const, payload: "payload", signature: "signature" };

const fixtures = (options: { device?: typeof DEVICE; session?: typeof SESSION | null; ticket?: unknown } = {}) =>
    lunoraHandlers(
        ...userFixtures(),
        lunora(api.acp.functions.getHostSession, (options.session === undefined ? SESSION : options.session) as never),
        lunora(api.devices.functions.listDevices, [options.device ?? DEVICE] as never),
        lunora(api.acp.files.issueTicket, (options.ticket ?? ISSUED) as never),
    );

/** The desktop shell's preload API, as far as the Files tab reads it. Removed again after each story. */
const installShell = () => {
    // eslint-disable-next-line unicorn/no-global-object-property-assignment -- the shell's preload API is a global of the page
    (globalThis as { neoreNative?: unknown }).neoreNative = {
        capabilities: ["host-files"],
        hostLocal: { hostFiles },
        notify: async () => undefined,
        onCompose: () => () => undefined,
        takePendingCompose: async () => undefined,
    };

    return () => {
        Reflect.deleteProperty(globalThis, "neoreNative");
    };
};

/** The panel is a narrow column: every story is judged at a phone's width. */
const narrow: Decorator = (Story) => (
    <div className="surface-raised h-[28rem] w-[320px] overflow-hidden rounded-xl">
        <Story />
    </div>
);

const meta = {
    args: { threadId: "thread_files" },
    beforeEach: () => {
        forgetFilesTickets();
        hostFiles.mockClear();

        return installShell();
    },
    component: FilesTab,
    decorators: [narrow],
    parameters: { layout: "centered", msw: { handlers: { lunora: fixtures() } } },
    title: "Chat/Files tab",
} satisfies Meta<typeof FilesTab>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The folder as a tree: folders first, a credential file greyed, a folder opened with the arrow key. */
export const Tree: Story = {
    play: async ({ canvas }) => {
        const folder = await canvas.findByRole("treeitem", { name: "src" });

        await expect(canvas.getByRole("treeitem", { name: /\.env/u })).toHaveAttribute("aria-disabled", "true");

        folder.focus();
        await userEvent.keyboard("{ArrowRight}");

        await expect(await canvas.findByRole("treeitem", { name: "format.ts" })).toBeVisible();
        await expect(folder).toHaveAttribute("aria-expanded", "true");
    },
};

/** A search by file name replaces the tree with the matching paths. */
export const Search: Story = {
    play: async ({ canvas }) => {
        await canvas.findByRole("treeitem", { name: "src" });
        await userEvent.type(canvas.getByRole("searchbox", { name: "Search files by name" }), "format");

        await expect(await canvas.findByRole("list", { name: "Search results" })).toBeVisible();
        await expect(canvas.getByRole("button", { name: /format\.ts/u })).toBeVisible();
    },
};

/** A browser, a phone: the files stay on the computer, and only the desktop app can show them. */
export const NotDesktop: Story = {
    beforeEach: () => {
        Reflect.deleteProperty(globalThis, "neoreNative");
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Open this chat in the desktop app")).toBeVisible();
        await expect(hostFiles).not.toHaveBeenCalled();
    },
};

/** The folder's own switch in the computer's window is off. */
export const SwitchedOff: Story = {
    parameters: { msw: { handlers: { lunora: fixtures({ ticket: { issued: false, reason: "switched_off" } }) } } },
    play: async ({ canvas }) => {
        await lunoraAnswered(api.acp.files.issueTicket);
        await expect(await canvas.findByText("The files view is off for this folder")).toBeVisible();
    },
};

/** The person said no to the first-time question on the computer. */
export const Declined: Story = {
    play: async ({ canvas }) => {
        hostFiles.mockRejectedValue(new Error("you declined showing files of this folder for this app run"));

        await expect(await canvas.findByText("Showing files was declined")).toBeVisible();
    },
};

/** The thread has no open session on the computer. */
export const SessionEnded: Story = {
    parameters: { msw: { handlers: { lunora: fixtures({ session: null }) } } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("This session has ended")).toBeVisible();
    },
};

/** The computer has not been seen for a day. */
export const Offline: Story = {
    parameters: { msw: { handlers: { lunora: fixtures({ device: { ...DEVICE, lastSeenAt: ago(DAY) } }) } } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("This computer is offline")).toBeVisible();
        await waitFor(async () => await expect(hostFiles).not.toHaveBeenCalled());
    },
};

/** The backend does not know the ticket procedure yet (not deployed): a refusal, never a crash. */
export const Refused: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(api.acp.functions.getHostSession, SESSION as never),
                    lunora(api.devices.functions.listDevices, [DEVICE] as never),
                    lunoraError(api.acp.files.issueTicket, "NOT_FOUND", "Procedure not found", 404),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("The computer did not show the files")).toBeVisible();
    },
};
