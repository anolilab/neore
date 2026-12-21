import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";
import { pressable } from "@/storybook/play";

import RestoreFilesDialog from "./restore-files-dialog";
import type { PlanRow } from "./restore-plan";

const THREAD = "thread_restore";
const TOKEN = "c".repeat(64);
const PLAN_CALL = "call_plan";
const APPLY_CALL = "call_apply";

const row = (path: string, flags: Partial<PlanRow> = {}): PlanRow => {
    return { conflict: false, edited: false, op: "restore", path, ...flags };
};

const ROWS: PlanRow[] = [
    row("src/orders/totals.ts"),
    row("src/orders/refunds.ts", { edited: true }),
    row("notes/scratch.md", { conflict: true }),
    row("src/orders/generated-report.ts", { op: "delete" }),
    row("docs/كتاب-الطلبات.md", { op: "recreate" }),
];

/** The dry run's call is read until it is acknowledged, and reads `cleared` after: as the backend's does. */
const acknowledged = new Set<string>();

type Answer = Record<string, unknown>;

/**
 * The backend's half of the restore calls. `plan` is what the dry run reads as, `apply` what the apply reads as; `start`
 * is what a call answers when it is queued (a refusal has a reason and no call id).
 */
const restoreFixtures = (options: { apply?: Answer; plan: Answer; start?: { reason: string; sent: false } }): LunoraFixture[] => [
    lunora(api.acp.checkpoints.planHostRestore, (options.start ?? { callId: PLAN_CALL, sent: true }) as never),
    lunora(api.acp.checkpoints.applyHostRestore, { callId: APPLY_CALL, sent: true } as never),
    lunora(api.acp.checkpoints.acknowledgeRestorePlan, (args: { callId: string }) => {
        acknowledged.add(args.callId);

        return null as never;
    }),
    lunora(api.acp.checkpoints.getRestorePlan, ((args: { callId: string }) => {
        if (args.callId === APPLY_CALL) {
            return options.apply ?? { state: "running" };
        }

        return acknowledged.has(args.callId) ? { state: "cleared" } : options.plan;
    }) as never),
];

const meta = {
    // Each story starts with no list acknowledged.
    beforeEach: () => {
        acknowledged.clear();
    },
    args: { messageId: "message_1", onOpenChange: fn(), open: true, threadId: THREAD },
    component: RestoreFilesDialog,
    parameters: {
        layout: "centered",
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...restoreFixtures({ plan: { paths: ROWS, state: "planned", token: TOKEN } })) } },
    },
    title: "Chat/Restore files",
} satisfies Meta<typeof RestoreFilesDialog>;

export default meta;

type Story = StoryObj<typeof meta>;

const dialog = () => screen.findByRole("dialog");

/** The list of what would change: edited and conflicting rows start unticked, the notices come before the buttons. */
export const List: Story = {
    play: async () => {
        await dialog();
        await lunoraAnswered(api.acp.checkpoints.getRestorePlan);
        await expect(await screen.findByRole("list", { name: "Files that would change" })).toBeVisible();
        await expect(screen.getByRole("checkbox", { name: "src/orders/totals.ts" })).toBeChecked();
        await expect(screen.getByRole("checkbox", { name: "src/orders/refunds.ts" })).not.toBeChecked();
        await expect(screen.getByRole("checkbox", { name: "notes/scratch.md" })).not.toBeChecked();
        await expect(screen.getByText("3 of 5 selected")).toBeVisible();
        await expect(screen.getByText(/Commands the agent ran are not undone/u)).toBeVisible();
        await expect(screen.getByText(/The agent still remembers the whole conversation/u)).toBeVisible();
        // The acknowledgement cleared the list on the backend; the list stays on screen.
        await waitFor(() => expect(acknowledged.has(PLAN_CALL)).toBe(true));
        await expect(screen.getAllByRole("checkbox")).toHaveLength(5);
    },
};

/** Ticking an edited row, then restoring: the result is the fixed phrase with its counts. */
export const Restored: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...restoreFixtures({
                        apply: { counts: { restored: 3, skipped: 0 }, phrase: "restored", state: "done" },
                        plan: { paths: ROWS, state: "planned", token: TOKEN },
                    }),
                ),
            },
        },
    },
    play: async () => {
        await screen.findByRole("list", { name: "Files that would change" });
        await userEvent.click(screen.getByRole("checkbox", { name: "src/orders/refunds.ts" }));
        await userEvent.click(await pressable(screen, "Restore files"));
        await expect(await screen.findByText("Files restored to before this message")).toBeVisible();
        await expect(screen.getByText("3 files restored")).toBeVisible();
    },
};

/** Part of the files could not be put back: the counts say how many were left as they were. */
export const PartlyRestored: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...restoreFixtures({
                        apply: { counts: { restored: 2, skipped: 1 }, phrase: "partly_restored", state: "done" },
                        plan: { paths: ROWS, state: "planned", token: TOKEN },
                    }),
                ),
            },
        },
    },
    play: async () => {
        await screen.findByRole("list", { name: "Files that would change" });
        await userEvent.click(await pressable(screen, "Restore files"));
        await expect(await screen.findByText("Files partly restored to before this message")).toBeVisible();
        await expect(screen.getByText("2 files restored, 1 file skipped")).toBeVisible();
    },
};

/** The folder moved on between the list and the restore: nothing was put back, and the person can check again. */
export const FolderChanged: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...restoreFixtures({ apply: { phrase: "folder_changed", state: "refused" }, plan: { paths: ROWS, state: "planned", token: TOKEN } }),
                ),
            },
        },
    },
    play: async () => {
        await screen.findByRole("list", { name: "Files that would change" });
        await userEvent.click(await pressable(screen, "Restore files"));
        await expect(await screen.findByRole("alert")).toHaveTextContent("The folder changed since the list was made. Check again.");
        await expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    },
};

/** Another session of the folder is running on the computer. */
export const SessionRunning: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...restoreFixtures({ plan: { phrase: "session_running", state: "refused" } })) } },
    },
    play: async () => {
        await expect(await screen.findByRole("alert")).toHaveTextContent("Another session of this folder is running. Stop it, then try again.");
    },
};

/** More files than the list holds. */
export const TooManyFiles: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...restoreFixtures({ plan: { phrase: "too_many", state: "refused" } })) } },
    },
    play: async () => {
        await expect(await screen.findByRole("alert")).toHaveTextContent("Too many files changed to list here (more than 200).");
    },
};

/** The restore could not be queued: a turn is running on the chat. */
export const NotStarted: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...restoreFixtures({ plan: {}, start: { reason: "busy", sent: false } })) } },
    },
    play: async () => {
        await expect(await screen.findByRole("alert")).toHaveTextContent("A turn, a commit or another restore is running on this chat.");
    },
};

/** An earlier restore was interrupted: the dry run answers with that phrase, and it is finished on the computer. */
export const Interrupted: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...restoreFixtures({ plan: { phrase: "interrupted", state: "refused" } })) } },
    },
    play: async () => {
        await expect(await screen.findByRole("alert")).toHaveTextContent("Finish this on your computer");
        await expect(screen.queryByRole("checkbox")).toBeNull();
        await expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    },
};
