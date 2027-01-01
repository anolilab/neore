/**
 * The line a coding agent's reply carries at `providerMetadata.neore.hostSteps`: how many tool calls the turn made, how many of each kind completed, how
 * many did not, and how long the turn was. Worked out when the reply is built. Counts only: never a title, a command, a path, a file name or output,
 * and the kind is one of the words here, never the agent's. Only the chat's owner is sent it (`agent/owner-notes.ts`).
 */
import type { CheckCalls } from "./reply-check";

/** The agent protocol's kinds that have words of their own; every other is `other`. */
const STEP_KINDS = ["read", "execute", "edit", "delete", "move", "search", "fetch", "think", "other"] as const;

type StepKind = (typeof STEP_KINDS)[number];

export interface HostSteps {
    /** How many calls were refused, by the person or a rule of theirs. */
    declined: number;
    /** From when the prompt was sent to when the turn ended, waiting included; absent where the server did not see both when they happened. */
    durationMs?: number;
    /** How many calls ran and failed. */
    failed: number;
    /** How many calls of each kind completed; a kind with none is absent. */
    kinds: Partial<Record<StepKind, number>>;
    /** How many calls were cancelled, or still ran or waited when the turn ended. */
    unfinished: number;
}

const KINDS: ReadonlySet<string> = new Set(STEP_KINDS);

const isKnownKind = (toolKind: string): toolKind is StepKind => KINDS.has(toolKind);

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The counts of the turn's own calls (a sub-agent's are not its steps), or undefined when it made none or they are not known. */
export const hostStepsOf = (calls: CheckCalls | undefined, durationMs: number | undefined): HostSteps | undefined => {
    const own = [...(calls?.values() ?? [])].filter((call) => call.ofSubAgent !== true);

    if (own.length === 0) {
        return undefined;
    }

    const steps: HostSteps = {
        declined: 0,
        failed: 0,
        kinds: {},
        unfinished: 0,
        ...(durationMs !== undefined && { durationMs: Math.max(0, Math.round(durationMs)) }),
    };

    for (const { status, toolKind } of own) {
        if (status === "completed") {
            const kind = isKnownKind(toolKind) ? toolKind : "other";

            steps.kinds[kind] = (steps.kinds[kind] ?? 0) + 1;
        } else if (status === "declined" || status === "failed") {
            steps[status] += 1;
        } else {
            steps.unfinished += 1;
        }
    }

    return steps;
};

/** The counts a reply row carries, or undefined. The column is opaque JSON, so the shape is checked on the way out too. */
export const readHostSteps = (providerMetadata: unknown): HostSteps | undefined => {
    const stored = (providerMetadata as { neore?: { hostSteps?: Partial<HostSteps> } } | null | undefined)?.neore?.hostSteps;

    if (typeof stored?.kinds !== "object" || stored.kinds === null) {
        return undefined;
    }

    const { declined, durationMs, failed, unfinished } = stored;

    if (!isCount(declined) || !isCount(failed) || !isCount(unfinished) || (durationMs !== undefined && !isCount(durationMs))) {
        return undefined;
    }

    const kinds: HostSteps["kinds"] = {};
    let total = declined + failed + unfinished;

    for (const kind of STEP_KINDS) {
        const count: unknown = stored.kinds[kind];

        if (count !== undefined) {
            if (!isCount(count) || count === 0) {
                return undefined;
            }

            kinds[kind] = count;
            total += count;
        }
    }

    return total === 0 ? undefined : { declined, failed, kinds, unfinished, ...(durationMs !== undefined && { durationMs }) };
};
