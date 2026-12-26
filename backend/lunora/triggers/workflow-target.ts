/**
 * A trigger that starts a workflow instead of an agent. The trigger decides when, and is charged and logged as for any run; the workflow
 * then runs on its own (`workflow/engine.ts`) and tells its owner how it ended.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { ACCOUNT_CLOSED_MESSAGE } from "../tasks/account";
import { launchRun, resolveAccountWithoutSession } from "../workflow/launch";
import { fillPlaceholders } from "../workflow/value-schema";
import type { TriggerWorkflow } from "./validators";

const MAX_INPUTS = 20;
const MAX_INPUT_LENGTH = 4000;
/** What one input may hold once it is filled: what an agent's trigger takes of a delivery. */
const MAX_FILLED_LENGTH = 10_000;

interface WorkflowRoutine {
    botId?: string;
    precheck: boolean;
    quietWhenEmpty: boolean;
    /** It watches the person's mail, of which the run log keeps no copy (`triggers/AGENTS.md`); a workflow's run would. */
    readsMail: boolean;
}

/** The options that shape an agent's run do not go with a workflow. */
export const assertWorkflowRoutine = (routine: WorkflowRoutine): void => {
    if (routine.botId || routine.precheck || routine.quietWhenEmpty) {
        throw new LunoraError("BAD_REQUEST", "A trigger that starts a workflow cannot have a bot, check sources first or be quiet.");
    }

    if (routine.readsMail) {
        throw new LunoraError("BAD_REQUEST", "A mail trigger cannot start a workflow: the run would keep a copy of other people's mail.");
    }
};

/** `target` as it may be saved: a workflow of the person's own. */
export const checkedWorkflowTarget = async (
    ctx: Pick<MutationCtx, "db">,
    target: { inputs?: Record<string, string>; projectId: string } | undefined,
    routine: WorkflowRoutine & { userId: string },
): Promise<TriggerWorkflow | undefined> => {
    if (!target) {
        return undefined;
    }

    assertWorkflowRoutine(routine);

    const project = await ctx.db.projects.findFirst({ where: { _id: target.projectId as Id<"projects"> } });

    if (project?.userId !== routine.userId || project.projectType !== "workflow") {
        throw new LunoraError("NOT_FOUND", "Workflow not found");
    }

    const inputs = Object.entries(target.inputs ?? {}).filter(([, value]) => value !== "");

    if (inputs.length > MAX_INPUTS || inputs.some(([, value]) => value.length > MAX_INPUT_LENGTH)) {
        throw new LunoraError("BAD_REQUEST", `A workflow takes at most ${String(MAX_INPUTS)} inputs of up to ${String(MAX_INPUT_LENGTH)} characters each.`);
    }

    return { projectId: target.projectId as Id<"projects">, ...(inputs.length > 0 && { inputs: Object.fromEntries(inputs) }) };
};

/** What `{{payload}}` stands for: the JSON of the delivery, or its text when it is none. */
const payloadValue = (payload: string | undefined): unknown => {
    try {
        return JSON.parse(payload ?? '""') as unknown;
    } catch {
        return payload;
    }
};

/** The workflow's inputs for one firing. A placeholder the delivery does not hold refuses the run, as a missing input would. */
export const workflowInputs = (inputs: Readonly<Record<string, string>> | undefined, payload: string | undefined): Record<string, string> => {
    const values = { payload: payloadValue(payload) };

    return Object.fromEntries(
        Object.entries(inputs ?? {}).map(([name, template]) => {
            const filled = fillPlaceholders(template, values);

            if (!filled.ok) {
                throw new LunoraError("BAD_REQUEST", `The input "${name}" cannot be filled: ${filled.error}`);
            }

            return [name, filled.value.slice(0, MAX_FILLED_LENGTH)];
        }),
    );
};

export const startTriggeredWorkflow = async (
    ctx: ActionCtx,
    trigger: { _id: Id<"triggers">; organizationId?: string; type: "event" | "schedule" | "webhook"; userId: string; workflow: TriggerWorkflow },
    payload: string | undefined,
): Promise<Id<"workflowExecutions">> =>
    await launchRun(ctx, {
        account: await resolveAccountWithoutSession(ctx, { organizationId: trigger.organizationId, userId: trigger.userId }),
        coerceInputs: true,
        inputs: workflowInputs(trigger.workflow.inputs, trigger.type === "schedule" ? undefined : payload),
        origin: trigger.type,
        projectId: trigger.workflow.projectId,
        triggerId: trigger._id,
        userId: trigger.userId,
    });

/**
 * Why a start was refused, worded for the owner; `undefined` for a failure with no such reason. A full queue empties by itself and a
 * suspension may end, so neither is the owner's to fix: the delivery is given back and the trigger is not blamed for it.
 */
export const workflowRefusal = (error: unknown): { isPassing: boolean; reason: string } | undefined => {
    const code = error instanceof LunoraError ? error.code : undefined;

    if (code === "TOO_MANY_REQUESTS" || (error instanceof LunoraError && error.message === ACCOUNT_CLOSED_MESSAGE)) {
        return { isPassing: true, reason: (error as Error).message };
    }

    return code !== undefined && ["BAD_REQUEST", "FORBIDDEN", "NOT_FOUND"].includes(code) ? { isPassing: false, reason: (error as Error).message } : undefined;
};
