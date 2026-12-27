/**
 * The admin audit log's part of an account erasure (`gdpr/steps/residual-deletion-steps.ts`): the log keeps its entries, which record that an
 * administrator did something, and loses who they name. A plain function over the caller's `ctx`; batching follows `gdpr/batch.ts`.
 */
import { v } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { BATCH, type BatchResult, full } from "../gdpr/batch";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { RECORD_PAGE_ROWS } from "../gdpr/records-export";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";

/**
 * Rewrites up to one batch of the entries that name the person, as the one acted on or as the administrator who acted. As the target: the
 * address and id go, and so do the details, which carry what was changed about them. As the administrator: the address, the id and the
 * address the request came from go; the details name whoever was acted on and stay. It terminates because a rewritten row stops matching
 * the index it was found by. Every read is from the primary: a replica that lags would hide an entry written just before the step, and
 * list a rewritten one again.
 */
export const anonymiseAuditLogOf = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const [aboutThem, byThem] = await Promise.all([
        ctx.db.auditLog.findMany({ consistency: "primary", limit: BATCH, where: { targetUserId: userId } }).then((result) => result.page),
        ctx.db.auditLog.findMany({ consistency: "primary", limit: BATCH, where: { adminId: userId } }).then((result) => result.page),
    ]);

    for (const row of aboutThem) {
        await patchRow(ctx.db, "auditLog", row, { details: undefined, targetUserEmail: undefined, targetUserId: DELETED_USER_MARKER });
    }

    for (const row of byThem) {
        // The row may be one the loop above rewrote (they acted on themselves): read again, so a stale copy never writes old fields back.
        const current = (await ctx.db.auditLog.findFirst({ consistency: "primary", where: { _id: row._id } })) ?? row;

        await patchRow(ctx.db, "auditLog", current, { adminEmail: "", adminId: DELETED_USER_MARKER, ipAddress: undefined });
    }

    return { hasMore: full(aboutThem) || full(byThem) };
};

/**
 * One page of the entries about the person, for the export's records (`gdpr/records-section.ts`): those where an administrator acted on
 * them (`role: "target"`) and those where they were the administrator (`role: "actor"`). What was done and when, and for the person's own
 * actions the address the request came from. Nothing that names another person: not the administrator's id or address on an entry about
 * the person, not the id, address or details (which carry what was changed about them or typed about them) on an entry of their own.
 */
export const collectAuditLogForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db.auditLog.findMany({
            ...(cursor !== undefined && cursor !== null && { cursor }),
            limit: RECORD_PAGE_ROWS,
            where: { OR: [{ adminId: userId }, { targetUserId: userId }] },
        });

        return {
            cursor: page.isDone ? null : (page.continueCursor ?? null),
            rows: page.page.map((row) => {
                return row.adminId === userId
                    ? {
                          action: row.action,
                          id: row._id,
                          ...(row.ipAddress !== undefined && { ipAddress: row.ipAddress }),
                          role: "actor",
                          timestamp: row.timestamp,
                      }
                    : { action: row.action, id: row._id, role: "target", timestamp: row.timestamp };
            }),
        };
    });
