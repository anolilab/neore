import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";

import { ChatProvider } from "@/features/chat/core/context/chat-context";
import { chatFixtures, thread, THREAD_IDS, THREADS } from "@/storybook/fixtures/chat";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";

import OrganizationShare from "./organization-share";

const filed = (extra: Record<string, unknown> = {}) => thread({ ...THREADS.main, organizationId: "org_acme", ...extra } as never);

const withThread = (extra: Record<string, unknown>) =>
    ({ msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...chatFixtures({ thread: filed(extra) })) } }, persona: "org-member" }) as const;

const meta = {
    args: { isOwner: true, threadId: THREAD_IDS.main },
    component: OrganizationShare,
    decorators: [
        (Story) => (
            <ChatProvider jwtToken="storybook" threadId={THREAD_IDS.main}>
                <div className="bg-background text-foreground w-full max-w-[420px] p-4">
                    <Story />
                </div>
            </ChatProvider>
        ),
    ],
    parameters: withThread({}),
    title: "Chat/Share with organization",
} satisfies Meta<typeof OrganizationShare>;

export default meta;

type Story = StoryObj<typeof meta>;

const switchOf = async (canvas: Parameters<NonNullable<Story["play"]>>[0]["canvas"]) => await canvas.findByRole("switch", { name: /^Share with / });

/** The owner of a chat filed under the organization: the switch is off and can be turned on. */
export const Enabled: Story = {
    play: async ({ canvas }) => {
        // The section renders nothing until the chat has been read: wait for that read, as a slow runner can take longer than a find does.
        await lunoraAnswered(api.chat.functions.getThread);
        await expect(await switchOf(canvas)).not.toHaveAttribute("aria-disabled");
    },
};

/** Already shared: the switch is on, and stays usable whatever the chat's state (here it is locked). */
export const SharedAndLocked: Story = {
    parameters: withThread({ lockedAt: 1, orgSharedWith: "marker" }),
    play: async ({ canvas }) => {
        // The section renders nothing until the chat has been read: wait for that read, as a slow runner can take longer than a find does.
        await lunoraAnswered(api.chat.functions.getThread);
        const toggle = await switchOf(canvas);

        await expect(toggle).toHaveAttribute("aria-checked", "true");
        await expect(toggle).not.toHaveAttribute("aria-disabled");
    },
};

export const Locked: Story = {
    parameters: withThread({ lockedAt: 1 }),
    play: async ({ canvas }) => {
        // The section renders nothing until the chat has been read: wait for that read, as a slow runner can take longer than a find does.
        await lunoraAnswered(api.chat.functions.getThread);
        await expect(await switchOf(canvas)).toHaveAttribute("aria-disabled", "true");
        await expect(canvas.getByText("Remove the passcode to share this chat with your organization.")).toBeVisible();
    },
};

export const HostRun: Story = {
    parameters: withThread({ runner: "host" }),
    play: async ({ canvas }) => {
        // The section renders nothing until the chat has been read: wait for that read, as a slow runner can take longer than a find does.
        await lunoraAnswered(api.chat.functions.getThread);
        await expect(await canvas.findByText("A coding-agent chat runs on your computer and cannot be shared.")).toBeVisible();
    },
};

export const Temporary: Story = {
    parameters: withThread({ isTemporary: true }),
    play: async ({ canvas }) => {
        // The section renders nothing until the chat has been read: wait for that read, as a slow runner can take longer than a find does.
        await lunoraAnswered(api.chat.functions.getThread);
        await expect(await canvas.findByText("A temporary chat cannot be shared with your organization.")).toBeVisible();
    },
};

export const Stateless: Story = {
    parameters: withThread({ statelessMode: true }),
    play: async ({ canvas }) => {
        // The section renders nothing until the chat has been read: wait for that read, as a slow runner can take longer than a find does.
        await lunoraAnswered(api.chat.functions.getThread);
        await expect(await canvas.findByText("A stateless chat cannot be shared with your organization.")).toBeVisible();
    },
};

export const BeingDeleted: Story = {
    parameters: withThread({ deletingAt: 1 }),
    play: async ({ canvas }) => {
        // The section renders nothing until the chat has been read: wait for that read, as a slow runner can take longer than a find does.
        await lunoraAnswered(api.chat.functions.getThread);
        await expect(await canvas.findByText("A deleted chat cannot be shared with your organization.")).toBeVisible();
    },
};

export const NoOrganization: Story = {
    parameters: withThread({ organizationId: undefined }),
    play: async ({ canvas }) => {
        // The section renders nothing until the chat has been read: wait for that read, as a slow runner can take longer than a find does.
        await lunoraAnswered(api.chat.functions.getThread);
        await expect(await canvas.findByText("This chat is not filed under an organization.")).toBeVisible();
    },
};

/** Someone the chat is shared with has nothing to change, and no line. */
export const SharedWithMember: Story = {
    args: { isOwner: false },
    parameters: withThread({ orgSharedWith: "marker" }),
    play: async ({ canvas }) => {
        // The section renders nothing: wait for the thread to load, then check no switch ever appeared.
        await lunoraAnswered(api.chat.functions.getThread);
        await expect(canvas.queryByRole("switch")).toBeNull();
    },
};

/** The section on a 320 px screen: the reason wraps under the switch. */
export const Narrow: Story = {
    globals: { viewport: { isRotated: false, value: "narrow" } },
    parameters: {
        ...withThread({ lockedAt: 1 }),
        viewport: { options: { narrow: { name: "Narrow (320 px)", styles: { height: "640px", width: "320px" }, type: "mobile" } } },
    },
    play: async ({ canvas }) => {
        // The section renders nothing until the chat has been read: wait for that read, as a slow runner can take longer than a find does.
        await lunoraAnswered(api.chat.functions.getThread);
        await expect(await canvas.findByText("Remove the passcode to share this chat with your organization.")).toBeVisible();
    },
};
