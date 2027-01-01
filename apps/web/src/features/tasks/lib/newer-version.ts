/** Bringing what a person typed in the form of a task or a goal together with a version that was saved elsewhere meanwhile. */
import type { TaskFormValues } from "./task-board";

/** Fields of a task that only mean something together: who changes one of them keeps all of them. A goal has none. */
const GROUPS: ReadonlyArray<ReadonlyArray<PropertyKey>> = [
    ["assignee", "branch", "computer", "openPr", "repoUrl"],
    ["model", "reasoningEffort"],
    ["cronExpression", "timezone", "timezoneMode", "waitAfterRunMinutes"],
] satisfies ReadonlyArray<ReadonlyArray<keyof TaskFormValues>>;

const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The fields that differ, each with the ones it belongs to. */
export const changedFields = <Values extends object>(before: Values, after: Values): Set<keyof Values> => {
    const changed = (Object.keys(after) as (keyof Values)[]).filter((field) => !isSame(before[field], after[field]));

    return new Set(changed.flatMap((field) => (GROUPS.find((group) => group.includes(field)) as (keyof Values)[] | undefined) ?? [field]));
};

/** `newer` with the fields the person changed since they opened the form as they have them. */
export const withOwnChanges = <Values extends object>(newer: Values, opened: Values, own: Values): Values => {
    const kept = [...changedFields(opened, own)].map((field) => [field, own[field]]);

    return { ...newer, ...(Object.fromEntries(kept) as Partial<Values>) };
};

/** `data.code` of the backend's refusal of a save on an older version (`backend/lunora/tasks/revision.ts`). */
export const isChangedRefusal = (error: unknown): boolean => {
    const code = (error as { data?: { code?: unknown } } | null)?.data?.code;

    return code === "TASK_CHANGED" || code === "GOAL_CHANGED";
};
