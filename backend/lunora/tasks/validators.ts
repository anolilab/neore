/**
 * The task domain's column validators, declared once: `schema.ts` builds the
 * `goals` / `tasks` / `taskRuns` tables from them and the procedures reuse them
 * for their arguments and outputs, so a new status cannot reach one and not the other.
 *
 * Inline `v.union(...)` literals rather than derived from `TASK_STATUSES`:
 * codegen resolves an inline validator expression, not one built by a call.
 */
import { v } from "lunorash/server";

export const vTaskStatus = v.union(
    v.literal("todo"),
    v.literal("queued"),
    v.literal("running"),
    v.literal("needs_review"),
    v.literal("done"),
    v.literal("failed"),
    v.literal("blocked"),
);

export const vGoalStatus = v.union(v.literal("active"), v.literal("completed"), v.literal("archived"));

export const vTaskRunOrigin = v.union(v.literal("manual"), v.literal("dependency"), v.literal("schedule"), v.literal("retry"), v.literal("repair"));

export const vTaskRunStatus = v.union(v.literal("running"), v.literal("passed"), v.literal("failed"), v.literal("error"), v.literal("cancelled"));

/** Tools a run went without because nobody was there to approve them: the first names, and how many more. */
export const vUnavailableTools = v.object({ more: v.number(), names: v.array(v.string()) });

export const MAX_UNAVAILABLE_TOOLS_LISTED = 50;

/** A suggested task waits (`pending`), became a task (`accepted`), or was turned down (`dismissed`). */
export const vTaskSuggestionStatus = v.union(v.literal("pending"), v.literal("accepted"), v.literal("dismissed"));

export const vVerdict = v.object({
    pass: v.boolean(),
    reasons: v.array(v.string()),
    repairInstructions: v.optional(v.string()),
});

/**
 * Why the sweep let a recurring task's slot pass without a run: the previous run
 * was still queued or running, its result waits on a review, or it waits on its
 * dependencies.
 */
export const vTaskSkipReason = v.union(v.literal("still_running"), v.literal("awaiting_review"), v.literal("blocked"), v.literal("paused"));

/**
 * What a task's runs are limited to (`tasks/scope.ts`). Each list only narrows; absent, it limits nothing, and empty, it leaves nothing.
 * `tools`: selectors as a bot's tool list has them (`bots/tool-selectors.ts`). `files`: knowledge files and collections, and the project's
 * rule files. `skillIds`: the skills a sub-agent of the task may run as; the task's own skill is `skillId`.
 */
export const vTaskScope = v.object({
    files: v.optional(
        v.object({
            collectionIds: v.array(v.id("knowledgeCollections")),
            fileIds: v.array(v.id("knowledgeFiles")),
            ruleFileIds: v.array(v.string()),
        }),
    ),
    skillIds: v.optional(v.array(v.id("skills"))),
    tools: v.optional(v.array(v.string())),
});

/**
 * Where a recurring task's run goes: a new thread each run (the default, also
 * when unset), appended to the last run's thread, or into that thread after a
 * divider with no earlier turns sent to the model (`tasks/AGENTS.md`).
 */
export const vTaskRunDestination = v.union(v.literal("new_thread"), v.literal("continue_thread"), v.literal("fresh_context"));

/**
 * Why the last run did not go where the task says (`tasks/AGENTS.md`): its project is one the owner can no
 * longer file into (the run filed nowhere), or the kept thread is locked, busy with a reply, or no longer
 * usable (moved, deleted), so the run started a new thread.
 */
export const vTaskRunNoticeReason = v.union(
    v.literal("project_unwritable"),
    v.literal("thread_locked"),
    v.literal("thread_busy"),
    v.literal("thread_shared"),
    v.literal("thread_unavailable"),
);
