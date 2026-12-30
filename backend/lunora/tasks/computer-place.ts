/**
 * The computer a task's coding agent works on: whether a run can go there now, why not, and what the agent is told. Reads only; what a run writes is
 * `tasks/computer.ts`. Rules and reasoning: `docs/agents/unattended-runs.md`.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { namesCommand, ORIGINS, originTurnsOn } from "../acp/lib/origin";
import { offerOf } from "../acp/lib/start";
import type { RunCounts } from "../acp/validators";
import type { StandingCtx } from "../auth/lib/caller-session";
import { callerSignInStanding } from "../auth/lib/caller-session";
import { hasOpenCallRoom } from "../devices/lib/acp-call";
import { folderFactsOf, isDeviceOnline, isUnattendedCapable, unattendedSwitchOf, worktreeRefusalOf } from "../devices/lib/state";
import type { RunOutcome } from "../triggers/failure-streak";
import type { TaskSkipReason } from "./logic";
import type { TaskComputerAgent } from "./validators";

/** How long a slot waits for a computer that is off, or has three runs at work, and how long the prompt then has to leave there. One that did not is not made up for. */
export const COMPUTER_WAIT_MS = 15 * 60_000;

/** How often the wait looks again. */
export const COMPUTER_LOOK_MS = 60_000;

/** As many runs as leave on one computer in {@link DAY_MS}. The computer counts them itself (`MAX_A_DAY` in `unattended/runs.rs`) and has the last word. */
export const MAX_COMPUTER_RUNS_A_DAY = 24;

const DAY_MS = 24 * 60 * 60_000;

/** Rounds of a person's read to count those of one computer among them. */
const ROUNDS_READ = 200;

/** From this many places left for worktrees on, the person is told. */
const FEW_PLACES = 2;

export type ComputerSkipReason = Extract<TaskSkipReason, `computer_${string}`>;

/** What keeps a run from its computer for now, and may pass within the wait. */
export type ComputerWaitReason = "computer_busy" | "computer_offline";

const ASK_THERE = "in the Neore window on that computer, under Coding agents";

const CLEAN_UP = "Open the chats of this task's runs and commit or discard what they changed, or delete the ones you do not need";

/** Each reason, as the person reads it, and how it counts toward the pause of the schedule (`schedule-pause.ts`): only what they alone can cure does. */
export const COMPUTER_SKIPS: Readonly<Record<ComputerSkipReason, { outcome: RunOutcome; text: string }>> = {
    computer_busy: { outcome: "transient", text: "Three runs were at work on the computer, and it takes no more at once." },
    computer_day_full: {
        outcome: "transient",
        text: `${String(MAX_COMPUTER_RUNS_A_DAY)} runs have started on this computer within 24 hours, and it takes no more.`,
    },
    computer_late: { outcome: "transient", text: "The computer could not give the agent its instructions within 15 minutes." },
    computer_limited: {
        outcome: "user-fixable",
        text: "The computer may only be used in some projects. Let it be used everywhere in its settings under Devices, or choose another computer.",
    },
    computer_no_room: { outcome: "transient", text: `The folder has no room for another worktree. ${CLEAN_UP}.` },
    computer_not_approved: {
        outcome: "user-fixable",
        text: `The agent is not approved for this folder any more. Approve it ${ASK_THERE}.`,
    },
    computer_offline: { outcome: "transient", text: "The computer was off or not connected for 15 minutes." },
    computer_outdated: { outcome: "user-fixable", text: "The Neore app on the computer is too old for this. Update it there." },
    computer_removed: { outcome: "permanent", text: "The computer was removed from your account. Choose another one for this task." },
    computer_switch_off: {
        outcome: "user-fixable",
        text: `“May be started without me” is switched off for this agent and folder. Turn it on ${ASK_THERE}.`,
    },
    computer_worktrees_off: { outcome: "user-fixable", text: `Worktrees are off for this folder. Turn them on ${ASK_THERE}.` },
};

type Place = Pick<TaskComputerAgent, "agentKey" | "folderId">;

/** Why this agent cannot be started in this folder of this computer, whatever the time: what the person has to change there or here first. */
export const placeRefusal = (device: Doc<"devices"> | null, place: Place): ComputerSkipReason | undefined => {
    if (!device?.encryptedSecret) {
        return "computer_removed";
    }

    if (!isUnattendedCapable(device)) {
        return "computer_outdated";
    }

    if (offerOf(device, place.agentKey, place.folderId) === undefined) {
        return "computer_not_approved";
    }

    // A chat of such a task is in no project.
    if (device.projectIds !== undefined) {
        return "computer_limited";
    }

    const worktrees = worktreeRefusalOf(device, place.folderId);

    if (worktrees !== undefined) {
        return worktrees === "worktrees_off" ? "computer_worktrees_off" : "computer_outdated";
    }

    return unattendedSwitchOf(device, place) === undefined ? "computer_switch_off" : undefined;
};

/** How many runs of a person's tasks went to one computer within the last day. More rounds than are read do not count: the computer refuses what is too much. */
const runsOfDay = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string, deviceId: Id<"devices">): Promise<number> => {
    const rounds = await ctx.db
        .query("taskRuns")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .order("desc")
        .take(ROUNDS_READ);

    return rounds.filter(
        ({ computer, startedAt, status }) =>
            computer?.deviceId === deviceId && computer.streamId !== undefined && status !== "skipped" && startedAt > ctx.now - DAY_MS,
    ).length;
};

/**
 * Whether a run can go to its computer now. `wait`: what stands in the way may pass by itself. From the primary, as every start: a replica can still show a switch
 * on that is off.
 */
