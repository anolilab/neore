/**
 * The work on the suggestion queue nobody asks for: voiding an item's pending suggestions when it stops taking them, the daily sweep
 * (expiry, text past its keep time, headers past retention, what an item no longer takes) and a deleted organization's rows. Each call handles one page of one
 * kind of work, so it stays inside the Worker's D1 statement budget, and schedules itself again while there may be more.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import { CLEANUP_RETRY } from "../agent/thread-search-triggers";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { runAfterWithRetry } from "../lib/shard-scheduler";
import { MAX_LENGTH } from "../lib/validators";
import { SYSTEM_ACTOR } from "../sharing-history/events";
import { ruleFileSuggestionApplied } from "../projects/rule-file-proposal-content";
import { readProjectRuleFiles } from "../projects/rule-file-rows";
import { suggestionApplied, takesSuggestion } from "../skills/proposal-content";
import { BODY_KEEP_MS, CLAIM_TTL_MS, HEADER_RETENTION_MS, PENDING_TTL_MS } from "./limits";
import { DECIDED_STATUSES, deleteProposalBody, isClaimed, type Proposal, recordProposalEvent, settleProposal } from "./rows";

const proposalsLogger = logger.scope("content-proposals");

export const VOID_PAGE = 4;
export const EXPIRE_PAGE = 4;
export const BODY_PAGE = 6;
export const RETENTION_PAGE = 8;
export const ORGANIZATION_ERASE_PAGE = 8;

/** Whether the item holds what a claimed suggestion asked for. */
const itemHolds = async (ctx: MutationCtx, proposal: Proposal): Promise<boolean> => {
    if (proposal.kind === "skill") {
        const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: proposal.itemId as Id<"skills"> } });

        return skill !== null && (await suggestionApplied(skill, proposal));
    }

    const project = await ctx.db.projects.findFirst({ consistency: "primary", where: { _id: proposal.itemId as Id<"projects"> } });

    return project !== null && (await ruleFileSuggestionApplied(await readProjectRuleFiles(ctx, project, { primary: true }), proposal));
};

/**
 * Ends a pending suggestion nobody decided, as `status`; one an accept wrote and never marked is marked accepted instead. `false`
 * while an accept holds it: a later run takes it.
 */
const endUndecided = async (ctx: MutationCtx, proposal: Proposal, status: "expired" | "void"): Promise<boolean> => {
    if (isClaimed(proposal, ctx.now)) {
        return false;
    }

    // Only a claimed one can have been written.
    const accepted = proposal.claimedAt > 0 && (await itemHolds(ctx, proposal));
    const settled = await settleProposal(ctx, proposal, {
        decidedBy: SYSTEM_ACTOR,
        ...(accepted ? { keepBodyFor: BODY_KEEP_MS, status: "accepted" as const } : { status }),
    });

    if (settled && (accepted || status === "expired")) {
        const kind = accepted ? "proposal.accepted" : "proposal.expired";

        await recordProposalEvent(ctx, proposal, { actorId: SYSTEM_ACTOR, id: proposal._id, kind });
    }

    return settled;
};

/** Voids the suggestions pending on an item since before `before`: it no longer takes them. */
export const voidItemProposals = internalMutation
    .input({ before: v.number(), itemId: v.string().max(MAX_LENGTH.id), kind: v.union(v.literal("skill"), v.literal("ruleFile")) })
    .output(v.null())
    .mutation(async ({ args: { before, itemId, kind }, ctx }) => {
        const { page } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: VOID_PAGE,
            where: { createdAt: { lte: before }, itemId, kind, status: "pending" },
        });

        let ended = 0;

        for (const proposal of page) {
            ended += (await endUndecided(ctx, proposal, "void")) ? 1 : 0;
        }

        // At once while there is more and every one ended. One that did not is being applied, or was claimed while this ran: it is
        // taken again once a claim has lapsed, with the same cutoff.
        const isHeld = ended < page.length;

        if (isHeld || page.length >= VOID_PAGE) {
            const delay = isHeld ? CLAIM_TTL_MS : 0;

            await runAfterWithRetry(ctx.scheduler, delay, internal.content_proposals.jobs.voidItemProposals, { before, itemId, kind }, CLEANUP_RETRY);
        }

        return null;
    });

