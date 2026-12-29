/**
 * Suggested changes to a project's rule files (access level `suggest`): a member of the project's organization offers one change to
 * one file, the project's OWNER accepts or rejects it, the proposer may withdraw it. The owner stays the one who writes the rules:
 * an accept goes through the owner's own save (`rule-file-save.ts`). The queue's rows and states are `content-proposals/`.
 *
 * Every procedure reads the project on the primary and decides from it before it touches the queue, and returns fields, never rows.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { readUserProfiles } from "../chat/lib/thread-participants";
import { BODY_KEEP_MS, MAX_PROPOSAL_BODY_BYTES, PENDING_PER_ITEM, PENDING_PER_PERSON, PENDING_TTL_MS } from "../content-proposals/limits";
import {
    claimProposal,
    deleteProposalBody,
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
import { removeProposalEvents, viaAdminOf } from "../sharing-history/record";
import { mayEditProject } from "./edit-access";
import { readableProject } from "./functions";
import { MAX_RULE_FILE_LENGTH, MAX_RULE_ID_LENGTH } from "./rule-file-limits";
import {
    ABSENT_FILE,
    applyRuleFileChange,
    changedFileId,
    normalizeRuleFileChange,
    type RuleFileChange,
    ruleFileState,
    ruleFileSuggestionApplied,
    takesRuleFileSuggestion,
} from "./rule-file-proposal-content";
import { readProjectRuleFiles } from "./rule-file-rows";
import { commitRuleFiles, deleteUnderway } from "./rule-file-save";
import { isLegacyContextFile, LEGACY_CONTEXT_RULE_ID, type RuleFile } from "./rule-files";

const IMPERSONATING = "Suggestions cannot be made or decided while impersonating";

/** Patterns one suggested file may carry: loose, `normalizeRuleFiles` names the real limit. */
const RULE_GLOBS_INPUT_MAX = 50;

interface Suggestion {
    file?: RuleFile;
    note?: string;
}

const findRuleFileProposal = async (ctx: Pick<QueryCtx, "db">, proposalId: Id<"contentProposals">): Promise<Proposal> => {
    const proposal = await ctx.db.contentProposals.findFirst({ consistency: "primary", where: { _id: proposalId } });

    if (!proposal || proposal.kind !== "ruleFile") {
        throw new LunoraError("NOT_FOUND", "Suggestion not found");
    }

    return proposal;
};

const readSuggestion = async (ctx: Pick<QueryCtx, "db">, proposalId: Id<"contentProposals">): Promise<Suggestion | undefined> => {
    const body = await findProposalBody(ctx, proposalId);

    return body ? (JSON.parse(body.body) as Suggestion) : undefined;
};

/** The change a stored suggestion asks for. */
const changeOf = (proposal: Pick<Proposal, "itemRef" | "op">, suggestion: Suggestion): RuleFileChange => {
    if (proposal.op === "remove") {
        return { fileId: proposal.itemRef ?? "", op: "remove" };
    }

    if (!suggestion.file) {
        throw new LunoraError("NOT_FOUND", "Suggestion not found");
    }

    return { file: suggestion.file, op: proposal.op };
};

/** The queue's mark and the history row for a suggestion the rule files now hold. */
const markAccepted = async (ctx: MutationCtx, proposal: Proposal, approverId: string, viaAdmin: boolean): Promise<void> => {
    if (await settleProposal(ctx, proposal, { decidedBy: approverId, keepBodyFor: BODY_KEEP_MS, status: "accepted" })) {
        await recordProposalEvent(ctx, proposal, { actorId: approverId, id: proposal._id, kind: "proposal.accepted", viaAdmin });
    }
};