export const judgePlace = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    userId: string,
    agent: TaskComputerAgent,
): Promise<"free" | { skip: ComputerSkipReason } | { wait: ComputerWaitReason }> => {
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: agent.deviceId, userId } });
    const refused = placeRefusal(device, agent);

    if (device === null || refused !== undefined) {
        return { skip: refused ?? "computer_removed" };
    }

    if (folderFactsOf(device, agent.folderId).worktreesLeft === 0) {
        return { skip: "computer_no_room" };
    }

    if ((await runsOfDay(ctx, userId, device._id)) >= MAX_COMPUTER_RUNS_A_DAY) {
        return { skip: "computer_day_full" };
    }

    if (!isDeviceOnline(device, ctx.now)) {
        return { wait: "computer_offline" };
    }

    const isFull =
        (await originTurnsOn(ctx, "unattended", userId, device._id)) >= ORIGINS.unattended.maxTurns ||
        // The start and the message: both or none.
        !(await hasOpenCallRoom(ctx, device._id, "acp_start", ctx.now, 2));

    return isFull ? { wait: "computer_busy" } : "free";
};

/** The person's choice with what the computer calls it, or a refusal in words. A computer that is off can be chosen; one that could not take a run at all cannot. */
export const resolveComputerAgent = async (
    ctx: Pick<QueryCtx, "db">,
    userId: string,
    { agentKey, deviceId, folderId }: { agentKey: string; deviceId: string; folderId: string },
): Promise<TaskComputerAgent> => {
    const id = ctx.db.normalizeId("devices", deviceId);
    const device = id === null ? null : await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: id, userId } });
    const refused = placeRefusal(device, { agentKey, folderId });
    const offer = offerOf(device, agentKey, folderId);

    if (device === null || offer === undefined || refused !== undefined) {
        throw new LunoraError("BAD_REQUEST", COMPUTER_SKIPS[refused ?? "computer_removed"].text);
    }

    return { agentKey, agentLabel: offer.agentLabel, deviceId: device._id, deviceName: device.name, folderId, folderLabel: offer.folderLabel };
};

export const OWN_SIGN_IN_ONLY =
    "A task for an agent on your computer can only be created, changed or started by you yourself, signed in to the Neore app. An API key, an agent or an admin acting as you cannot.";

/** Such a task starts a program on the person's computer: nobody else sets one up, changes one or starts one, whatever else their sign-in may do. */
export const requireOwnSignIn = async (ctx: StandingCtx): Promise<void> => {
    if ((await callerSignInStanding(ctx)) !== "own") {
        throw new LunoraError("FORBIDDEN", OWN_SIGN_IN_ONLY);
    }
};

/**
 * What the agent gets. The chat goes without the project's own settings, so the files of instructions are not loaded and it is told to read them. The words of the
 * task stand in the JSON, so none of them is at the start of a line the agent could take for a command of its own.
 */
export const buildComputerPrompt = ({ instructions, successCriteria, title }: { instructions: string; successCriteria?: string; title: string }): string =>
    [
        "You are working on a task that was started while the person is away. You work in a worktree of your own, in a new chat that knows nothing of earlier runs.",
        "Whatever you have to ask permission for waits for the person, and the run is stopped when nobody answers within 30 minutes. So do as much as you can without it, and leave out what is not needed.",
        "If the folder has a CLAUDE.md or an AGENTS.md, read it first: it was not loaded for you.",
        `TASK:\n${JSON.stringify({ instructions, successCriteria: successCriteria ?? null, title }, null, 2)}`,
        "End with a short summary: what you changed, what you checked and how, and what is left for the person to do.",
    ].join("\n\n");

/** Refuses instructions that name a command or a skill of the agent: those can allow tools in advance, and the computer would refuse each run. */
export const refuseCommandNames = (agent: TaskComputerAgent, input: { instructions: string; successCriteria?: string; title: string }): void => {
    if ([input.title, input.instructions, input.successCriteria ?? "", buildComputerPrompt(input)].some((text) => namesCommand(text, agent.agentKey))) {
        throw new LunoraError(
            "BAD_REQUEST",
            "The instructions name a slash command or a skill. Those can allow tools in advance, so a run that nobody is there for must not use one. Say in words what the agent should do.",
        );
    }
};

/** Says that the folder is almost out of places for worktrees, before a run is skipped for it. */
const placesText = (placesLeft: number | undefined): string | undefined => {
    if (placesLeft === undefined || placesLeft > FEW_PLACES) {
        return undefined;
    }

    const more = placesLeft === 1 ? "1 more run" : `${String(placesLeft)} more runs`;

    return `The folder has ${placesLeft === 0 ? "no room for another run" : `room for ${more}`}. ${CLEAN_UP}.`;
};

/** What the notice of a finished run says, from the computer's own count. Never a name of a file: those stay there. */
export const finishedText = (counts: RunCounts | undefined): string => {
    // Its worktree goes right after it, where the person changed nothing there themselves: no place is taken.
    if (counts === undefined || counts.changed === 0) {
        return "Finished. Nothing was changed by your rules.";
    }

    const { changed, placesLeft, runLater } = counts;
    const files = changed === 1 ? "1 file" : `${String(changed)} files`;
    const runs = runLater === 1 ? "runs" : "run";
    const later = runLater > 0 ? `, ${String(runLater)} of them ${runs} later` : "";
    const done = `Finished. Changed ${files} by your rule${later}. Look at the changes in the chat before you build or run anything there. You can commit them or open a pull request there too.`;

    return [done, placesText(placesLeft)].filter(Boolean).join(" ");
};
