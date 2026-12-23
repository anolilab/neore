/**
 * Suggested changes to an organization skill at access level `suggest`: a member offers one, whoever may write the skill accepts or
 * rejects it, the proposer may withdraw it. The queue's rows and states are `content-proposals/`.
 *
 * A suggestion carries only the fields that move the skill's version (instructions, variables, config), never its tools, and is
 * bound to the revision it was written against: the version and a hash of those fields. A skill that moved since makes it stale.
 *
 * Every procedure reads the skill on the primary and decides from it before it touches the queue, and returns fields, never rows.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { readUserProfiles } from "../chat/lib/thread-participants";
import { BODY_KEEP_MS, MAX_PROPOSAL_BODY_BYTES, PENDING_PER_ITEM, PENDING_PER_PERSON, PENDING_TTL_MS } from "../content-proposals/limits";
import { findProposalBody, insertProposal, type Proposal, recordProposalEvent, settleProposal } from "../content-proposals/rows";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { authMutation, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { sha256Hex } from "../lib/crypto";
import { MAX_LENGTH } from "../lib/validators";
import { SYSTEM_ACTOR } from "../sharing-history/events";
import { viaAdminOf } from "../sharing-history/record";
import { canonicalSkillValue, canReadSkill, canSuggestSkill, canWriteSkill, changesSkillTools, sameSkillValue, skillVisibility } from "./access";
import { invalidateSkillsCache } from "./cache";
import { vSkillConfigInput } from "./validators";

const IMPERSONATING = "Suggestions cannot be made or decided while impersonating";

/** Suggestions one list answers. */
const LIST_LIMIT = PENDING_PER_PERSON;

type Skill = Doc<"skills">;

/** The fields a suggestion can change: the ones that move a skill's version. */
type SuggestedContent = Partial<Pick<Skill, "config" | "instructions" | "variables">>;

interface Suggestion extends SuggestedContent {
    note?: string;
}

const contentHashOf = async (content: SuggestedContent): Promise<string> =>
    await sha256Hex(canonicalSkillValue({ config: content.config, instructions: content.instructions, variables: content.variables }));

const versionOf = (skill: Pick<Skill, "currentVersion">): number => skill.currentVersion || 1;

const revisionOf = async (skill: Skill): Promise<string> => `${String(versionOf(skill))}:${await contentHashOf(skill)}`;

/** What the skill would hold after the suggestion. */
const applied = (skill: Skill, suggestion: Suggestion): SuggestedContent => {
    return {
        config: suggestion.config ?? skill.config,
        instructions: suggestion.instructions ?? skill.instructions,
        variables: suggestion.variables ?? skill.variables,
    };
};

const subjectOf = (user: { activeOrganization?: { id: string; role: string } | null; userId: string }) => {
    return { organizationId: user.activeOrganization?.id, organizationRole: user.activeOrganization?.role, userId: user.userId };
};

/** The skill on the primary, NOT_FOUND for one the caller cannot read: a probe learns nothing of another's skill. */
const readableSkill = async (ctx: Pick<QueryCtx, "db">, skillId: string, subject: ReturnType<typeof subjectOf>): Promise<Skill> => {
    const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: skillId as Id<"skills"> } });

    if (!skill || !canReadSkill(skill, subject)) {
        throw new LunoraError("NOT_FOUND", "Skill not found");
    }

    return skill;
};

const findSkillProposal = async (ctx: Pick<QueryCtx, "db">, proposalId: Id<"contentProposals">): Promise<Proposal> => {
    const proposal = await ctx.db.contentProposals.findFirst({ consistency: "primary", where: { _id: proposalId } });

    if (!proposal || proposal.kind !== "skill") {
        throw new LunoraError("NOT_FOUND", "Suggestion not found");
    }

    return proposal;
};

const readSuggestion = async (ctx: Pick<QueryCtx, "db">, proposalId: Id<"contentProposals">): Promise<Suggestion | undefined> => {
    const body = await findProposalBody(ctx, proposalId);

    return body ? (JSON.parse(body.body) as Suggestion) : undefined;
};

