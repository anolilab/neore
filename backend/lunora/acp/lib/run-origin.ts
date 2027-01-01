/**
 * A run nobody is there for, as the turns on a computer know it: whose it is, and who is told how it ended. What differs between the sources is said in {@link SOURCES}
 * alone, so a new one does not compile until it is. The owners are loaded only for a turn of theirs, as `finish.ts#settleWorkerRun` loads its own.
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import type { AgentPlace } from "../../devices/lib/state";
import { cutText } from "../../lib/cut-text";
import type { RunOutcome } from "../../triggers/failure-streak";
import type { PromptOrigin, RunCounts, RunSource } from "../validators";
import type { RunRefusal } from "./run-place";

type Stream = Doc<"persistentStreams">;

/** How the turn of a run ended. */
export type RunEnd = {
    /** What the computer counted in its own record of the run. */
    counts?: RunCounts;
    /** The agent never had the prompt, for certain. */
    neverSent?: boolean;
    /** What the agent said. */
    text: string;
} & (
    | { kind: "done" }
    /** The computer took the run and left it out: its agent never heard of it. */
    | { kind: "left_out"; reason: RunRefusal }
    /** In words for the person, and how it counts toward the pause of what started it. */
    | { code: string; kind: "failed"; message: string; outcome: RunOutcome }
    /** Somebody pressed Stop, or the chat is gone. */
    | { kind: "stopped" }
);

interface RunOwner {
    /** Whether the run can still go on once it was told as over: nothing else came of it since. */
    mayReopen: (ctx: MutationCtx, stream: Stream) => Promise<boolean>;
    /** Where the run `id` names is to go, or null when it is over or was called off. */
    placeOf: (ctx: Pick<QueryCtx, "db">, userId: string, id: string) => Promise<AgentPlace | null>;
    /** A turn that was given up because its computer was silent goes on (`revive.ts`). Only after {@link RunOwner.mayReopen}. */
    reopen: (ctx: MutationCtx, stream: Stream) => Promise<void>;
    settle: (ctx: MutationCtx, stream: Stream, end: RunEnd) => Promise<void>;
    /** The computer said after the run was settled that its agent never had the prompt (`finish.ts#noteLateReceipt`). */
    unreached?: (ctx: MutationCtx, stream: Stream) => Promise<void>;
}

const loadTasks = async (): Promise<RunOwner> => {
    const { roundOwner } = await import("../../tasks/computer");

    return roundOwner;
};

const loadTriggers = async (): Promise<RunOwner> => {
    const { deliveryOwner } = await import("../../triggers/computer");

    return deliveryOwner;
};

const SOURCES: Readonly<Record<RunSource, () => Promise<RunOwner>>> = { dependency: loadTasks, manual: loadTasks, schedule: loadTasks, webhook: loadTriggers };

const ownerOf = async (origin: PromptOrigin | undefined): Promise<RunOwner | undefined> =>
    origin?.kind === "unattended" && origin.source !== undefined ? await SOURCES[origin.source]() : undefined;

/** Where the run of this origin is to go, or null when there is none any more. */
export const livePlaceOfRun = async (ctx: Pick<QueryCtx, "db">, userId: string, origin: PromptOrigin): Promise<AgentPlace | null> => {
    const owner = await ownerOf(origin);

    return owner === undefined ? null : await owner.placeOf(ctx, userId, origin.id);
};

/** The turn ended, whoever ended it: so does the run it was, if it was one. */
export const settleRun = async (ctx: MutationCtx, stream: Stream, end: RunEnd): Promise<void> => {
    const owner = await ownerOf(stream.hostOrigin);

    await owner?.settle(ctx, stream, end);
};

export const noteRunUnreached = async (ctx: MutationCtx, stream: Stream): Promise<void> => {
    const owner = await ownerOf(stream.hostOrigin);

    await owner?.unreached?.(ctx, stream);
};

/** Whether a turn that was given up may go on, as far as the run it was is concerned. One that is no run's always may. */
export const mayReopenRun = async (ctx: MutationCtx, stream: Stream): Promise<boolean> => {
    const owner = await ownerOf(stream.hostOrigin);

    return owner === undefined || (await owner.mayReopen(ctx, stream));
};

export const reopenRun = async (ctx: MutationCtx, stream: Stream): Promise<void> => {
    const owner = await ownerOf(stream.hostOrigin);

    await owner?.reopen(ctx, stream);
};

/** Of the 200 bytes the computer takes (`ORIGIN_NAME_MAX` in `envelope.rs`), whatever the letters. */
const NAME_CHARS = 64;

/** A name the computer and the chat can show: one line, and short. */
export const runNameOf = (title: string): string => cutText(title.replaceAll(/\p{C}+/gu, " ").trim(), NAME_CHARS) || "Task";
