/**
 * The writes of the suggestion queue, as plain functions over `ctx.db`: the skill and rule-file procedures decide who may act, then
 * call these.
 *
 * `contentProposals` is the header (no text a person wrote); `contentProposalBodies` holds the text, one row per header, read only
 * for the diff and the accept and never changed. A header leaves `pending` once, by a `patchIf` on that state and on the claim read,
 * so of two deciders one wins; an accept claims before it writes the item. Each history row about a suggestion names its writer as
 * the subject.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { SharingEventKind } from "../sharing-history/events";
import { recordSharingEventAfterWrite } from "../sharing-history/record";
import { CLAIM_TTL_MS } from "./limits";

export type Proposal = Doc<"contentProposals">;

export type ProposalStatus = Proposal["status"];

export type DecidedStatus = Exclude<ProposalStatus, "pending">;

export const DECIDED_STATUSES: DecidedStatus[] = ["accepted", "expired", "rejected", "stale", "void", "withdrawn"];

export type NewProposal = Pick<Proposal, "baseRevision" | "contentHash" | "itemId" | "itemRef" | "kind" | "op" | "organizationId" | "ownerId" | "proposerId">;

export const insertProposal = async (ctx: Pick<MutationCtx, "db" | "now">, proposal: NewProposal, body: string): Promise<Id<"contentProposals">> => {
    const id = (await ctx.db.insert("contentProposals", {
        ...proposal,
        bodyBytes: new TextEncoder().encode(body).length,
        claimedAt: 0,
        createdAt: ctx.now,
        status: "pending",
    })) as Id<"contentProposals">;

    await ctx.db.insert("contentProposalBodies", { body, proposalId: id });

    return id;
};

export const findProposalBody = async (ctx: Pick<QueryCtx, "db">, proposalId: Id<"contentProposals">): Promise<Doc<"contentProposalBodies"> | null> =>
    await ctx.db.contentProposalBodies.findFirst({ consistency: "primary", where: { proposalId } });

export const deleteProposalBody = async (ctx: Pick<MutationCtx, "db">, proposalId: Id<"contentProposals">): Promise<void> => {
    const body = await findProposalBody(ctx, proposalId);

    if (body) {
        await ctx.db.delete("contentProposalBodies", body._id);
    }
};

/** Whether an accept is applying this suggestion right now. */
export const isClaimed = (proposal: Pick<Proposal, "claimedAt">, now: number): boolean => proposal.claimedAt > 0 && now - proposal.claimedAt < CLAIM_TTL_MS;

/**
 * Claims a pending suggestion for an accept, before the item is written: the claim read must still stand. `false` when another
 * decision or claim got there first.
 */
export const claimProposal = async (ctx: Pick<MutationCtx, "db" | "now">, proposal: Pick<Proposal, "_id" | "claimedAt">): Promise<boolean> => {
    const { applied } = await ctx.db.patchIf("contentProposals", proposal._id, {
        patch: { claimedAt: ctx.now },
        where: { claimedAt: proposal.claimedAt, status: "pending" },
    });

    return applied;
};

/** Gives a claim back after the item's write was refused. */
export const releaseProposal = async (ctx: Pick<MutationCtx, "db">, proposalId: Id<"contentProposals">): Promise<void> => {
    await ctx.db.patch("contentProposals", proposalId, { claimedAt: 0 });
};

/**
 * Moves a pending suggestion to its decision, once: `false` when someone else decided or claimed it since `claimedAt` was read.
 * `keepBodyFor` is how long its text stays readable; with none it is deleted now, and a delete that fails is left to the sweep.
 */
export const settleProposal = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    proposal: Pick<Proposal, "_id" | "claimedAt">,
    { decidedBy, keepBodyFor, status }: { decidedBy: string; keepBodyFor?: number; status: DecidedStatus },
): Promise<boolean> => {
    const { applied } = await ctx.db.patchIf("contentProposals", proposal._id, {
        patch: { bodyDeleteAt: ctx.now + (keepBodyFor ?? 0), decidedAt: ctx.now, decidedBy, status },
        where: { claimedAt: proposal.claimedAt, status: "pending" },
    });

    if (applied && keepBodyFor === undefined) {
        await deleteProposalBody(ctx, proposal._id);
        await ctx.db.patch("contentProposals", proposal._id, { bodyDeleteAt: 0 });
    }

    return applied;
};

/** One history row about a suggestion, after the change it records. */
export const recordProposalEvent = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    proposal: Pick<Proposal, "itemId" | "itemRef" | "kind" | "organizationId" | "ownerId" | "proposerId">,
    { actorId, id, kind, viaAdmin }: { actorId: string; id: Id<"contentProposals">; kind: SharingEventKind; viaAdmin?: boolean },
): Promise<void> => {
    await recordSharingEventAfterWrite(ctx, {
        actorId,
        itemId: proposal.itemId,
        itemKind: proposal.kind,
        kind,
        organizationId: proposal.organizationId,
        ownerId: proposal.ownerId,
        proposalId: id,
        subjectId: proposal.proposerId,
        viaAdmin,
        ...(proposal.itemRef !== undefined && { itemRef: proposal.itemRef }),
        // A rule file's item is its project.
        ...(proposal.kind === "ruleFile" && { projectId: proposal.itemId }),
    });
};
