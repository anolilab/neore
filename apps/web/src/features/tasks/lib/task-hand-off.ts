import { z } from "zod";

/**
 * A task someone described before they had an account: kept while they sign up, and opened as a filled-in form on the tasks page.
 * In `localStorage`, as a sign-in link opens a new tab; for an hour at most, and taken once, so it does not wait there for
 * whoever uses this browser next.
 */
const KEY = "task-hand-off";
const KEPT_MS = 60 * 60 * 1000;

const handOffSchema = z.object({
    at: z.number(),
    cronExpression: z.string(),
    instructions: z.string().min(1),
    model: z.string().optional(),
    timezone: z.string(),
});

export interface TaskHandOff {
    cronExpression: string;
    instructions: string;
    model?: string;
    /** The zone `cronExpression` is read in: the browser's, where the person said "at 2:00". */
    timezone: string;
}

/** Throws when storage is unavailable or full: the caller still has the text. */
export const handOffTask = (task: TaskHandOff, now = Date.now()): void => {
    localStorage.setItem(KEY, JSON.stringify({ ...task, at: now }));
};

/** Leaves it there, for a guest, who cannot save a task yet. */
export const readTaskHandOff = (now = Date.now()): TaskHandOff | undefined => {
    try {
        const { data } = handOffSchema.safeParse(JSON.parse(localStorage.getItem(KEY) ?? "null"));

        if (!data || now - data.at >= KEPT_MS) {
            return undefined;
        }

        const { cronExpression, instructions, model, timezone } = data;

        return { cronExpression, instructions, timezone, ...(model && { model }) };
    } catch {
        // No storage, or something else under the key.
        return undefined;
    }
};

export const dropTaskHandOff = (): void => {
    try {
        localStorage.removeItem(KEY);
    } catch {
        // Blocked storage holds nothing to remove.
    }
};

export const takeTaskHandOff = (now = Date.now()): TaskHandOff | undefined => {
    const task = readTaskHandOff(now);

    dropTaskHandOff();

    return task;
};

/** Where someone without an account goes to save it, and from there back to the tasks page. */
export const signUpForTaskHref = (signUpHref: string): string =>
    `${signUpHref}${signUpHref.includes("?") ? "&" : "?"}redirectTo=${encodeURIComponent("/tasks")}`;
