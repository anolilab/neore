/**
 * The line a coding agent's reply carries at `providerMetadata.neore.hostSteps`: how many tool calls the turn made, by kind, how many failed or were
 * declined, and how long the turn was. Worked out when the reply is built. Counts only: never a title, a command, a path, a file name or output, and the
 * kind is one of the words here, never the agent's. Only the chat's owner is sent it (`agent/connector-state-shape.ts#rowsForViewer`).
 */
import type { CheckCalls } from "./reply-check";

/** The agent protocol's kinds that have words of their own; every other is `other`. */
export const STEP_KINDS = ["read", "execute", "edit", "delete", "move", "search", "fetch", "think", "other"] as const;

export type StepKind = (typeof STEP_KINDS)[number];

export interface HostSteps {
    /** From when the prompt was sent to when the turn ended: waiting for the computer and for the person included. */
    durationMs: number;
    /** How many of the calls failed or were declined. */
    failed: number;
    /** How many calls of each kind; a kind with none is absent. */
    kinds: Partial<Record<StepKind, number>>;
}

const KINDS: ReadonlySet<string> = new Set(STEP_KINDS);
const FAILED: ReadonlySet<string> = new Set(["declined", "failed"]);

const isKnownKind = (toolKind: string): toolKind is StepKind => KINDS.has(toolKind);

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The counts of the turn's own calls (a sub-agent's are not its steps), or undefined when it made none or they are not known. */
export const hostStepsOf = (calls: CheckCalls | undefined, durationMs: number): HostSteps | undefined => {
    const own = [...(calls?.values() ?? [])].filter((call) => call.ofSubAgent !== true);

    if (own.length === 0) {
        return undefined;
    }

    const kinds: HostSteps["kinds"] = {};

    for (const { toolKind } of own) {
        const kind = isKnownKind(toolKind) ? toolKind : "other";

        kinds[kind] = (kinds[kind] ?? 0) + 1;
    }

    return { durationMs: Math.max(0, Math.round(durationMs)), failed: own.filter((call) => FAILED.has(call.status)).length, kinds };
};

/** The counts a reply row carries, or undefined. The column is opaque JSON, so the shape is checked on the way out too. */
export const readHostSteps = (providerMetadata: unknown): HostSteps | undefined => {
    const stored = (providerMetadata as { neore?: { hostSteps?: Partial<HostSteps> } } | null | undefined)?.neore?.hostSteps;

    if (typeof stored?.kinds !== "object" || stored.kinds === null || !isCount(stored.durationMs) || !isCount(stored.failed)) {
        return undefined;
    }

    const kinds: HostSteps["kinds"] = {};
    let total = 0;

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

    return total === 0 || stored.failed > total ? undefined : { durationMs: stored.durationMs, failed: stored.failed, kinds };
};

/** `providerMetadata` without the counts, for a reader they are not for. Taken off by the key, whatever it holds. */
export const withoutHostSteps = <T>(providerMetadata: T): T => {
    const neore = (providerMetadata as { neore?: Record<string, unknown> } | null | undefined)?.neore;

    if (typeof neore !== "object" || neore === null || !("hostSteps" in neore)) {
        return providerMetadata;
    }

    const rest = Object.fromEntries(Object.entries(neore).filter(([key]) => key !== "hostSteps"));

    return { ...providerMetadata, neore: rest };
};