export const createRuleFileProposal = authMutation
    .use(refuseImpersonated(IMPERSONATING))
    .use(rateLimit("projects/update"))
    .input({
        /**
         * The file the suggester started from, for `replace` and `remove`: a change written against an older one would undo what
         * came since.
         */
        base: v.optional(
            v.object({
                content: v.string().max(MAX_RULE_FILE_LENGTH),
                description: v.optional(v.string().max(MAX_LENGTH.short)),
                globs: v.optional(v.array(v.string().max(MAX_LENGTH.short)).max(RULE_GLOBS_INPUT_MAX)),
                id: v.string().max(MAX_RULE_ID_LENGTH),
                mode: v.union(v.literal("always"), v.literal("auto"), v.literal("glob")),
                title: v.string().max(MAX_LENGTH.short),
            }),
        ),
        /** The suggested file for `add` and `replace`. */
        file: v.optional(
            v.object({
                content: v.string().max(MAX_RULE_FILE_LENGTH),
                description: v.optional(v.string().max(MAX_LENGTH.short)),
                globs: v.optional(v.array(v.string().max(MAX_LENGTH.short)).max(RULE_GLOBS_INPUT_MAX)),
                id: v.string().max(MAX_RULE_ID_LENGTH),
                mode: v.union(v.literal("always"), v.literal("auto"), v.literal("glob")),
                title: v.string().max(MAX_LENGTH.short),
            }),
        ),
        fileId: v.string().max(MAX_RULE_ID_LENGTH),
        note: v.optional(v.string().max(MAX_LENGTH.long)),
        op: v.union(v.literal("replace"), v.literal("add"), v.literal("remove")),
        projectId: v.id("projects"),
    })
    .output(v.id("contentProposals"))
    .mutation(async ({ args: { base, file, fileId, note, op, projectId }, ctx }) => {
        const { userId } = ctx.user;
        const project = await readableProject(ctx, projectId, userId, { primary: true });

        if (!project || (await deleteUnderway(ctx, projectId))) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        const { organizationId, userId: ownerId } = project;
        const member = organizationId ? await getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary") : null;

        if (!organizationId || !ownerId || !member || mayEditProject(project, userId) || project.ruleFileOrgAccess !== "suggest") {
            throw new LunoraError("FORBIDDEN", "This project does not take rule-file suggestions from you");
        }

        const current = await readProjectRuleFiles(ctx, project, { primary: true });
        const legacy = current.find((candidate) => isLegacyContextFile(candidate));

        // The legacy text is not a file of the list yet: only the owner's next save makes it one.
        // The reserved id is taken by no new file; once saved, the carried file keeps it and is an ordinary one.
        if (fileId === legacy?.id || (op === "add" && fileId === LEGACY_CONTEXT_RULE_ID)) {
            throw new LunoraError("BAD_REQUEST", "This text can be suggested against once the owner has saved the rule files");
        }

        if (op !== "remove" && file?.id !== fileId) {
            throw new LunoraError("BAD_REQUEST", "The suggested file is missing");
        }

        const baseRevision = await ruleFileState(current, fileId);
        const exists = current.some((candidate) => candidate.id === fileId);
        const startedFrom = base === undefined ? ABSENT_FILE : await ruleFileState([base], fileId);

        if (op === "add" ? exists : !exists || startedFrom !== baseRevision) {
            throw new LunoraError("CONFLICT", "The rule files were changed meanwhile. Reload them and suggest again.");
        }

        const change: RuleFileChange = op === "remove" ? { fileId, op } : { file: file as RuleFile, op };
        const normalized = normalizeRuleFileChange(current, change);
        const suggested = normalized.find((candidate) => candidate.id === fileId);
        const contentHash = await ruleFileState(normalized, fileId);

        if (contentHash === baseRevision) {
            throw new LunoraError("BAD_REQUEST", "The suggestion changes nothing");
        }

        const body = JSON.stringify({ ...(suggested && { file: suggested }), ...(note && { note }) } satisfies Suggestion);

        if (new TextEncoder().encode(body).length > MAX_PROPOSAL_BODY_BYTES) {
            throw new LunoraError("BAD_REQUEST", "This suggestion is too large. Ask the owner to edit the file.");
        }

        const { page: onItem } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: PENDING_PER_ITEM + 1,
            where: { itemId: projectId, kind: "ruleFile", status: "pending" },
        });
        // One pending suggestion per person per file.
        const replaced = onItem.filter((proposal) => proposal.proposerId === userId && proposal.itemRef === fileId);

        if (onItem.length - replaced.length >= PENDING_PER_ITEM) {
            throw new LunoraError("UNPROCESSABLE", "This project has too many suggestions waiting");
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

        for (const proposal of replaced) {
            // An accept that wrote the file and stopped before the mark is finished, not withdrawn.
            if (await ruleFileSuggestionApplied(current, proposal)) {
                await markAccepted(ctx, proposal, SYSTEM_ACTOR, false);
            } else if (await settleProposal(ctx, proposal, { decidedBy: userId, status: "withdrawn" })) {
                await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.withdrawn" });
            } else {
                // Claimed or decided since it was read: a new one beside one being applied would already be out of date.
                throw new LunoraError("CONFLICT", "Your earlier suggestion is being applied. Try again in a moment.");
            }
        }

        const proposal = {
            baseRevision,
            contentHash,
            itemId: projectId as string,
            itemRef: fileId,
            kind: "ruleFile" as const,
            op,
            organizationId,
            ownerId,
            proposerId: userId,
        };
        const id = await insertProposal(ctx, proposal, body);

        await recordProposalEvent(ctx, proposal, { actorId: userId, id, kind: "proposal.requested" });

        // Deleted since the check above: its erases may have run before these writes, so they go here.
        if ((await deleteUnderway(ctx, projectId)) || !(await ctx.db.projects.findFirst({ consistency: "primary", where: { _id: projectId } }))) {
            await deleteProposalBody(ctx, id);
            await ctx.db.delete("contentProposals", id);

            // The earlier suggestions this one replaced were marked above, which wrote their events after the erases too.
            for (const proposalId of [id, ...replaced.map((earlier) => earlier._id)]) {
                await removeProposalEvents(ctx, projectId, proposalId);
            }

            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        return id;
    });

