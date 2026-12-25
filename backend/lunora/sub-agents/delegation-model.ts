/**
 * Which model a delegation will run on, and whether the person is asked first when it is not the model of the reply that
 * delegates. A role or a skill can carry a model of its own, so a call the person let run unasked (a tool set to run freely, an
 * hour's allow, a chat in full mode) could otherwise move work, and its cost, to another model without a word.
 *
 * The answer is the one the run gets: a role's model, else a skill's, else the delegating reply's, else the default
 * (`execute.ts`, `logic.ts:resolveSubAgentModel`). Admission still judges the role and the skill; this only reads.
 */
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { MODEL_LOOKUP } from "@neore/ai/models";
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { authQuery } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { findSkillBySlug } from "../skills/find-by-slug";
import { isTaskModelAllowed } from "../tasks/logic";
import { resolveSubAgentModel, SUB_AGENT_SKILL_SLUG_MAX } from "./logic";
import { delegationProjectId, effectiveRoleSettings } from "./role-settings";
import type { SubAgentRoleName } from "./roles";
import { vSubAgentRoleName } from "./validators";

interface Delegation {
    organizationId?: string;
    role?: SubAgentRoleName;
    skill?: string;
    threadId: string;
    userId: string;
}

const isAllowed = (modelId: string): boolean => isTaskModelAllowed(modelId, (id) => MODEL_LOOKUP.get(id));

/** The model the delegation names through its role or its skill, or `undefined`: it then runs on the reply's own. */
const namedModel = async (ctx: QueryCtx, { organizationId, role, skill, threadId, userId }: Delegation): Promise<string | undefined> => {
    if (role) {
        const { roles } = await effectiveRoleSettings(ctx, userId, await delegationProjectId(ctx, threadId));
        const model = roles[role]?.model;

        if (model) {
            return model;
        }
    }

    const invoked = skill ? await findSkillBySlug(ctx, userId, skill, organizationId) : null;
    const preferred = invoked?.config?.preferredModel;

    return preferred && isAllowed(preferred) ? preferred : undefined;
};

const delegationArgs = {
    role: v.optional(vSubAgentRoleName),
    skill: v.optional(v.string().max(SUB_AGENT_SKILL_SLUG_MAX)),
};

/** Whether a delegation from `threadId` must ask first: it would run on another model than `parentModel`, and the person has not switched the question off. */
export const asksForOtherModel = internalQuery
    .input({
        ...delegationArgs,
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        parentModel: v.optional(v.string().max(256)),
        threadId: v.string().max(MAX_LENGTH.id),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.boolean())
    .query(async ({ args: { parentModel, ...delegation }, ctx }) => {
        const settings = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", delegation.userId))
            .unique();

        if (settings?.askBeforeOtherModel === false) {
            return false;
        }

        const model = (await namedModel(ctx, delegation)) ?? resolveSubAgentModel({ defaultModel: DEFAULT_CHAT_MODEL, isAllowed, parentModel });

        return model !== parentModel;
    });

/** For the approval card: the model a delegation of the caller's own chat names, `null` when it runs on the chat's. */
export const getDelegationModel = authQuery
    .input({ ...delegationArgs, threadId: v.id("threads") })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { role, skill, threadId }, ctx }) => {
        const { userId } = ctx.user;
        const thread = await ctx.db.get("threads", threadId as Id<"threads">);

        // Only the chat's owner delegates from it, and only they read what their roles and skills name.
        if (thread?.userId !== userId) {
            return null;
        }

        return (await namedModel(ctx, { organizationId: ctx.user.activeOrganization?.id, role, skill, threadId, userId })) ?? null;
    });
