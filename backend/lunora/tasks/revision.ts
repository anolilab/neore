import type { Doc } from "../_generated/dataModel";
import { sha256Hex } from "../lib/crypto";

/** `data.code` of the refusal of an edit that was made on an older version of the task. The web form reads it. */
export const TASK_CHANGED = "TASK_CHANGED";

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
        ]),
    );
