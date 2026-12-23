/**
 * The writes of the suggestion queue, as plain functions over `ctx.db`: the skill and rule-file procedures decide who may act, then
 * call these.
 *
 * `contentProposals` is the header (no text a person wrote); `contentProposalBodies` holds the text, one row per header, read only
 * for the diff and the accept and never changed. A header leaves `pending` once, by a `patchIf` on that state, so of two deciders one
 * wins. Each history row about a suggestion names its writer as the subject.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { SharingEventKind } from "../sharing-history/events";
import { recordSharingEventAfterWrite } from "../sharing-history/record";

export type Proposal = Doc<"contentProposals">;

export type ProposalStatus = Proposal["status"];

export type DecidedStatus = Exclude<ProposalStatus, "pending">;

export const DECIDED_STATUSES: DecidedStatus[] = ["accepted", "expired", "rejected", "stale", "void", "withdrawn"];

export type NewProposal = Pick<Proposal, "baseRevision" | "contentHash" | "itemId" | "itemRef" | "kind" | "op" | "organizationId" | "ownerId" | "proposerId">;

export const insertProposal = async (ctx: Pick<MutationCtx, "db" | "now">, proposal: NewProposal, body: string): Promise<Id<"contentProposals">> => {
    const id = (await ctx.db.insert("contentProposals", {
        ...proposal,
        bodyBytes: new TextEncoder().encode(body).length,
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

/**
 * Moves a pending suggestion to its decision, once: `false` when someone else decided it first. `keepBodyFor` is how long its text
 * stays readable; with none it is deleted now.
 */
export const settleProposal = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    proposalId: Id<"contentProposals">,
    { decidedBy, keepBodyFor, status }: { decidedBy: string; keepBodyFor?: number; status: DecidedStatus },
): Promise<boolean> => {
    const { applied } = await ctx.db.patchIf("contentProposals", proposalId, {
        patch: { bodyDeleteAt: keepBodyFor === undefined ? 0 : ctx.now + keepBodyFor, decidedAt: ctx.now, decidedBy, status },
        where: { status: "pending" },
    });

    if (applied && keepBodyFor === undefined) {
        await deleteProposalBody(ctx, proposalId);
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