export const sweepContentProposals = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const again = async (): Promise<null> => {
            await ctx.scheduler.runAfter(0, internal.content_proposals.jobs.sweepContentProposals, {});

            return null;
        };
        const { page: overdue } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: EXPIRE_PAGE,
            where: { createdAt: { lt: ctx.now - PENDING_TTL_MS }, status: "pending" },
        });

        let ended = 0;

        for (const proposal of overdue) {
            ended += (await endUndecided(ctx, proposal, "expired")) ? 1 : 0;
        }

        if (ended > 0) {
            return await again();
        }

        const { page: due } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: BODY_PAGE,
            where: { bodyDeleteAt: { gt: 0, lte: ctx.now } },
        });

        for (const proposal of due) {
            await deleteProposalBody(ctx, proposal._id);
            await ctx.db.patch("contentProposals", proposal._id, { bodyDeleteAt: 0 });
        }

        if (due.length > 0) {
            return await again();
        }

        const { page: old } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: RETENTION_PAGE,
            where: { createdAt: { lt: ctx.now - HEADER_RETENTION_MS }, status: { in: DECIDED_STATUSES } },
        });

        for (const proposal of old) {
            await deleteProposalBody(ctx, proposal._id);
            await ctx.db.delete("contentProposals", proposal._id);
        }

        if (old.length > 0) {
            return await again();
        }

        await ctx.scheduler.runAfter(0, internal.content_proposals.jobs.voidUntakenProposals, {});

        return null;
    });

/** Whether the item still takes this suggestion: shared with the organization it was made in, at level `suggest`. */
const stillTakes = async (ctx: MutationCtx, proposal: Proposal): Promise<boolean> => {
    if (proposal.kind === "skill") {
        const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: proposal.itemId as Id<"skills"> } });

        return skill !== null && takesSuggestion(skill, proposal);
    }

    const project = await ctx.db.projects.findFirst({ consistency: "primary", where: { _id: proposal.itemId as Id<"projects"> } });

    return project !== null && project.ruleFileOrgAccess === "suggest" && project.organizationId === proposal.organizationId;
};

/**
 * Voids what is pending on an item that no longer takes it. The job queued where that happens is lost when the mutation fails after
 * the item's row is written, and can pass over one being applied: this daily walk, a page a call, settles both.
 */
export const voidUntakenProposals = internalMutation
    .input({ cursor: v.optional(v.string()) })
    .output(v.null())
    .mutation(async ({ args: { cursor }, ctx }) => {
        const { continueCursor, isDone, page } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            cursor: cursor ?? null,
            limit: VOID_PAGE,
            // By the index's second column, so a later page starts where this one ended instead of re-reading every pending row.
            orderBy: [{ createdAt: "asc" }],
            where: { status: "pending" },
        });

        for (const proposal of page) {
            if (!(await stillTakes(ctx, proposal))) {
                await endUndecided(ctx, proposal, "void");
            }
        }

        if (!isDone && continueCursor !== null) {
            await ctx.scheduler.runAfter(0, internal.content_proposals.jobs.voidUntakenProposals, { cursor: continueCursor });
        }

        return null;
    });

/** A deleted project's rule-file suggestions, a page a call. Safe to run twice. */
export const eraseProposalsOfProject = internalMutation
    .input({ projectId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { projectId }, ctx }) => {
        const { page } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: ORGANIZATION_ERASE_PAGE,
            where: { itemId: projectId, kind: "ruleFile" },
        });

        for (const proposal of page) {
            await deleteProposalBody(ctx, proposal._id);
            await ctx.db.delete("contentProposals", proposal._id);
        }

        if (page.length >= ORGANIZATION_ERASE_PAGE) {
            await ctx.scheduler.runAfter(0, internal.content_proposals.jobs.eraseProposalsOfProject, { projectId });
        }

        return null;
    });

/** A deleted organization's suggestions, a page a call. Safe to run twice. */
export const eraseProposalsOfOrganization = internalMutation
    .input({ organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { organizationId }, ctx }) => {
        const { page } = await ctx.db.contentProposals.findMany({ consistency: "primary", limit: ORGANIZATION_ERASE_PAGE, where: { organizationId } });

        for (const proposal of page) {
            await deleteProposalBody(ctx, proposal._id);
            await ctx.db.delete("contentProposals", proposal._id);
        }

        if (page.length >= ORGANIZATION_ERASE_PAGE) {
            await ctx.scheduler.runAfter(0, internal.content_proposals.jobs.eraseProposalsOfOrganization, { organizationId });
        }

        return null;
    });

/** Queues {@link eraseProposalsOfOrganization} from better-auth's delete route. Never throws. */
export const queueOrganizationProposalsErase = async (organizationId: string): Promise<void> => {
    try {
        await enqueueJob(internal.content_proposals.jobs.eraseProposalsOfOrganization, { organizationId }, { shardKey: ROOT_SHARD_KEY });
    } catch (error) {
        proposalsLogger.error("Queueing a deleted organization's suggestion removal failed", { error, organizationId });
    }
};
