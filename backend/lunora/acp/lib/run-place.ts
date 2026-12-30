/**
 * Where a run nobody is there for goes: whether an agent can be started in a folder of a computer now, and why not. For whatever starts one; reads only. Rules and
 * reasoning: `docs/agents/unattended-runs.md`.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { hasOpenCallRoom } from "../../devices/lib/acp-call";
import { MAX_DEVICE_INPUT_BYTES } from "../../devices/lib/constants";
import { utf8Length } from "../../devices/lib/signing";
import type { AgentPlace } from "../../devices/lib/state";
import { folderFactsOf, isDeviceOnline, isUnattendedCapable, unattendedSwitchOf, worktreeRefusalOf } from "../../devices/lib/state";
import type { RunOutcome } from "../../triggers/failure-streak";
import { ORIGINS, originTurnsOn, saysUnreached } from "./origin";
import { sessionOfThread } from "./sessions";
import { offerOf } from "./start";

const RUN_WAIT_MINUTES = 15;

/** How long a run waits for a computer that is off, or has as many at work as it takes, and how long the prompt then has to leave there. It is not made up for. */
export const RUN_WAIT_MS = RUN_WAIT_MINUTES * 60_000;

/** How often the wait looks again. */
export const RUN_LOOK_MS = 60_000;

/** As many runs as leave on one computer in {@link DAY_MS}. The computer counts them itself (`MAX_A_DAY` in `unattended/runs.rs`) and has the last word. */
export const MAX_RUNS_A_DAY = 24;

const DAY_MS = 24 * 60 * 60_000;

/** Turns of a person read to count the runs of one computer among them. */
const TURNS_READ = 200;

/** What the signed call holds beside the text: ids alone. */
const CALL_ROOM_BYTES = 1024;

/** Whether the signed call takes this text: counted as it is written there, where a letter can be three bytes and a line end two. */
export const fitsRunCall = (text: string): boolean => utf8Length(JSON.stringify(text)) <= MAX_DEVICE_INPUT_BYTES - CALL_ROOM_BYTES;

/** Why a run does not go to its computer. */
export type RunRefusal =
    | "busy"
    | "day_full"
    | "late"
    | "limited"
    | "no_room"
    | "not_approved"
    | "offline"
    | "outdated"
    | "removed"
    | "switch_off"
    | "worktrees_off";

/** Those that may pass within {@link RUN_WAIT_MS}. */
export type RunWait = Extract<RunRefusal, "busy" | "offline">;

const ASK_THERE = "in the Neore window on that computer, under Coding agents";

/** What makes room for another worktree, in one sentence. */
export const CLEAN_UP = "Open the chats of these runs and commit or discard what they changed, or delete the ones you do not need.";

/** Each, as the person reads it, and how it counts toward the pause of what starts the runs: only what they alone can cure does. */
export const RUN_REFUSALS: Readonly<Record<RunRefusal, { outcome: RunOutcome; text: string }>> = {
    busy: {
        outcome: "transient",
        text: `${String(ORIGINS.unattended.maxTurns)} runs were at work on the computer, and it takes no more at once.`,
    },
    day_full: { outcome: "transient", text: `${String(MAX_RUNS_A_DAY)} runs have started on this computer within 24 hours, and it takes no more.` },
    late: { outcome: "transient", text: `The computer could not give the agent its instructions within ${String(RUN_WAIT_MINUTES)} minutes.` },
    limited: {
        outcome: "user-fixable",
        text: "The computer may only be used in some projects. Let it be used everywhere in its settings under Devices, or choose another computer.",
    },
    no_room: { outcome: "transient", text: `The folder has no room for another worktree. ${CLEAN_UP}` },
    not_approved: { outcome: "user-fixable", text: `The agent is not approved for this folder any more. Approve it ${ASK_THERE}.` },
    offline: { outcome: "transient", text: `The computer was off or not connected for ${String(RUN_WAIT_MINUTES)} minutes.` },
    outdated: { outcome: "user-fixable", text: "The Neore app on the computer is too old for this. Update it there." },
    removed: { outcome: "permanent", text: "The computer was removed from your account. Choose another one." },
    switch_off: {
        outcome: "user-fixable",
        text: `“May be started without me” is switched off for this agent and folder. Turn it on ${ASK_THERE}.`,
    },
    worktrees_off: { outcome: "user-fixable", text: `Worktrees are off for this folder. Turn them on ${ASK_THERE}.` },
};

/** Why this agent cannot be started in this folder of this computer, whatever the time: what the person has to change there or here first. */
export const placeRefusal = (device: Doc<"devices"> | null, place: AgentPlace): RunRefusal | undefined => {
    if (!device?.encryptedSecret) {
        return "removed";
    }

    if (!isUnattendedCapable(device)) {
        return "outdated";
    }

    if (offerOf(device, place.agentKey, place.folderId) === undefined) {
        return "not_approved";
    }

    // A chat of a run is in no project.
    if (device.projectIds !== undefined) {
        return "limited";
    }

    const worktrees = worktreeRefusalOf(device, place.folderId);

    if (worktrees !== undefined) {
        return worktrees === "worktrees_off" ? "worktrees_off" : "outdated";
    }

    return unattendedSwitchOf(device, place) === undefined ? "switch_off" : undefined;
};

/** How many runs, whatever started them, left on one computer within the last day. More turns than are read do not count: the computer refuses what is too much. */
const runsOfDay = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string, deviceId: Id<"devices">): Promise<number> => {
    const { page } = await ctx.db.persistentStreams.findMany({ limit: TURNS_READ, orderBy: [{ _creationTime: "desc" }], where: { producer: "host", userId } });
    const runs = page.filter(
        ({ _creationTime, hostKeyFailure, hostOrigin }) =>
            hostOrigin?.kind === "unattended" && _creationTime > ctx.now - DAY_MS && !saysUnreached(hostKeyFailure?.code),
    );
    const sessions = await Promise.all(runs.map(async ({ threadId }) => await sessionOfThread(ctx, threadId as Id<"threads">)));

    return sessions.filter((session) => session?.deviceId === deviceId).length;
};

/**
 * Whether a run can go to its computer now. `wait`: what stands in the way may pass by itself. From the primary, as every start: a replica can still show a switch
 * on that is off.
 */
export const judgePlace = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    userId: string,
    { deviceId, ...place }: AgentPlace & { deviceId: Id<"devices"> },
): Promise<"free" | { skip: RunRefusal } | { wait: RunWait }> => {
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: deviceId, userId } });
    const refused = placeRefusal(device, place);

    if (device === null || refused !== undefined) {
        return { skip: refused ?? "removed" };
    }

    if (folderFactsOf(device, place.folderId).worktreesLeft === 0) {
        return { skip: "no_room" };
    }

    if ((await runsOfDay(ctx, userId, device._id)) >= MAX_RUNS_A_DAY) {
        return { skip: "day_full" };
    }

    if (!isDeviceOnline(device, ctx.now)) {
        return { wait: "offline" };
    }

    const isFull =
        (await originTurnsOn(ctx, "unattended", userId, device._id)) >= ORIGINS.unattended.maxTurns ||
        // The start and the message: both or none.
        !(await hasOpenCallRoom(ctx, device._id, "acp_start", ctx.now, 2));

    return isFull ? { wait: "busy" } : "free";
};
