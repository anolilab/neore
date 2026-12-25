/**
 * The space a model call is made in, which decides whether an organization's model list applies to it, and the error a call is
 * refused with when that policy cannot be applied. Kept apart from `model-filter-rules.ts` (the loaders) so a test that replaces
 * the loaders still has the spaces.
 */
import type { Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { policyOrganizationOf } from "../../auth/lib/run-settings";
import { NoAllowedUtilityModelError } from "../../lib/no-allowed-utility-model-error";
import { USER_FACING_ERRORS } from "./user-facing-error";

export const ORGANIZATION_MODEL_POLICY_MESSAGE = USER_FACING_ERRORS.organizationPolicy;

/**
 * The organization's model policy could not be applied: the policy read failed, or the stored document no longer parses and
 * states no model list. Not "no policy": the call is refused, never sent unrestricted. A `NoAllowedUtilityModelError`, so a
 * background step skips like one whose rules allow no model.
 */
export class OrganizationModelPolicyError extends NoAllowedUtilityModelError {
    constructor() {
        super();
        this.message = ORGANIZATION_MODEL_POLICY_MESSAGE;
        this.name = "OrganizationModelPolicyError";
    }
}

/**
 * The space a call is made in, which decides whether an organization's model list applies to it. REQUIRED at every call, so a
 * caller cannot skip the organization by omission: `null` is a personal run, and reads nothing more.
 *
 * `organizationId`: the run's space (`policyOrganizationOf`: the thread's organization, else the one the run started in).
 * `organizationUnknown`: the space could not be confirmed (`readSessionOrganization`) and the call has none of its own: no
 * organization's list can be ruled out, so the call is refused (fails closed).
 * `policyUserId`: whose membership decides whether the policy applies (the thread's owner for a run on a thread, so a
 * collaborator outside the organization does not lift it); the caller's own by default.
 * `planUserId`: whose plan opens paid-plan models when that is not the rules' owner.
 */
export interface PolicySpace {
    organizationId: string | null;
    organizationUnknown?: true;
    planUserId?: string;
    policyUserId?: string;
}

/**
 * The space of a per-user job on the person's own data (memory import, schedule ideas, retrieval's own rules): no organization's list
 * applies to it, and it reads no policy. A job that could carry an organization's content (the daily brief, nightly reflection, a
 * shared collection's file) does not use it: it leaves that content out or takes the organization's space (`auth/AGENTS.md`).
 */
export const PERSONAL_SPACE: PolicySpace = { organizationId: null };

/** The space of a call made on a thread already read (`policyOrganizationOf`), judged by the thread's owner's membership. */
export const spaceOfThread = (
    thread: Parameters<typeof policyOrganizationOf>[0] & { userId?: string },
    startedIn?: string | null,
    sessionUnknown?: boolean,
): PolicySpace => {
    const organizationId = policyOrganizationOf(thread, startedIn);

    return {
        organizationId,
        ...(organizationId === null && sessionUnknown === true && { organizationUnknown: true as const }),
        ...(thread.userId !== undefined && { policyUserId: thread.userId }),
    };
};

/** The space of a call that names no thread: the session's organization the HTTP route read (`sessionOrganizationArgs`), or that it is unknown. */
export const spaceOfSession = (session: { organizationId?: string | null; sessionOrganizationUnknown?: boolean }): PolicySpace => {
    return {
        organizationId: session.organizationId ?? null,
        ...(!session.organizationId && session.sessionOrganizationUnknown === true && { organizationUnknown: true as const }),
    };
};

/**
 * The space of a call made on a thread (`policyOrganizationOf`: the thread's organization, else the one the run started in),
 * judged by the thread's owner's membership. A thread that cannot be read is a failed lookup, never a personal chat.
 */
export const threadPolicySpace = async (
    ctx: Pick<ActionCtx, "runQuery">,
    threadId: string,
    startedIn?: string | null,
    planUserId?: string,
    sessionUnknown?: boolean,
): Promise<PolicySpace> => {
    const thread = await ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> }).catch(() => undefined);

    if (!thread) {
        throw new OrganizationModelPolicyError();
    }

    return { ...spaceOfThread(thread, startedIn, sessionUnknown), ...(planUserId && { planUserId }) };
};

/**
 * The space of a job that runs on a person's OWN shard for a chat that may live on another (a collaborator's memory job: the chat is
 * the owner's, on the owner's shard). A chat found on this shard decides, as for any run: its own organization first, and `given` (the
 * organization the run STARTED in, which only fills a chat with none) after it. A chat that is not here is on another shard, so the
 * space the run resolved and handed the job (`given`: `organizationId`, and `policyUserId` the chat's owner) is used as it is, and with
 * none the chat was personal, unless the run could not confirm its session's organization (`sessionOrganizationUnknown`): a chat with
 * none of its own is then unplaced, and the job is refused. Only a read that fails is refused.
 */
export const jobPolicySpace = async (
    ctx: Pick<ActionCtx, "runQuery">,
    threadId: string,
    given: { organizationId?: string | null; policyUserId?: string; sessionOrganizationUnknown?: boolean },
): Promise<PolicySpace> => {
    const thread = await ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> }).catch(() => {
        throw new OrganizationModelPolicyError();
    });

    if (thread) {
        return spaceOfThread(thread, given.organizationId, given.sessionOrganizationUnknown);
    }

    return {
        organizationId: given.organizationId ?? null,
        ...(!given.organizationId && given.sessionOrganizationUnknown === true && { organizationUnknown: true as const }),
        ...(given.organizationId && given.policyUserId && { policyUserId: given.policyUserId }),
    };
};