export const createSkillProposal = authMutation
    .use(refuseImpersonated(IMPERSONATING))
    .use(rateLimit("skills/update"))
    .input({
        config: v.optional(vSkillConfigInput),
        instructions: v.optional(v.string().max(MAX_LENGTH.document)),
        note: v.optional(v.string().max(MAX_LENGTH.long)),
        skillId: v.id("skills"),
        variables: v.optional(
            v.array(
                v.object({
                    defaultValue: v.optional(v.string().max(MAX_LENGTH.document)),
                    description: v.optional(v.string().max(MAX_LENGTH.long)),
                    name: v.string().check((s) => s.length > 0, { message: "Variable name is required", schema: { minLength: 1 } }),
                    required: v.optional(v.boolean()),
                }),
            ),
        ),
    })
    .output(v.id("contentProposals"))
    .mutation(async ({ args: { config, instructions, note, skillId, variables }, ctx }) => {
        const { userId } = ctx.user;
        const subject = subjectOf(ctx.user);
        const skill = await readableSkill(ctx, skillId, subject);

        if (!canSuggestSkill(skill, subject) || !skill.organizationId) {
            throw new LunoraError("FORBIDDEN", "This skill does not take suggestions from you");
        }

        if (skill.pluginInstallId || skill.source.type === "plugin") {
            throw new LunoraError("BAD_REQUEST", "A skill installed by a plugin takes no suggestions");
        }

        if (config !== undefined && changesSkillTools(skill.config, config)) {
            throw new LunoraError("FORBIDDEN", "Only the owner can change which tools this skill uses");
        }

        const suggestion: Suggestion = {
            ...(config !== undefined && { config }),
            ...(instructions !== undefined && { instructions }),
            ...(note !== undefined && note.length > 0 && { note }),
            ...(variables !== undefined && { variables }),
        };
        const next = applied(skill, suggestion);

        if (sameSkillValue(next, applied(skill, {}))) {
            throw new LunoraError("BAD_REQUEST", "The suggestion changes nothing");
        }

        const body = JSON.stringify(suggestion);

        if (new TextEncoder().encode(body).length > MAX_PROPOSAL_BODY_BYTES) {
            throw new LunoraError("BAD_REQUEST", "This suggestion is too large. Ask the owner to edit the skill.");
        }

        const { page: onItem } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: PENDING_PER_ITEM + 1,
            where: { itemId: skill._id, kind: "skill", status: "pending" },
        });
        const replaced = onItem.filter((proposal) => proposal.proposerId === userId);

        if (onItem.length - replaced.length >= PENDING_PER_ITEM) {
            throw new LunoraError("UNPROCESSABLE", "This skill has too many suggestions waiting");
        }

        const { page: mine } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: PENDING_PER_PERSON + 1,
            where: { proposerId: userId, status: "pending" },
        });

        if (mine.length - replaced.length >= PENDING_PER_PERSON) {
            throw new LunoraError("UNPROCESSABLE", "You have too many suggestions waiting");
        }

        // One pending suggestion per person per item: the new one withdraws the old.
        for (const proposal of replaced) {
            if (await settleProposal(ctx, proposal._id, { decidedBy: userId, status: "withdrawn" })) {
                await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.withdrawn" });
            }
        }

        const proposal = {
            baseRevision: await revisionOf(skill),
            contentHash: await contentHashOf(next),
            itemId: skill._id as string,
            kind: "skill" as const,
            op: "replace" as const,
            organizationId: skill.organizationId,
            ownerId: skill.userId,
            proposerId: userId,
        };
        const id = await insertProposal(ctx, proposal, body);

        await recordProposalEvent(ctx, proposal, { actorId: userId, id, kind: "proposal.requested" });

        return id;
    });

/**
 * With a skill: what is pending on it for someone who may decide, else the caller's own suggestions for it. Without one: everything
 * pending on the caller's own skills. Headers only, never the suggested text.
 */
export const listSkillProposals = authQuery
    .input({ skillId: v.optional(v.id("skills")) })
    .use(rateLimit("library/read"))
    .output(
        v.array(
            v.object({
                canDecide: v.boolean(),
                createdAt: v.number(),
                id: v.id("contentProposals"),
                isMine: v.boolean(),
                proposerName: v.optional(v.string()),
                skillId: v.string(),
                status: v.union(
                    v.literal("pending"),
                    v.literal("accepted"),
                    v.literal("rejected"),
                    v.literal("withdrawn"),
                    v.literal("stale"),
                    v.literal("expired"),
                    v.literal("void"),
                ),
            }),
        ),
    )
    .query(async ({ args: { skillId }, ctx }) => {
        const { userId } = ctx.user;
        let where: object;
        let approver = true;

        if (skillId === undefined) {
            where = { kind: "skill", ownerId: userId, status: "pending" };
        } else {
            const subject = subjectOf(ctx.user);

            approver = canWriteSkill(await readableSkill(ctx, skillId, subject), subject);
            where = approver ? { itemId: skillId, kind: "skill", status: "pending" } : { itemId: skillId, kind: "skill", proposerId: userId };
        }

        const { page } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: LIST_LIMIT,
            orderBy: [{ createdAt: "desc" }],
            where: where as never,
        });
        const profiles = await readUserProfiles(ctx, [
            ...new Set(page.map((row) => row.proposerId).filter((id) => id !== userId && id !== DELETED_USER_MARKER)),
        ]);

        return page.map((row) => {
            const name = profiles.get(row.proposerId)?.name;

            return {
                canDecide: approver && row.status === "pending" && row.proposerId !== userId,
                createdAt: row.createdAt,
                id: row._id,
                isMine: row.proposerId === userId,
                ...(name !== undefined && name.length > 0 && { proposerName: name }),
                skillId: row.itemId,
                status: row.status,
            };
        });
    });

