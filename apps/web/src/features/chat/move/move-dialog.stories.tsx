import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraHandlers, lunoraPending } from "@/storybook/lunora";
import { PHONE, pressable } from "@/storybook/play";

import MoveDialog from "./move-dialog";

const THREAD = "thread_move";
const TOKEN = "d".repeat(64);
const PLAN_CALL = "call_move_plan";

const counts = (fields: Record<string, number> = {}) => {
    return { changed: 0, deleted: 0, new: 0, ...fields };
};

const ROWS = [
    { change: "changed", fate: "copied", path: "src/features/orders/components/order-summary/order-summary-totals-row.tsx" },
    { change: "changed", fate: "copied", path: "src/orders/refunds.ts" },
    { change: "new", fate: "copied", path: "notes/scratch.md" },
    { change: "deleted", fate: "copied", path: "src/orders/generated-report.ts" },
    { change: "new", fate: "copied", path: "docs/كتاب-الطلبات.md" },
    { change: "new", fate: "stays", path: ".env.local", why: "secret" },
    { change: "changed", fate: "stays", path: "vendor/lib", why: "nested_repository" },
    { change: "new", fate: "stays", path: "dist", why: "ignored" },
    { change: "new", fate: "stays", path: "coverage", why: "ignored" },
];

const PLAN = {
    hooks: true,
    more: true,
    rows: ROWS,
    terminals: 2,
    token: TOKEN,
    totals: { copied: counts({ changed: 2, deleted: 1, new: 2 }), stays: counts({ changed: 1, new: 5 }) },
    unnamed: 1,
};

const MANY_ROWS = Array.from({ length: 14 }, (_, index) => {
    return { change: "changed", fate: "copied", path: `src/orders/module-${String(index)}.ts` };
});

const acknowledged = new Set<string>();
const sent = { moved: false };

type Answer = Record<string, unknown>;

const IDLE = { _id: "session_move", status: "idle" };

/** The backend's half of the move calls; a plan read answers `cleared` once it was acknowledged, as the backend's does. `after` is the session once Move was accepted. */
const moveFixtures = (options: { after?: Answer; apply?: Answer; plan: Answer | "pending"; start?: Answer }): LunoraFixture[] => [
    lunora(api.acp.functions.getHostSession, (() => (sent.moved && options.after !== undefined ? options.after : IDLE)) as never),
    lunora(api.acp.move.planHostMove, (options.start ?? { callId: PLAN_CALL }) as never),
    lunora(api.acp.move.applyHostMove, (() => {
        sent.moved = true;

        return options.apply ?? { started: true };
    }) as never),
    lunora(api.acp.move.acknowledgeMovePlan, ((args: { callId: string }) => {
        acknowledged.add(args.callId);

        return null;
    }) as never),
    options.plan === "pending"
        ? lunoraPending(api.acp.move.getMovePlan)
        : lunora(api.acp.move.getMovePlan, ((args: { callId: string }) => (acknowledged.has(args.callId) ? { state: "cleared" } : options.plan)) as never),
];

const handlers = (options: Parameters<typeof moveFixtures>[0]) => {
    return { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...moveFixtures(options)) } } };
};

const meta = {
    args: { onOpenChange: fn(), open: true, remoteAllowEnds: false, threadId: THREAD },
    beforeEach: () => {
        acknowledged.clear();
        sent.moved = false;
    },
    component: MoveDialog,
    parameters: { layout: "centered", ...handlers({ plan: { plan: PLAN, state: "ready" } }) },
    title: "Chat/Move to a worktree",
} satisfies Meta<typeof MoveDialog>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The computer is still reading the folder; Cancel works. */
export const Loading: Story = {
    parameters: handlers({ plan: "pending" }),
    play: async () => {
        await expect(await screen.findByText("Reading the folder on your computer…")).toBeVisible();
        await expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    },
};

/** What happens comes first, then what stays and matters, then the changes (the first 8), then the ignored items closed. */
export const List: Story = {
    args: { remoteAllowEnds: true },
    play: async () => {
        await expect(await screen.findByRole("list", { name: "What happens when this chat moves" })).toBeVisible();
        await expect(screen.getByRole("list", { name: "Changes carried over to the worktree" })).toBeVisible();
        await expect(screen.getAllByText("New")[0]).toBeVisible();
        await expect(screen.getByText("Your project folder stays as it is.")).toBeVisible();
        await expect(screen.getByText("The agent starts a new session with a summary of this chat.")).toBeVisible();
        await expect(screen.getByText(/can be allowed only on your computer/u)).toBeVisible();
        await expect(screen.getByText("2 running commands will stop.")).toBeVisible();
        await waitFor(() => expect(acknowledged.has(PLAN_CALL)).toBe(true));
        await expect(screen.getByRole("list", { name: "Changes carried over to the worktree" })).toBeVisible();
    },
};

