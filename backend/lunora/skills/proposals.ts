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
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { readUserProfiles } from "../chat/lib/thread-participants";
import { BODY_KEEP_MS, MAX_PROPOSAL_BODY_BYTES, PENDING_PER_ITEM, PENDING_PER_PERSON, PENDING_TTL_MS } from "../content-proposals/limits";
import {
    claimProposal,
    findProposalBody,
    insertProposal,
    isClaimed,
    type Proposal,
    recordProposalEvent,
    releaseProposal,
    settleProposal,
} from "../content-proposals/rows";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { authMutation, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { SYSTEM_ACTOR } from "../sharing-history/events";
import { viaAdminOf } from "../sharing-history/record";
import { canReadSkill, canSuggestSkill, canWriteSkill, changesSkillTools, isSkillEditorRole, sameSkillValue } from "./access";
import { invalidateSkillsCache } from "./cache";
import { contentHashOf, revisionOf, type SuggestedContent, suggestionApplied, takesSuggestion, versionOf } from "./proposal-content";
import { vSkillConfigInput } from "./validators";

const IMPERSONATING = "Suggestions cannot be made or decided while impersonating";

/** Suggestions one list answers. */
const LIST_LIMIT = PENDING_PER_PERSON;
/** An organization admin's inbox spans every shared skill, so it reads further than one person's or one skill's list. */
const INBOX_LIMIT = 200;

type Skill = Doc<"skills">;

interface Suggestion extends SuggestedContent {
    note?: string;
}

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

/** The history row and the queue's mark for a suggestion the skill now holds. */
const markAccepted = async (
    ctx: MutationCtx,
    proposal: Pick<Proposal, "_id" | "claimedAt" | "itemId" | "itemRef" | "kind" | "organizationId" | "ownerId" | "proposerId">,
    approverId: string,
    viaAdmin: boolean,
): Promise<void> => {
    if (await settleProposal(ctx, proposal, { decidedBy: approverId, keepBodyFor: BODY_KEEP_MS, status: "accepted" })) {
        await recordProposalEvent(ctx, proposal, { actorId: approverId, id: proposal._id, kind: "proposal.accepted", viaAdmin });
    }
};

export const createSkillProposal = authMutation
    .use(refuseImpersonated(IMPERSONATING))
    .use(rateLimit("skills/update"))
    .input({
        /** The skill's version the suggester started from: a text written against an older one would undo what came since. */
        baseVersion: v.number(),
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
    .mutation(async ({ args: { baseVersion, config, instructions, note, skillId, variables }, ctx }) => {
        const { userId } = ctx.user;
        const subject = subjectOf(ctx.user);
        const skill = await readableSkill(ctx, skillId, subject);

        if (!canSuggestSkill(skill, subject) || !skill.organizationId) {
            throw new LunoraError("FORBIDDEN", "This skill does not take suggestions from you");
        }

        if (skill.pluginInstallId || skill.source.type === "plugin") {
            throw new LunoraError("BAD_REQUEST", "A skill installed by a plugin takes no suggestions");
        }

        if (versionOf(skill) !== baseVersion) {
            throw new LunoraError("CONFLICT", "The skill changed while you were writing. Reload it and suggest again.");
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

        // One an accept holds is not withdrawn from under it.
        if (replaced.some((proposal) => isClaimed(proposal, ctx.now))) {
            throw new LunoraError("CONFLICT", "Your earlier suggestion is being applied. Try again in a moment.");
        }

        // One pending suggestion per person per item: the new one withdraws the old.
        for (const proposal of replaced) {
            // An accept that wrote the skill and stopped before the mark is finished, not withdrawn.
            if (await suggestionApplied(skill, proposal)) {
                await markAccepted(ctx, proposal, SYSTEM_ACTOR, false);
            } else if (await settleProposal(ctx, proposal, { decidedBy: userId, status: "withdrawn" })) {
                await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.withdrawn" });
            } else {
                // Claimed or decided since it was read: a new one beside one being applied would already be out of date.
                throw new LunoraError("CONFLICT", "Your earlier suggestion is being applied. Try again in a moment.");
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

const findPending = async (ctx: Pick<QueryCtx, "db">, where: object, limit: number): Promise<Proposal[]> => {
    const { page } = await ctx.db.contentProposals.findMany({ consistency: "primary", limit, orderBy: [{ createdAt: "desc" }], where: where as never });

    return page;
};

/**
 * The pending suggestions the caller may have to decide, across skills: on their own, and as an admin of the active organization on
 * its shared skills. Two reads, so a busy organization never pushes the caller's own out of the page. The membership is read again on
 * the primary, so a replica never shows a demoted admin the queue. A skill just unshared keeps its headers until the void job runs.
 */
const readInbox = async (ctx: QueryCtx, subject: ReturnType<typeof subjectOf>): Promise<Proposal[]> => {
    const { organizationId, organizationRole, userId } = subject;
    const own = await findPending(ctx, { kind: "skill", ownerId: userId, status: "pending" }, INBOX_LIMIT);
    const member =
        organizationId !== undefined && isSkillEditorRole(organizationRole)
            ? await getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary")
            : null;

    if (!member || !isSkillEditorRole(member.role)) {
        return own;
    }

    const shared = await findPending(ctx, { kind: "skill", organizationId, status: "pending" }, INBOX_LIMIT);
    const byId = new Map([...own, ...shared].map((row) => [row._id, row]));

    return [...byId.values()].toSorted((a, b) => b.createdAt - a.createdAt);
};

/**
 * With a skill: what is pending on it for someone who may decide, else the caller's own suggestions for it. Without one: the caller's
 * inbox (`readInbox`). Headers only, never the suggested text.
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
        const subject = subjectOf(ctx.user);
        let approver = true;
        let page: Proposal[];

        if (skillId === undefined) {
            page = await readInbox(ctx, subject);
        } else {
            approver = canWriteSkill(await readableSkill(ctx, skillId, subject), subject);
            page = await findPending(
                ctx,
                approver ? { itemId: skillId, kind: "skill", status: "pending" } : { itemId: skillId, kind: "skill", proposerId: userId },
                LIST_LIMIT,
            );
        }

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
            // Not one an accept wrote and never marked: accepting it again finishes it.
            stale:
                proposal.status === "pending" && readable && (await revisionOf(skill)) !== proposal.baseRevision && !(await suggestionApplied(skill, proposal)),
            status: proposal.status,
            ...(suggestion !== undefined && { suggestion }),
        };
    });

/** The skill's revision for an accepted suggestion, on the approver's shard, as for an administrator's edit. */
const keepRevision = async (ctx: MutationCtx, skill: Skill, proposal: Proposal, next: SuggestedContent, version: number, approverId: string): Promise<void> => {
    await ctx.db.insert("skillHistory", {
        changeType: "suggestion",
        config: next.config,
        createdAt: ctx.now,
        instructions: next.instructions ?? skill.instructions,
        note: `Suggestion ${proposal._id}`,
        skillId: skill._id,
        userId: approverId,
        variables: next.variables,
        version,
    });
};

/**
 * Applies an accepted suggestion with ONE guarded write, after claiming it, so a reject or withdraw meanwhile loses. A `patchIf`
 * retries on its own up to many rounds, each reading the whole row, so it is never wrapped in a loop here: losing is answered as
 * CONFLICT, with the claim given back.
 */
const applySuggestion = async (ctx: MutationCtx, skill: Skill, proposal: Proposal, suggestion: Suggestion, approverId: string): Promise<void> => {
    if (!(await claimProposal(ctx, proposal))) {
        throw new LunoraError("CONFLICT", "This suggestion was already decided");
    }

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
                // The suggester's words, in one write with them: runs read the skill as another's from now on (`executor.ts#skillsHoldOthersText`).
                ...(skill.othersWroteAt === undefined && { othersWroteAt: ctx.now }),
                updatedAt: ctx.now,
            },
            // Still taking this suggestion: an owner lowering the level or unsharing does not move the version.
            where: {
                currentVersion: skill.currentVersion ?? null,
                orgAccess: "suggest",
                organizationId: proposal.organizationId,
                suggestingSince: skill.suggestingSince ?? null,
                visibility: "organization",
            },
        });
    } catch (error) {
        await releaseProposal(ctx, proposal._id);

        if ((error as { code?: string }).code === "occ") {
            throw conflict;
        }

        throw error;
    }

    if (!result.applied) {
        await releaseProposal(ctx, proposal._id);

        throw conflict;
    }

    await keepRevision(ctx, skill, proposal, applied(skill, suggestion), version, approverId);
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

        if (decision === "withdraw" && !isMine) {
            throw new LunoraError("FORBIDDEN", "Only the person who suggested it can withdraw it");
        }

        if (decision !== "withdraw") {
            if (isMine) {
                throw new LunoraError("FORBIDDEN", "You cannot decide your own suggestion");
            }

            if (!approver) {
                throw new LunoraError("NOT_FOUND", "Suggestion not found");
            }
        }

        if (proposal.status !== "pending") {
            throw alreadyDecided;
        }

        if (isClaimed(proposal, ctx.now)) {
            throw new LunoraError("CONFLICT", "This suggestion is being applied. Try again in a moment.");
        }

        // An accept that wrote the skill and stopped before the mark: whatever is asked now, it is applied. Finish it without
        // writing the skill again; its revision rolled back with that accept, so keep it here.
        if (skill && (await suggestionApplied(skill, proposal))) {
            const approverId = approver ? userId : SYSTEM_ACTOR;

            if (approver) {
                await keepRevision(ctx, skill, proposal, skill, versionOf(skill), userId);
            }

            await markAccepted(ctx, proposal, approverId, viaAdmin);

            return { status: "accepted" as const };
        }

        if (decision === "withdraw") {
            if (!(await settleProposal(ctx, proposal, { decidedBy: userId, status: "withdrawn" }))) {
                throw alreadyDecided;
            }

            await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.withdrawn", viaAdmin });

            return { status: "withdrawn" as const };
        }

        if (!skill) {
            throw new LunoraError("NOT_FOUND", "Suggestion not found");
        }

        // It stopped taking suggestions since, perhaps to start again; the void job may not have run yet.
        if (!takesSuggestion(skill, proposal)) {
            if (!(await settleProposal(ctx, proposal, { decidedBy: SYSTEM_ACTOR, status: "void" }))) {
                throw alreadyDecided;
            }

            return { status: "void" as const };
        }

        if (ctx.now - proposal.createdAt > PENDING_TTL_MS) {
            if (!(await settleProposal(ctx, proposal, { decidedBy: SYSTEM_ACTOR, status: "expired" }))) {
                throw alreadyDecided;
            }

            await recordProposalEvent(ctx, proposal, { actorId: SYSTEM_ACTOR, id: proposal._id, kind: "proposal.expired" });

            return { status: "expired" as const };
        }

        if (decision === "reject") {
            if (!(await settleProposal(ctx, proposal, { decidedBy: userId, keepBodyFor: BODY_KEEP_MS, status: "rejected" }))) {
                throw alreadyDecided;
            }

            await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.rejected", viaAdmin });

            return { status: "rejected" as const };
        }

        if ((await revisionOf(skill)) !== proposal.baseRevision) {
            if (!(await settleProposal(ctx, proposal, { decidedBy: userId, keepBodyFor: BODY_KEEP_MS, status: "stale" }))) {
                throw alreadyDecided;
            }

            await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.stale", viaAdmin });

            return { status: "stale" as const };
        }

        const suggestion = await readSuggestion(ctx, proposal._id);

        if (!suggestion) {
            throw new LunoraError("NOT_FOUND", "Suggestion not found");
        }

        await applySuggestion(ctx, skill, proposal, suggestion, userId);
        await markAccepted(ctx, { ...proposal, claimedAt: ctx.now }, userId, viaAdmin);
        await invalidateSkillsCache(ctx, userId);
        await invalidateSkillsCache(ctx, skill.userId);

        return { status: "accepted" as const };
    });