/** One suggestion with its text and what the skill holds now, for the review. The proposer, or someone who may write the skill. */
export const getSkillProposal = authQuery
    .input({ proposalId: v.id("contentProposals") })
    .use(rateLimit("library/read"))
    .output(
        v.object({
            canDecide: v.boolean(),
            createdAt: v.number(),
            current: v.optional(v.object({ config: v.optional(v.any()), instructions: v.string(), name: v.string(), variables: v.optional(v.any()) })),
            isMine: v.boolean(),
            proposerName: v.optional(v.string()),
            skillId: v.string(),
            /** The skill moved since the suggestion was written. */
            stale: v.boolean(),
            status: v.union(
                v.literal("pending"),
                v.literal("accepted"),
                v.literal("rejected"),
                v.literal("withdrawn"),
                v.literal("stale"),
                v.literal("expired"),
                v.literal("void"),
            ),
            suggestion: v.optional(
                v.object({ config: v.optional(v.any()), instructions: v.optional(v.string()), note: v.optional(v.string()), variables: v.optional(v.any()) }),
            ),
        }),
    )
    .query(async ({ args: { proposalId }, ctx }) => {
        const { userId } = ctx.user;
        const subject = subjectOf(ctx.user);
        const proposal = await findSkillProposal(ctx, proposalId);
        const isMine = proposal.proposerId === userId;
        const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: proposal.itemId as Id<"skills"> } });
        const readable = skill !== null && canReadSkill(skill, subject);
        const approver = readable && canWriteSkill(skill, subject);

        if (!isMine && !approver) {
            throw new LunoraError("NOT_FOUND", "Suggestion not found");
        }

        const suggestion = await readSuggestion(ctx, proposal._id);
        const profiles = isMine ? undefined : await readUserProfiles(ctx, [proposal.proposerId]);
        const name = profiles?.get(proposal.proposerId)?.name;

        return {
            canDecide: approver && !isMine && proposal.status === "pending",
            createdAt: proposal.createdAt,
            ...(readable && {
                current: {
                    instructions: skill.instructions,
                    name: skill.name,
                    ...(skill.config !== undefined && { config: skill.config }),
                    ...(skill.variables !== undefined && { variables: skill.variables }),
                },
            }),
            isMine,
            ...(name !== undefined && name.length > 0 && { proposerName: name }),
            skillId: proposal.itemId,
            stale: proposal.status === "pending" && readable && (await revisionOf(skill)) !== proposal.baseRevision,
            status: proposal.status,
            ...(suggestion !== undefined && { suggestion }),
        };
    });

/** The history row and the queue's mark for a suggestion the skill now holds. */
const markAccepted = async (ctx: MutationCtx, proposal: Proposal, approverId: string, viaAdmin: boolean): Promise<void> => {
    if (await settleProposal(ctx, proposal._id, { decidedBy: approverId, keepBodyFor: BODY_KEEP_MS, status: "accepted" })) {
        await recordProposalEvent(ctx, proposal, { actorId: approverId, id: proposal._id, kind: "proposal.accepted", viaAdmin });
    }
};

/**
 * Applies an accepted suggestion with ONE guarded write. A `patchIf` retries on its own up to many rounds, each reading the whole
 * row, so it is never wrapped in a loop here: losing is answered as CONFLICT.
 */
const applySuggestion = async (ctx: MutationCtx, skill: Skill, proposal: Proposal, suggestion: Suggestion, approverId: string): Promise<void> => {
    const version = versionOf(skill) + 1;
    const conflict = new LunoraError("CONFLICT", "The skill changed while you were approving. Try again.");
    let result: { applied: boolean };

    try {
        result = await ctx.db.patchIf("skills", skill._id, {
            patch: {
                ...(suggestion.config !== undefined && { config: suggestion.config }),
                ...(suggestion.instructions !== undefined && { instructions: suggestion.instructions }),
                ...(suggestion.variables !== undefined && { variables: suggestion.variables }),
                currentVersion: version,
                updatedAt: ctx.now,
            },
            where: { currentVersion: skill.currentVersion ?? null },
        });
    } catch (error) {
        if ((error as { code?: string }).code === "occ") {
            throw conflict;
        }

        throw error;
    }

    if (!result.applied) {
        // Someone else moved the skill: either the other decider of this suggestion, or an edit.
        const latest = await findSkillProposal(ctx, proposal._id);

        throw latest.status === "pending" ? conflict : new LunoraError("CONFLICT", "This suggestion was already decided");
    }

    // The approver's shard holds the revision, as for an administrator's edit.
    const next = applied(skill, suggestion);

    await ctx.db.insert("skillHistory", {
        changeType: "suggestion",
        config: next.config,
        createdAt: ctx.now,
        instructions: suggestion.instructions ?? skill.instructions,
        note: `Suggestion ${proposal._id}`,
        skillId: skill._id,
        userId: approverId,
        variables: next.variables,
        version,
    });
};