/** For the owner: what is pending on the project. For anyone else who can read it: their own suggestions. Headers only. */
export const listRuleFileProposals = authQuery
    .input({ projectId: v.id("projects") })
    .use(rateLimit("library/read"))
    .output(
        v.array(
            v.object({
                canDecide: v.boolean(),
                createdAt: v.number(),
                fileId: v.string(),
                /** The file's title as it is now; a suggested new file has none yet. */
                fileTitle: v.optional(v.string()),
                id: v.id("contentProposals"),
                isMine: v.boolean(),
                op: v.union(v.literal("replace"), v.literal("add"), v.literal("remove")),
                proposerName: v.optional(v.string()),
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
    .query(async ({ args: { projectId }, ctx }) => {
        const { userId } = ctx.user;
        const project = await readableProject(ctx, projectId, userId, { primary: true });

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        const approver = mayEditProject(project, userId);
        const { page } = await ctx.db.contentProposals.findMany({
            consistency: "primary",
            limit: PENDING_PER_PERSON,
            orderBy: [{ createdAt: "desc" }],
            where: approver ? { itemId: projectId, kind: "ruleFile", status: "pending" } : { itemId: projectId, kind: "ruleFile", proposerId: userId },
        });

        if (page.length === 0) {
            return [];
        }

        const files = await readProjectRuleFiles(ctx, project);
        const titles = new Map(files.map((file) => [file.id, file.title]));
        const profiles = await readUserProfiles(ctx, [
            ...new Set(page.map((row) => row.proposerId).filter((id) => id !== userId && id !== DELETED_USER_MARKER)),
        ]);

        return page.map((row) => {
            const name = profiles.get(row.proposerId)?.name;
            const fileTitle = titles.get(row.itemRef ?? "");

            return {
                canDecide: approver && row.status === "pending" && row.proposerId !== userId,
                createdAt: row.createdAt,
                fileId: row.itemRef ?? "",
                ...(fileTitle !== undefined && { fileTitle }),
                id: row._id,
                isMine: row.proposerId === userId,
                op: row.op,
                ...(name !== undefined && name.length > 0 && { proposerName: name }),
                status: row.status,
            };
        });
    });

/** One suggestion with its text and the file as it is now. The project's owner, or the proposer. */
export const getRuleFileProposal = authQuery
    .input({ proposalId: v.id("contentProposals") })
    .use(rateLimit("library/read"))
    .output(
        v.object({
            canDecide: v.boolean(),
            current: v.optional(v.any()),
            isMine: v.boolean(),
            op: v.union(v.literal("replace"), v.literal("add"), v.literal("remove")),
            proposerName: v.optional(v.string()),
            /** The file moved since the suggestion was written. */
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
            suggestion: v.optional(v.object({ file: v.optional(v.any()), note: v.optional(v.string()) })),
        }),
    )
    .query(async ({ args: { proposalId }, ctx }) => {
        const { userId } = ctx.user;
        const proposal = await findRuleFileProposal(ctx, proposalId);
        const project = await readableProject(ctx, proposal.itemId as Id<"projects">, userId, { primary: true });
        const approver = project !== null && mayEditProject(project, userId);
        const isMine = proposal.proposerId === userId;

        if (!isMine && !approver) {
            throw new LunoraError("NOT_FOUND", "Suggestion not found");
        }

        const files = project ? await readProjectRuleFiles(ctx, project, { primary: true }) : [];
        const current = files.find((file) => file.id === proposal.itemRef);
        const suggestion = await readSuggestion(ctx, proposal._id);
        const stale =
            proposal.status === "pending" &&
            project !== null &&
            (await ruleFileState(files, proposal.itemRef ?? "")) !== proposal.baseRevision &&
            !(await ruleFileSuggestionApplied(files, proposal));
        const profiles = isMine ? undefined : await readUserProfiles(ctx, [proposal.proposerId]);
        const name = profiles?.get(proposal.proposerId)?.name;

        return {
            canDecide: approver && !isMine && proposal.status === "pending",
            ...(current && { current }),
            isMine,
            op: proposal.op,
            ...(name !== undefined && name.length > 0 && { proposerName: name }),
            stale,
            status: proposal.status,
            ...(suggestion !== undefined && { suggestion }),
        };
    });

/** Writes an accepted suggestion through the owner's save, after claiming it, so a withdraw meanwhile loses. */
const applySuggestion = async (ctx: MutationCtx, project: Doc<"projects">, proposal: Proposal, change: RuleFileChange): Promise<void> => {
    if (!(await claimProposal(ctx, proposal))) {
        throw new LunoraError("CONFLICT", "This suggestion was already decided");
    }

    const fileId = changedFileId(change);
    const textOf = (files: ReadonlyArray<RuleFile>): string | undefined => JSON.stringify(files.find((file) => file.id === fileId));

    try {
        // The file as checked against the suggestion's base, to compare with what the save reads: hashing is async, `prepare` is not.
        const before = await readProjectRuleFiles(ctx, project, { primary: true });

        if ((await ruleFileState(before, fileId)) !== proposal.baseRevision) {
            throw new LunoraError("CONFLICT", "The rule files changed while you were approving. Try again.");
        }

        await commitRuleFiles(ctx, project, {
            // The suggester's words: every later run of the project reads its text as another member's.
            byOthers: true,
            // A suggestion never moves or rewrites a legacy `context`.
            keepContext: true,
            prepare: (current) => {
                if (textOf(current) !== textOf(before)) {
                    throw new LunoraError("CONFLICT", "The rule files changed while you were approving. Try again.");
                }

                return applyRuleFileChange(current, change);
            },
        });
    } catch (error) {
        // Nothing was written: give the claim back. A save that failed after its write keeps it, so the next decision finishes it.
        const latest = await readProjectRuleFiles(ctx, project, { primary: true });

        if ((await ruleFileState(latest, fileId)) !== proposal.contentHash) {
            await releaseProposal(ctx, proposal._id);
        }

        throw error;
    }
};

export const decideRuleFileProposal = authMutation
    .use(refuseImpersonated(IMPERSONATING))
    .use(rateLimit("projects/update"))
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
        const viaAdmin = viaAdminOf(ctx.user);
        const proposal = await findRuleFileProposal(ctx, proposalId);
        const project = await readableProject(ctx, proposal.itemId as Id<"projects">, userId, { primary: true });
        const approver = project !== null && mayEditProject(project, userId);
        const isMine = proposal.proposerId === userId;
        const alreadyDecided = new LunoraError("CONFLICT", "This suggestion was already decided");

        if (!isMine && !approver) {
            throw new LunoraError("NOT_FOUND", "Suggestion not found");
        }

        if (decision === "withdraw" && !isMine) {
            throw new LunoraError("FORBIDDEN", "Only the person who suggested it can withdraw it");
        }

        if (decision !== "withdraw" && (isMine || !approver)) {
            throw new LunoraError("FORBIDDEN", "Only the project's owner decides a suggestion");
        }

        if (proposal.status !== "pending") {
            throw alreadyDecided;
        }

        if (isClaimed(proposal, ctx.now)) {
            throw new LunoraError("CONFLICT", "This suggestion is being applied. Try again in a moment.");
        }

        const files = project ? await readProjectRuleFiles(ctx, project, { primary: true }) : [];

        // An accept that wrote the file and stopped before the mark: whatever is asked now, it is applied.
        if (project && (await ruleFileSuggestionApplied(files, proposal))) {
            await markAccepted(ctx, proposal, approver ? userId : SYSTEM_ACTOR, viaAdmin);

            return { status: "accepted" as const };
        }

        if (decision === "withdraw") {
            if (!(await settleProposal(ctx, proposal, { decidedBy: userId, status: "withdrawn" }))) {
                throw alreadyDecided;
            }

            await recordProposalEvent(ctx, proposal, { actorId: userId, id: proposal._id, kind: "proposal.withdrawn", viaAdmin });

            return { status: "withdrawn" as const };
        }

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        // The project moved to another organization (or to none) or stopped taking suggestions since.
        if (!takesRuleFileSuggestion(project, proposal)) {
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

        if ((await ruleFileState(files, proposal.itemRef ?? "")) !== proposal.baseRevision) {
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

        await applySuggestion(ctx, project, proposal, changeOf(proposal, suggestion));
        await markAccepted(ctx, { ...proposal, claimedAt: ctx.now }, userId, viaAdmin);

        return { status: "accepted" as const };
    });
