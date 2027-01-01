import { loadLucideIconMap } from "@neore/ui/components/lucide-icon-loader";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";
import { animationsEnded } from "@/storybook/play";

import GroupHeader from "./group-header";
import type { BranchNode, CollectionSummary, ThreadGroup } from "./types";

const member = (threadId: string, title: string): BranchNode => {
    return { branchPoint: 0, branchType: "branch", children: [], createdAt: 0, depth: 0, status: "active", threadId, title };
};

const collectionGroup = (
    summary: Partial<CollectionSummary>,
    threads: BranchNode[] = [member("a", "Ship the release"), member("b", "Fix the build")],
): ThreadGroup => {
    return { collection: { archivedCount: 0, color: "blue", id: "c1", ...summary }, groupType: "threadCollection", threads, title: "Release" };
};

const meta = {
    args: {
        groupThreadIds: [],
        isCollapsed: false,
        isSelectionMode: false,
        onToggleCollapse: fn(),
        onToggleSelection: fn(),
        selectedThreadIds: new Set<string>(),
    },
    component: GroupHeader,
    decorators: [
        (Story) => (
            <div className="bg-background text-foreground w-72 p-3">
                <Story />
            </div>
        ),
    ],
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures()) } }, persona: "pro" },
    title: "Chat/Collection header",
} satisfies Meta<typeof GroupHeader>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A chat waits for the person: the header says so with its count, collapsed or not. */
export const NeedsYou: Story = {
    args: { group: collectionGroup({ status: "needsYou", waiting: 2 }), isCollapsed: true },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { expanded: false, name: /^Release\s*,\s*Needs you, 2 waiting\s*,\s*2$/u })).toBeVisible();
    },
};

export const Working: Story = {
    args: { group: collectionGroup({ status: "working", waiting: 0 }) },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: /^Release\s*,\s*Working\s*,\s*2$/u })).toBeVisible();
    },
};

export const Failed: Story = {
    args: { group: collectionGroup({ status: "failed", waiting: 0 }) },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: /^Release\s*,\s*Failed\s*,\s*2$/u })).toBeVisible();
    },
};

export const Unread: Story = {
    args: { group: collectionGroup({ status: "unread", waiting: 0 }) },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: /^Release\s*,\s*Unread\s*,\s*2$/u })).toBeVisible();
    },
};

/** Nothing to report: no mark. A pinned collection shows its pin. */
export const QuietAndPinned: Story = {
    args: { group: collectionGroup({ pinnedAt: 1, status: "idle", waiting: 0 }) },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: /^Release\s*,\s*2$/u })).toBeVisible();
    },
};

/** The stored copy holds no read state, so the header shows no status it could get wrong. */
export const StoredCopy: Story = {
    args: { group: collectionGroup({}) },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: /^Release\s*,\s*2$/u })).toBeVisible();
    },
};

/** Every member went to Archived: the header stays, so a thread can still be dropped on it. */
export const AllArchived: Story = {
    args: { group: collectionGroup({ archivedCount: 3, status: "none", waiting: 0 }, []) },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: /^Release\s*,\s*0/u })).toHaveTextContent("all archived");
    },
};

/** An icon in the collection's colour, in place of the dot. */
export const WithIcon: Story = {
    args: { group: collectionGroup({ icon: "rocket", status: "idle", waiting: 0 }) },
    play: async ({ canvas, canvasElement }) => {
        await expect(await canvas.findByRole("button", { name: /Release/ })).toBeVisible();
        // The icons are one chunk, loaded with `import()` on the first one shown, and a cold or loaded runner can take longer than `waitFor`'s 1s
        // to serve it. The dot stands in until then; the icon follows in the next render.
        await loadLucideIconMap();
        await waitFor(() => expect(canvasElement.querySelector("svg.lucide-rocket")).not.toBeNull());
    },
};

/** The actions: name and icon, colour, pin, Snooze all, Archive all and Delete collection (the chats stay). */
export const ActionsMenu: Story = {
    args: { group: collectionGroup({ status: "idle", waiting: 0 }) },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Actions for collection Release" }));

        const popup = await within(document.body).findByRole("menu");
        const menu = within(popup);

        // The menu fades in with a CSS animation on the popup, above its items: they are visible once it has ended, which a loaded runner can hold back.
        await animationsEnded(popup);
        await expect(await menu.findByRole("menuitem", { name: "Name and icon" })).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: "Archive all" })).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: "Delete collection" })).toBeVisible();
        // Nothing is snoozed, so there is nothing to bring back.
        await expect(menu.queryByRole("menuitem", { name: "Unsnooze all" })).not.toBeInTheDocument();
    },
};

/** A snoozed chat in the collection adds "Unsnooze all", the way back from "Snooze until I wake them". */
export const SnoozedChats: Story = {
    args: { group: collectionGroup({ status: "idle", waiting: 0 }, [{ ...member("a", "Ship the release"), snoozedUntil: 8_640_000_000_000_000 }]) },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Actions for collection Release" }));

        const popup = await within(document.body).findByRole("menu");

        await animationsEnded(popup);
        await expect(await within(popup).findByRole("menuitem", { name: "Unsnooze all" })).toBeVisible();
    },
};