export const decideSkillProposal = authMutation
    .use(refuseImpersonated(IMPERSONATING))
    .use(rateLimit("skills/update"))
    .input({
        decision: v.union(v.literal("accept"), v.literal("reject"), v.literal("withdraw")),
        proposalId: v.id("contentProposals"),
    })
    .output(
        v.object({
            status: v.union(v.literal("accepted"), v.literal("rejected"), v.literal("withdrawn"), v.literal("stale"), v.literal("expired"), v.literal("void")),
        }),
    )
    .mutation(async ({ args: { decision, proposalId }, ctx }) => {
        const { userId } = ctx.user;
        const subject = subjectOf(ctx.user);
        const viaAdmin = viaAdminOf(ctx.user);
        const proposal = await findSkillProposal(ctx, proposalId);
        const isMine = proposal.proposerId === userId;
        const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: proposal.itemId as Id<"skills"> } });
        const approver = skill !== null && canReadSkill(skill, subject) && canWriteSkill(skill, subject);
        const alreadyDecided = new LunoraError("CONFLICT", "This suggestion was already decided");

        if (!isMine && !approver) {
            throw new LunoraError("NOT_FOUND", "Suggestion not found");
        }

        if (decision === "withdraw") {
            if (!isMine) {
                throw new LunoraError("FORBIDDEN", "Only the person who suggested it can withdraw it");
            }

            if (!(await settleProposal(ctx, proposal._id, { decidedBy: userId, status: "withdrawn" }))) {
                throw alreadyDecided;
            }

            await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.withdrawn", viaAdmin });

            return { status: "withdrawn" as const };
        }

        if (isMine) {
            throw new LunoraError("FORBIDDEN", "You cannot decide your own suggestion");
        }

        if (!skill || !approver) {
            throw new LunoraError("NOT_FOUND", "Suggestion not found");
        }

        if (proposal.status !== "pending") {
            throw alreadyDecided;
        }

        // The void job may not have run yet.
        if (skillVisibility(skill) !== "organization" || skill.organizationId !== proposal.organizationId) {
            await settleProposal(ctx, proposal._id, { decidedBy: SYSTEM_ACTOR, status: "void" });

            return { status: "void" as const };
        }

        if (ctx.now - proposal.createdAt > PENDING_TTL_MS) {
            if (await settleProposal(ctx, proposal._id, { decidedBy: SYSTEM_ACTOR, status: "expired" })) {
                await recordProposalEvent(ctx, proposal, { actorId: SYSTEM_ACTOR, id: proposal._id, kind: "proposal.expired" });
            }

            return { status: "expired" as const };
        }

        if (decision === "reject") {
            if (!(await settleProposal(ctx, proposal._id, { decidedBy: userId, keepBodyFor: BODY_KEEP_MS, status: "rejected" }))) {
                throw alreadyDecided;
            }

            await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.rejected", viaAdmin });

            return { status: "rejected" as const };
        }

        // An accept that wrote the skill and stopped before the mark: finish it without writing again.
        if (versionOf(skill) > Number(proposal.baseRevision.split(":", 1)[0]) && (await contentHashOf(skill)) === proposal.contentHash) {
            await markAccepted(ctx, proposal, userId, viaAdmin);

            return { status: "accepted" as const };
        }

        if ((await revisionOf(skill)) !== proposal.baseRevision) {
            if (await settleProposal(ctx, proposal._id, { decidedBy: userId, keepBodyFor: BODY_KEEP_MS, status: "stale" })) {
                await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.stale", viaAdmin });
            }

            return { status: "stale" as const };
        }

        const suggestion = await readSuggestion(ctx, proposal._id);

        if (!suggestion) {
            throw new LunoraError("NOT_FOUND", "Suggestion not found");
        }

        await applySuggestion(ctx, skill, proposal, suggestion, userId);
        await markAccepted(ctx, proposal, userId, viaAdmin);
        await invalidateSkillsCache(ctx, userId);
        await invalidateSkillsCache(ctx, skill.userId);

        return { status: "accepted" as const };
    });
