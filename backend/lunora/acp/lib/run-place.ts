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
import {
    folderFactsOf,
    isDeviceOnline,
    isUnattendedCapable,
    isWebhookRunCapable,
    othersSwitchOf,
    unattendedSwitchOf,
    worktreeRefusalOf,
} from "../../devices/lib/state";
import type { PlaceRefusal } from "../../devices/validators";
import type { RunOutcome } from "../../triggers/failure-streak";
import { MAX_SEND_CHARS } from "./constants";
import { isCodexHeldBack, ORIGINS, originTurnsOn, saysUnreached } from "./origin";
import {
    AGENTS_PLACE,
    bringsOthersText,
    FOLDERS_PLACE,
    MAX_OTHERS_RUNS_A_DAY,
    MAX_OTHERS_TURNS,
    MAX_RUNS_A_DAY,
    PLACES_KEPT_FROM_OTHERS,
    RUN_WAIT_MINUTES,
    SWITCH_NAME,
} from "./run-facts";
import { sessionOfThread } from "./sessions";
import { offerOf } from "./start";

/** How long a run waits for a computer that is off, or has as many at work as it takes, and how long the prompt then has to leave there. It is not made up for. */
export const RUN_WAIT_MS = RUN_WAIT_MINUTES * 60_000;

/** How often the wait looks again. */
export const RUN_LOOK_MS = 60_000;

const DAY_MS = 24 * 60 * 60_000;

/** Turns of a person read to count the runs of one computer among them. */
const TURNS_READ = 200;

/** What the signed call holds beside the text: ids alone. */
const CALL_ROOM_BYTES = 1024;

/** Whether a send takes this text and the signed call does: that one counts it as it is written there, where a letter can be three bytes and a line end two. */
export const fitsRunCall = (text: string): boolean =>
    text.length <= MAX_SEND_CHARS && utf8Length(JSON.stringify(text)) <= MAX_DEVICE_INPUT_BYTES - CALL_ROOM_BYTES;

/** Why a run does not go to its computer: the place takes none ({@link placeRefusal}), or not at this time. */
export type RunRefusal = PlaceRefusal | "busy" | "day_full" | "late" | "no_room" | "offline";

/** Those that may pass within {@link RUN_WAIT_MS}. */
export type RunWait = Extract<RunRefusal, "busy" | "offline">;

const THERE = "in the Neore window on that computer, under";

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
    no_room: { outcome: "transient", text: `The folder has no room for another run. ${CLEAN_UP}` },
    not_approved: { outcome: "user-fixable", text: `The agent is not approved for this folder any more. Approve it ${THERE} ${AGENTS_PLACE}.` },
    offline: { outcome: "transient", text: `The computer was off or not connected for ${String(RUN_WAIT_MINUTES)} minutes.` },
    outdated: { outcome: "user-fixable", text: "The Neore app on the computer is too old for this. Update it there." },
    removed: { outcome: "permanent", text: "The computer was removed from your account. Choose another one." },
    switch_off: {
        outcome: "user-fixable",
        text: `“${SWITCH_NAME}” is switched off for this agent and folder. Turn it on ${THERE} ${AGENTS_PLACE}.`,
    },
    worktrees_off: { outcome: "user-fixable", text: `Worktrees are off for this folder. Turn them on ${THERE} ${FOLDERS_PLACE}.` },
};

/** Why this agent cannot be started in this folder of this computer, whatever the time: what the person has to change there or here first. */
export const placeRefusal = (device: Doc<"devices"> | null, place: AgentPlace): PlaceRefusal | undefined => {
    if (!device?.encryptedSecret) {
        return "removed";
    }

    if (!isUnattendedCapable(device)) {
        return "outdated";
    }

    if (offerOf(device, place.agentKey, place.folderId) === undefined) {
        return "not_approved";
    }

    if (isCodexHeldBack(device, place)) {
        return "outdated";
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

/** The same for what brings text others wrote: the computer has to hold it apart, and the person has to have switched it on apart. */
export const othersPlaceRefusal = (device: Doc<"devices"> | null, place: AgentPlace): PlaceRefusal | "others_off" | undefined => {
    const refused = placeRefusal(device, place);

    if (refused !== undefined || device === null) {
        return refused;
    }

    if (!isWebhookRunCapable(device)) {
        return "outdated";
    }

    return othersSwitchOf(device, place) === undefined ? "others_off" : undefined;
};

/** How many runs, whatever started them, left on one computer within the last day. More turns than are read do not count: the computer refuses what is too much. */
const runsOfDay = async (
    ctx: Pick<QueryCtx, "db" | "now">,
    userId: string,
    deviceId: Id<"devices">,
    { isMeant = () => true, withUnreached = false }: { isMeant?: (source: string | undefined) => boolean; withUnreached?: boolean } = {},
): Promise<number> => {
    const { page } = await ctx.db.persistentStreams.findMany({ limit: TURNS_READ, orderBy: [{ _creationTime: "desc" }], where: { producer: "host", userId } });
    const runs = page.filter(
        ({ _creationTime, hostKeyFailure, hostOrigin }) =>
            hostOrigin?.kind === "unattended" &&
            isMeant(hostOrigin.source) &&
            _creationTime > ctx.now - DAY_MS &&
            (withUnreached || !saysUnreached(hostKeyFailure?.code)),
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

/** The same for a run that brings text others wrote, which has a part of the day and of the turns: the rest stays the person's own. */
export const judgeOthersPlace = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    userId: string,
    at: AgentPlace & { deviceId: Id<"devices"> },
): Promise<"free" | { skip: RunRefusal | "others_off" } | { wait: RunWait }> => {
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: at.deviceId, userId } });
    const refused = othersPlaceRefusal(device, at);

    if (device === null || refused !== undefined) {
        return { skip: refused ?? "removed" };
    }

    if ((folderFactsOf(device, at.folderId).worktreesLeft ?? Infinity) <= PLACES_KEPT_FROM_OTHERS) {
        return { skip: "no_room" };
    }

    // Those the computer left out count here: each was charged, and a sender must not go on past the 8.
    if ((await runsOfDay(ctx, userId, at.deviceId, { isMeant: bringsOthersText, withUnreached: true })) >= MAX_OTHERS_RUNS_A_DAY) {
        return { skip: "day_full" };
    }

    const standing = await judgePlace(ctx, userId, at);

    if (standing !== "free") {
        return standing;
    }

    return (await originTurnsOn(ctx, "unattended", userId, at.deviceId, ({ source }) => bringsOthersText(source))) >= MAX_OTHERS_TURNS
        ? { wait: "busy" }
        : "free";
};
