/** Bringing what a person typed in the task form together with a version of the task that was saved elsewhere meanwhile. */
import type { TaskFormValues } from "./task-board";

type Field = keyof TaskFormValues;

/** Fields that only mean something together: who changes one of them keeps all of them. */
const GROUPS: ReadonlyArray<ReadonlyArray<Field>> = [
    ["assignee", "branch", "openPr", "repoUrl"],
    ["model", "reasoningEffort"],
    ["cronExpression", "timezone", "timezoneMode", "waitAfterRunMinutes"],
];

const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The fields that differ, each with the ones it belongs to. */
export const changedFields = (before: TaskFormValues, after: TaskFormValues): Set<Field> => {
    const changed = (Object.keys(after) as Field[]).filter((field) => !isSame(before[field], after[field]));

    return new Set(changed.flatMap((field) => GROUPS.find((group) => group.includes(field)) ?? [field]));
};

/** `newer` with the fields the person changed since they opened the form as they have them. */
export const withOwnChanges = (newer: TaskFormValues, opened: TaskFormValues, own: TaskFormValues): TaskFormValues => {
    const kept = [...changedFields(opened, own)].map((field) => [field, own[field]]);

    return { ...newer, ...(Object.fromEntries(kept) as Partial<TaskFormValues>) };
};

/** `data.code` of the backend's refusal of a save on an older version (`backend/lunora/tasks/revision.ts`). */
export const isTaskChangedRefusal = (error: unknown): boolean => (error as { data?: { code?: unknown } } | null)?.data?.code === "TASK_CHANGED";
