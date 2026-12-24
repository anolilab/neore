/**
 * Writes one row of the sharing history, after the effect it records, in the same mutation.
 *
 * A `.global()` effect and its event are not one transaction: if the insert throws, the mutation fails and logs
 * `sharing.event_write_failed`, and the effect may already be in D1. So the history can miss an event; it never records one
 * that did not happen. Every caller's effect is guarded or idempotent, so a retry is safe. Each call is one more `.global()` write
 * (two statements) against the invocation's budget of 50.
 *
 * Only ids and fixed words go in: no name, title, e-mail address, token or text, and never an administrator's id (`viaAdmin` says
 * only that one acted for the person). The insert goes past row-level security (`systemDb`): the writers have decided who may act,
 * and a `system` event has no session to own it.
 */
import type { MutationCtx } from "../_generated/server";
import { logger } from "../lib/logger";
import { systemDb } from "../lib/rls/scope";
import type { SharingEventKind, SharingItemKind } from "./events";

const historyLogger = logger.scope("sharing-history");

export interface SharingEventInput {
    actorId: string;
    itemId: string;
    itemKind: SharingItemKind;
    itemRef?: string;
    kind: SharingEventKind;
    levelFrom?: string;
    levelTo?: string;
    organizationId?: string;
    ownerId: string;
    projectId?: string;
    proposalId?: string;
    subjectId?: string;
    viaAdmin?: boolean;
}

/** Whether the session is an administrator acting as the user (`ctx.user.impersonatedBy`); the flag is all the history keeps of it. */
export const viaAdminOf = (user: { impersonatedBy?: null | string }): boolean => Boolean(user.impersonatedBy);

export const recordSharingEvent = async (ctx: Pick<MutationCtx, "db" | "now">, input: SharingEventInput): Promise<void> => {
    try {
        await systemDb(ctx).insert("sharingEvents", {
            actorId: input.actorId,
            at: ctx.now,
            itemId: input.itemId,
            itemKind: input.itemKind,
            kind: input.kind,
            ownerId: input.ownerId,
            ...(input.itemRef !== undefined && { itemRef: input.itemRef }),
            ...(input.levelFrom !== undefined && { levelFrom: input.levelFrom }),
            ...(input.levelTo !== undefined && { levelTo: input.levelTo }),
            ...(input.organizationId !== undefined && { organizationId: input.organizationId }),
            ...(input.projectId !== undefined && { projectId: input.projectId }),
            ...(input.proposalId !== undefined && { proposalId: input.proposalId }),
            ...(input.subjectId !== undefined && { subjectId: input.subjectId }),
            ...(input.viaAdmin === true && { viaAdmin: true }),
        });
    } catch (error) {
        historyLogger.error("sharing.event_write_failed", { error, kind: input.kind });

        throw error;
    }
};

/**
 * The {@link recordSharingEvent} of a write that spans D1 rows and this shard's own, which only the shard rolls back: failing there
 * would leave half of it, so a row that cannot be written is dropped (and logged). The history can miss an event; it never records
 * one that did not happen.
 */
export const recordSharingEventAfterWrite = async (ctx: Pick<MutationCtx, "db" | "now">, input: SharingEventInput): Promise<void> => {
    try {
        await recordSharingEvent(ctx, input);
    } catch {
        // Logged as `sharing.event_write_failed`.
    }
};

/**
 * Takes back the events of a suggestion whose project turned out to be gone: the project's own erase may have run before the event
 * was written. No client may delete history, so this goes past the policy like the insert.
 */
export const removeProposalEvents = async (ctx: Pick<MutationCtx, "db">, projectId: string, proposalId: string): Promise<void> => {
    const system = systemDb(ctx);
    const { page } = await system.sharingEvents.findMany({ consistency: "primary", limit: 10, where: { projectId, proposalId } });

    for (const row of page) {
        await system.delete("sharingEvents", row._id);
    }
};
