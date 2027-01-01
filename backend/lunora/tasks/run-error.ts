/**
 * The error text a failed task round, or a workflow's agent step, persists,
 * which its owner reads. Kept apart from `execute.ts` so it is testable without loading
 * the action.
 */
import { parseCustomModelId } from "@neore/ai/models";

import { AgentRunError, readableRunError } from "../chat/lib/agent-run";
import { toUserFacingError } from "../chat/lib/user-facing-error";
import { PERMANENT_RUN_ERRORS, USER_FIXABLE_RUN_ERRORS } from "../triggers/failure-streak";

/**
 * A failure the runner raised itself, worded for the user (skill unusable, model
 * withdrawn, account being deleted, empty answer). Its message is shown as-is.
 */
export class TaskRunError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = "TaskRunError";
    }
}

/** How a failed round counts toward the pause of the task's schedule, by the sets a trigger's failed run is judged by; `undefined`: it says nothing. */
export const failureOutcome = (error: unknown): "permanent" | "user-fixable" | undefined => {
    if (!(error instanceof AgentRunError) || !USER_FIXABLE_RUN_ERRORS.has(error.kind)) {
        return undefined;
    }

    return PERMANENT_RUN_ERRORS.has(error.kind) ? "permanent" : "user-fixable";
};

/**
 * What the task, or the agent step of a workflow, shows as its error. Our own {@link TaskRunError} and the
 * refusals a run words for the person (`readableRunError`) pass through;
 * anything else — provider, gateway or runtime — goes through the shared mapper,
 * which never echoes raw text (it can carry internal URLs and upstream
 * payloads). The raw error is logged by the caller.
 */
export const taskErrorMessage = (error: unknown, model: string | undefined): string => {
    if (error instanceof TaskRunError) {
        return error.message;
    }

    return readableRunError(error) ?? toUserFacingError(error, { customEndpoint: model !== undefined && parseCustomModelId(model) !== null });
};
