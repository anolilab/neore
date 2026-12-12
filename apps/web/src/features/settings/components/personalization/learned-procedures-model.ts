import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { LEARNED_LIMITS } from "@neore/backend/skills/constants";

export type LearnedProcedure = ReturnOf<typeof api.skills.learned_functions.listLearnedSkills>[number];

/** Where a procedure applies: the user's own, one bot's or one project's. */
type LearnedScope = { id: string; kind: "bot" | "project" } | { kind: "own" };

export interface LearnedGroup {
    /** `own`, `bot:<id>` or `project:<id>`: stable across reads. */
    key: string;
    rows: LearnedProcedure[];
    scope: LearnedScope;
    /** Every procedure in the group is locked and the group is at its cap: capture saves nothing more here. */
    stopped: boolean;
}

const scopeOf = (row: LearnedProcedure): LearnedScope => {
    if (row.botId !== undefined) {
        return { id: row.botId, kind: "bot" };
    }

    return row.projectId === undefined ? { kind: "own" } : { id: row.projectId, kind: "project" };
};

const ORDER = { bot: 1, own: 0, project: 2 } as const;

/**
 * The rows grouped by scope: the user's own first, then bots, then projects, each in the order the list gave them
 * (most recently used first). Capture is stopped in a group of active rows when all of them are locked and the group
 * holds its cap: the least recently used unlocked one is what a full scope would archive, and there is none.
 */
export const groupByScope = (rows: ReadonlyArray<LearnedProcedure>): LearnedGroup[] => {
    const groups = new Map<string, LearnedGroup>();

    for (const row of rows) {
        const scope = scopeOf(row);
        const key = scope.kind === "own" ? "own" : `${scope.kind}:${scope.id}`;
        const group = groups.get(key) ?? { key, rows: [], scope, stopped: false };

        group.rows.push(row);
        groups.set(key, group);
    }

    return [...groups.values()]
        .map((group) => {
            return { ...group, stopped: group.rows.length >= LEARNED_LIMITS.activePerScope && group.rows.every((row) => row.lockedAt !== undefined) };
        })
        .toSorted((a, b) => ORDER[a.scope.kind] - ORDER[b.scope.kind]);
};

/**
 * Every active procedure is locked and the account holds its cap: capture saves nothing more anywhere, however few each scope
 * holds, because the least recently used unlocked one of the account is what it would archive, and there is none.
 */
export const accountStopped = (rows: ReadonlyArray<LearnedProcedure>): boolean =>
    rows.length >= LEARNED_LIMITS.activePerUser && rows.every((row) => row.lockedAt !== undefined);