/** The ignored items, opened. */
export const ListWithIgnored: Story = {
    play: async () => {
        await userEvent.click(await screen.findByRole("button", { name: /ignored items stay in the project folder/u }));
        await expect(await screen.findByText("coverage")).toBeVisible();
    },
};

/** More than 8 changes: the first 8, then "Show all". */
export const ManyChanges: Story = {
    parameters: handlers({
        plan: { plan: { ...PLAN, rows: MANY_ROWS, totals: { copied: counts({ changed: 14 }), stays: counts() }, unnamed: 0 }, state: "ready" },
    }),
    play: async () => {
        await userEvent.click(await screen.findByRole("button", { name: "Show all 14" }));
        await expect(screen.getByText("module-13.ts")).toBeVisible();
    },
};

/** On a phone the list is longer than the sheet, and the keys reach it. */
export const ManyChangesPhone: Story = {
    ...ManyChanges,
    ...PHONE,
    play: async (context) => {
        await ManyChanges.play?.(context);

        const list = screen.getByText("module-13.ts").closest<HTMLElement>("[data-slot=responsive-dialog-body]") as HTMLElement;

        (document.activeElement as HTMLElement | null)?.blur();

        for (let stop = 0; stop < 10 && document.activeElement !== list; stop += 1) {
            await userEvent.tab();
        }

        await expect(list).toHaveFocus();
    },
};

/** Nothing to copy. */
export const NoChanges: Story = {
    parameters: handlers({
        plan: { plan: { ...PLAN, hooks: false, rows: [], terminals: 0, totals: { copied: counts(), stays: counts() }, unnamed: 0 }, state: "ready" },
    }),
    play: async () => {
        await expect(await screen.findByText("The worktree starts from your last commit.")).toBeVisible();
    },
};

/** The folder cannot be moved from: the reason says what to do. */
export const Refused: Story = {
    parameters: handlers({ plan: { reason: "unsafe_state", state: "failed" } }),
    play: async () => {
        await expect(await screen.findByRole("alert")).toHaveTextContent("merge, rebase, cherry-pick");
    },
};

/** An earlier list of this chat is still open, and no move runs. */
export const EarlierListStillOpen: Story = {
    parameters: handlers({ plan: "pending", start: { reason: "moving" } }),
    play: async () => {
        await expect(await screen.findByRole("alert")).toHaveTextContent("earlier list of this chat");
        await expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    },
};

/** The list was read once and cleared. */
export const Expired: Story = {
    parameters: handlers({ plan: { state: "cleared" } }),
    play: async () => {
        await expect(await screen.findByRole("button", { name: "Read the list again" })).toBeVisible();
    },
};

/** The folder changed between the list and Move: one button reads the list again. */
export const ChangedSince: Story = {
    parameters: handlers({ apply: { reason: "changed_since" }, plan: { plan: PLAN, state: "ready" } }),
    play: async () => {
        await userEvent.click(await pressable(screen, "Move"));
        await expect(await screen.findByRole("button", { name: "Read the list again" })).toBeVisible();
    },
};

/** The move is accepted and the computer copies. */
export const Copying: Story = {
    parameters: handlers({ after: { ...IDLE, move: { state: "copying" } }, plan: { plan: PLAN, state: "ready" } }),
    play: async () => {
        await userEvent.click(await pressable(screen, "Move"));
        await expect(await screen.findByText(/Copying 5 changes to the new worktree/u)).toBeVisible();
        await expect(screen.getByText("You can close this. Closing it does not stop the move.")).toBeVisible();
    },
};

/** The worktree is made; the agent is starting in it. */
export const WaitingForTheAgent: Story = {
    parameters: handlers({ after: { ...IDLE, status: "starting", worktree: { state: "ready" } }, plan: { plan: PLAN, state: "ready" } }),
    play: async () => {
        await userEvent.click(await pressable(screen, "Move"));
        await expect(await screen.findByText("The worktree is ready. Waiting for the agent to start in the worktree…")).toBeVisible();
    },
};

/** The agent runs in the worktree. */
export const Done: Story = {
    parameters: handlers({ after: { ...IDLE, worktree: { state: "ready" } }, plan: { plan: PLAN, state: "ready" } }),
    play: async () => {
        await userEvent.click(await pressable(screen, "Move"));
        await expect(await screen.findByText("This chat now works in its own worktree.")).toBeVisible();
    },
};

/** The move ended without a switch: the reason, and the worktree it left. */
export const Failed: Story = {
    parameters: handlers({
        after: { ...IDLE, move: { branch: "neore/ab12cd34", reason: "no_room", state: "failed" } },
        plan: { plan: PLAN, state: "ready" },
    }),
    play: async () => {
        await userEvent.click(await pressable(screen, "Move"));

        const alert = await screen.findByRole("alert");

        await expect(alert).toHaveTextContent("could not move and stays in the project folder");
        await expect(alert).toHaveTextContent("not enough free disk space");
        await expect(alert).toHaveTextContent("neore/ab12cd34");
    },
};
