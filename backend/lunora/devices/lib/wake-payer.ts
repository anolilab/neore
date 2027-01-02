/**
 * Whether the woken turn of a background command could run in a chat now: asked before a wake is signed for a call, so that
 * none is promised where it cannot run, and again when the command has ended. That the chat is the owner's alone is the
 * caller's to check.
 */
import { MODEL_LOOKUP } from "@neore/ai/models";

import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { modelOfThread } from "../../agent/thread-model";
import { organizationAllowsUnattendedRuns } from "../../auth/lib/permission-cap-read";
import { pauseScopeOfThread } from "../../chat/lib/pause-scope";
import { isThreadLocked } from "../../lib/thread-lock";
import { loadTaskAccount, type TaskAccount, taskAccessProblem } from "../../tasks/account";
import { isTaskModelAllowed } from "../../tasks/logic";

/**
 * The account whose daily limits the turn would count against, or `undefined` when none runs: nobody is there for it, so a
 * locked or stateless chat, a pause, a model or an organization that takes no run nobody typed, and an account that may
 * start none all keep it out.
 */
export const wakePayer = async (ctx: MutationCtx, thread: Doc<"threads">, userId: string): Promise<TaskAccount | undefined> => {
    const capOrganizationId = thread.organizationId ?? thread.capOrganizationId;

    if (
        isThreadLocked(thread) ||
        thread.statelessMode === true ||
        (await pauseScopeOfThread(ctx, String(thread._id))) !== undefined ||
        !isTaskModelAllowed(modelOfThread(thread), (id) => MODEL_LOOKUP.get(id)) ||
        (capOrganizationId !== undefined && capOrganizationId !== null && !(await organizationAllowsUnattendedRuns(ctx, capOrganizationId)))
    ) {
        return undefined;
    }

    const account = await loadTaskAccount(ctx, userId);

    return account !== null && taskAccessProblem(account) === undefined ? account : undefined;
};
