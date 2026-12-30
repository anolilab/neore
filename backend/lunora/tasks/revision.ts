import { LunoraError } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { sha256Hex } from "../lib/crypto";

/** `data.code` of the refusal of an edit that was made on an older version. The web forms read it. */
const CHANGED_CODES = { goal: "GOAL_CHANGED", task: "TASK_CHANGED" } as const;

/** Refuses an edit made on another version than the `current` one. A caller that names none (`read`) saves over whatever is there. */
export const requireCurrentRevision = (kind: keyof typeof CHANGED_CODES, read: string | undefined, current: string): void => {
    if (read !== undefined && read !== current) {
        throw new LunoraError("CONFLICT", `This ${kind} was changed since you opened it. Look at the newer version, then save again.`, {
            data: { code: CHANGED_CODES[kind] },
        });
    }
};

/**
 * Names the version of a task that its form edits: another one once the definition or the pause of its schedule is another. What a run writes
 * (its status, result, times) does not count, nor does what the form does not save: where results are delivered, and the zone of a task that
 * follows its owner's, which moves by itself.
 */
export const taskRevision = async (task: Doc<"tasks">): Promise<string> =>
    await sha256Hex(
        JSON.stringify([
            task.codingAgent,
            task.cronExpression,
            task.dependsOn,
            task.goalId,
            task.instructions,
            task.maxRepairRounds,
            task.model,
            task.parentTaskId,
            task.precheck,
            task.projectId,
            task.reasoningEffort,
            task.runDestination,
            task.schedulePaused,
            task.scope,
            task.skillId,
            task.successCriteria,
            task.timezoneMode,
            task.timezoneMode === "follow" ? undefined : task.timezone,
            task.title,
            task.waitAfterRunMinutes,
            // Named only when set: every other task keeps the version a form read before the field was there.
            ...(task.computerAgent ? [{ computerAgent: task.computerAgent }] : []),
        ]),
    );

/** The same for a goal: every field its form edits. Its progress comes from its tasks and does not count. */
export const goalRevision = async (goal: Doc<"goals">): Promise<string> =>
    await sha256Hex(JSON.stringify([goal.description, goal.status, goal.successCriteria, goal.title]));
