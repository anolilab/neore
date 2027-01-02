/**
 * The helpers an agent started of its own in one turn (acp-agent-host.md §4.7), told in two ways. While the turn runs, each by the title of the call
 * that started it (`activity.ts`). On the saved reply, at `providerMetadata.neore.hostHelpers`, as counts and times alone: never a name, a title,
 * text, a command or a path. Only the chat's owner is sent either (`agent/owner-notes.ts`, `chat/streaming/index.ts#getStreamBody`).
 *
 * A helper is one that said or did something (a `child_*` event). An agent that does not report its helpers sends none, and then there is nothing.
 */
import type { Doc } from "../../_generated/dataModel";
import type { CheckCalls } from "./reply-check";
import { isCount } from "./reply-steps";

/** The most helpers of one turn that are counted. A turn with more says nothing of them: a count cut short would be a wrong one. */
export const MAX_COUNTED_HELPERS = 256;

type ChunkEvent = NonNullable<Doc<"persistentChunks">["event"]>;

interface TalliedHelper {
    /** How long the helper ran, as the computer timed it. */
    durationMs?: number;
    /** How its end was told; absent while it runs. */
    end?: "cancelled" | "completed" | "failed";
    /** It was heard again after the end told for it, so that end was not its own and nothing is known of how it ends. */
    isResumed?: true;
}

/** By the id of the call that started each, in the order they were first heard. */
export type HelperTally = Map<string, TalliedHelper>;

/** What a turn's stored events tell of its calls and of the agent's own helpers: both whole, or neither. */
export interface TurnTallies {
    calls: CheckCalls;
    helpers: HelperTally;
}

/**
 * Notes what one stored event says of a helper. A helper ends once, and one heard after that did not end there (the computer then sends empty text). One
 * past the bound is kept only so that the bound is known to be passed.
 */
export const noteHelper = (helpers: HelperTally, event: ChunkEvent | undefined): void => {
    if (event?.kind !== "child_text" && event?.kind !== "child_tool" && event?.kind !== "child_end") {
        return;
    }

    const known = helpers.get(event.spawnId);

    if (known?.isResumed || (known === undefined && helpers.size > MAX_COUNTED_HELPERS)) {
        return;
    }

    if (known?.end !== undefined) {
        if (event.kind !== "child_end") {
            helpers.set(event.spawnId, { isResumed: true });
        }

        return;
    }

    helpers.set(
        event.spawnId,
        event.kind === "child_end" ? { end: event.status, ...(event.durationMs !== undefined && { durationMs: event.durationMs }) } : {},
    );
};

type HelperResult = "done" | "failed" | "stopped" | "unfinished" | "unknown";

export interface HostHelpers {
    done: number;
    failed: number;
    stopped: number;
    /** Of the helpers that finished and were timed, in the order they started. */
    times: { durationMs: number; result: "done" | "failed" }[];
    /** Had not ended when the turn did. */
    unfinished: number;
}

/** The note of a turn whose helpers ran, or may have, and are not told: no number, so that no earlier turn's counts stand in for it. */
export interface UntoldHelpers {
    untold: true;
}

export type SavedHostHelpers = HostHelpers | UntoldHelpers;

/**
 * How a helper's work came out, for the live list and the saved counts alike. Done or failed only where the helper's end was told and the call that
 * started it says so itself: at the end of a turn the computer also closes the helpers it heard no end of, and that close is not the helper's word;
 * that one had not finished. Nothing is known of a helper left running in the background: its call returned, and its own end is never told.
 */
export const helperResultOf = (call: string | undefined, { end, isResumed }: TalliedHelper): HelperResult => {
    if (isResumed || (end === undefined && call === "completed")) {
        return "unknown";
    }

    if (end !== undefined && call === "completed") {
        return "done";
    }

    if (end !== undefined && call === "failed") {
        return "failed";
    }

    return call === "cancelled" || end === "cancelled" ? "stopped" : "unfinished";
};

/** The counts of a turn's helpers, or undefined when it had none, more than are counted, or one of which nothing is known. `calls` are the turn's tool calls, read whole. */
export const hostHelpersOf = (helpers: HelperTally | undefined, calls: CheckCalls): HostHelpers | undefined => {
    if (helpers === undefined || helpers.size === 0 || helpers.size > MAX_COUNTED_HELPERS) {
        return undefined;
    }

    const counted: HostHelpers = { done: 0, failed: 0, stopped: 0, times: [], unfinished: 0 };

    for (const [spawnId, helper] of helpers) {
        const { durationMs } = helper;
        const result = helperResultOf(calls.get(spawnId)?.status, helper);

        if (result === "unknown") {
            return undefined;
        }

        counted[result] += 1;

        if ((result === "done" || result === "failed") && durationMs !== undefined) {
            counted.times.push({ durationMs, result });
        }
    }

    return counted;
};

/**
 * What a reply keeps of its turn's helpers. Counts only where none can be missing: a whole turn, read whole, whose computer said that all its helpers sent
 * is in it (`turn_end.helperEvents`). Where helpers ran and that is not so, the computer lost output of one, or the turn was not read whole, only that.
 * Undefined where none ran.
 */
export const savedHelpersOf = (turn: {
    helperEvents: "lost" | "whole" | undefined;
    isWholeTurn: boolean;
    tallies: TurnTallies | undefined;
}): SavedHostHelpers | undefined => {
    const { helperEvents, isWholeTurn, tallies } = turn;

    if (tallies !== undefined && tallies.helpers.size === 0 && helperEvents !== "lost") {
        return undefined;
    }

    const counts = tallies !== undefined && isWholeTurn && helperEvents === "whole" ? hostHelpersOf(tallies.helpers, tallies.calls) : undefined;

    return counts ?? { untold: true };
};

/** The counts a reply row carries, or undefined. The column is opaque JSON, so the shape is checked on the way out too. */
export const readHostHelpers = (providerMetadata: unknown): SavedHostHelpers | undefined => {
    const stored = (providerMetadata as { neore?: { hostHelpers?: Partial<HostHelpers> & { untold?: unknown } } } | null | undefined)?.neore?.hostHelpers;

    if (stored?.untold === true) {
        return { untold: true };
    }

    if (typeof stored !== "object" || stored === null || !Array.isArray(stored.times)) {
        return undefined;
    }

    const { done, failed, stopped, unfinished } = stored;

    if (!isCount(done) || !isCount(failed) || !isCount(stopped) || !isCount(unfinished)) {
        return undefined;
    }

    const total = done + failed + stopped + unfinished;

    if (total === 0 || total > MAX_COUNTED_HELPERS) {
        return undefined;
    }

    const times: HostHelpers["times"] = [];
    const left = { done, failed };

    for (const time of stored.times as unknown[]) {
        const { durationMs, result } = (time ?? {}) as { durationMs?: unknown; result?: unknown };

        // No more times than helpers that came out so.
        if ((result !== "done" && result !== "failed") || !isCount(durationMs) || left[result] === 0) {
            return undefined;
        }

        left[result] -= 1;
        // Rebuilt, so nothing stored beside the two leaves with it.
        times.push({ durationMs, result });
    }

    return { done, failed, stopped, times, unfinished };
};
