/**
 * The owner's view of their learned procedures (`learned.ts`): list, edit, archive, bring back and delete. Every procedure is
 * the caller's own; an edit from their own sign-in is their word on it, so it locks the procedure against capture.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { patchRow } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { activeInScope, archiveLearnedRow, LEARNED_LIMITS, scrubLearnedDraft } from "./learned";

const vLearnedSkill = v.object({
    _id: v.id("learnedSkills"),
    archivedReason: v.optional(v.union(v.literal("evicted"), v.literal("owner"))),
    botId: v.optional(v.id("bots")),
    createdAt: v.number(),
    editedByImpersonator: v.optional(v.literal(true)),
    lastUsedAt: v.number(),
    lockedAt: v.optional(v.number()),
    projectId: v.optional(v.id("projects")),
    status: v.union(v.literal("active"), v.literal("archived")),
    steps: v.string(),
    title: v.string(),
    updatedAt: v.number(),
    useCount: v.number(),
    whenToUse: v.string(),
});

/** What a client sees of a procedure: everything but the owner id and the run it came from. */
const listed = (row: Doc<"learnedSkills">) => {
    return {
        _id: row._id,
        ...(row.archivedReason && { archivedReason: row.archivedReason }),
        ...(row.botId && { botId: row.botId }),
        createdAt: row.createdAt,
        ...(row.editedByImpersonator && { editedByImpersonator: row.editedByImpersonator }),
        lastUsedAt: row.lastUsedAt,
        ...(row.lockedAt !== undefined && { lockedAt: row.lockedAt }),
        ...(row.projectId && { projectId: row.projectId }),
        status: row.status,
        steps: row.steps,
        title: row.title,
        updatedAt: row.updatedAt,
        useCount: row.useCount,
        whenToUse: row.whenToUse,
    };
};

const requireOwnLearned = async (ctx: Pick<MutationCtx, "db">, id: string, userId: string): Promise<Doc<"learnedSkills">> => {
    const row = await ctx.db.get("learnedSkills", id as Id<"learnedSkills">);

    if (!row || row.userId !== userId) {
        throw new LunoraError("NOT_FOUND", "Learned procedure not found");
    }

    return row;
};

/**
 * The caller's learned procedures of one status, newest use first. Every one the caps allow is returned: at most
 * `activePerUser` active and `archivedPerUser` archived, plus locked archived ones the prune keeps.
 */
export const listLearnedSkills = authQuery
    .input({ status: v.union(v.literal("active"), v.literal("archived")) })
    .output(v.array(vLearnedSkill))
    .query(async ({ args: { status }, ctx }) => {
        const rows = await ctx.db
            .query("learnedSkills")
            .withIndex("by_userId_status", (q) => q.eq("userId", ctx.user.userId).eq("status", status))
            .order("desc")
            .take(LEARNED_LIMITS.activePerUser + LEARNED_LIMITS.archivedPerUser);

        ctx.log.event("skills.learned_listed", { count: rows.length, status });

        return rows.map((row) => listed(row));
    });

/**
 * The owner's edit of a procedure's text, scrubbed as every write is. It locks the procedure: capture never rewrites it and the
 * cap never archives it. A sign-in not the owner's own (an admin acting as them, a browser extension's grant) changes the text but
 * does not lock it, and the row says it was not the owner (`editedByImpersonator`).
 */
export const updateLearnedSkill = authMutation
    .use(rateLimit("skills/update"))
    .input({
        id: v.string().max(MAX_LENGTH.id),
        steps: v.string().max(LEARNED_LIMITS.steps * 2),
        title: v.string().max(LEARNED_LIMITS.title * 2),
        whenToUse: v.string().max(LEARNED_LIMITS.whenToUse * 2),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await requireOwnLearned(ctx, args.id, ctx.user.userId);

        // Only an active procedure is edited: an archived one is brought back first, so the archive holds no new locks.
        if (row.status === "archived") {
            throw new LunoraError("CONFLICT", "Bring this procedure back before you edit it");
        }

        // A sign-in not the owner's own: an admin acting as them, a browser extension's grant, or one that cannot be verified.
        const byOthers = await callerSessionNotOwn(ctx);

        // A lock is the owner's word on the text: a sign-in not theirs may not replace it.
        if (byOthers && row.lockedAt !== undefined) {
            throw new LunoraError("FORBIDDEN", "A procedure its owner edited can't be changed while impersonating or from a browser extension");
        }

        const fields = scrubLearnedDraft(args);

        if (fields === null) {
            throw new LunoraError("BAD_REQUEST", "A procedure can't hold only a secret, an account number or a health detail");
        }

        await patchRow(ctx.db, "learnedSkills", row, {
            ...fields,
            updatedAt: ctx.now,
            version: row.version + 1,
            ...(byOthers ? { editedByImpersonator: true as const } : { editedByImpersonator: undefined, lockedAt: ctx.now }),
        });

        ctx.log.event("skills.learned_edited", { byOthers, locked: !byOthers });

        return null;
    });

/** The owner archives a procedure: it stops being listed to the assistant, and can be brought back. */
export const archiveLearnedSkill = authMutation
    .use(rateLimit("skills/update"))
    .input({ id: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await requireOwnLearned(ctx, args.id, ctx.user.userId);

        if (row.status === "archived") {
            ctx.log.event("skills.learned_archived", { already: true });

            return null;
        }

        // Locked procedures are never pruned, and the owner's archive keeps the row it archives: an archive holding its cap of
        // locked ones takes no more from the owner until one is deleted.
        const archived = await ctx.db
            .query("learnedSkills")
            .withIndex("by_userId_status", (q) => q.eq("userId", ctx.user.userId).eq("status", "archived"))
            .take(LEARNED_LIMITS.archivedPerUser + 10);

        if (archived.filter((candidate) => candidate.lockedAt !== undefined).length >= LEARNED_LIMITS.archivedPerUser) {
            throw new LunoraError("CONFLICT", "The archive is full of procedures you edited: delete one before you archive another");
        }

        await archiveLearnedRow(ctx, row, ctx.now, "owner");
        ctx.log.event("skills.learned_archived", { already: false, locked: row.lockedAt !== undefined });

        return null;
    });

/**
 * Brings an archived procedure back. Nothing is pushed out to make room: past a cap (`activePerScope` in its scope,
 * `activePerUser` in all) it is refused, and the person archives another first. It counts as just used, so the next
 * capture does not push it out again at once.
 */
export const bringBackLearnedSkill = authMutation
    .use(rateLimit("skills/update"))
    .input({ id: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const row = await requireOwnLearned(ctx, args.id, userId);

        if (row.status === "active") {
            ctx.log.event("skills.learned_brought_back", { already: true });

            return null;
        }

        // The backstop every write runs: a row stored before a scrub rule existed must not carry back what it now drops.
        const fields = scrubLearnedDraft(row);

        if (fields === null) {
            throw new LunoraError("BAD_REQUEST", "This procedure can't be brought back");
        }

        const scope = await activeInScope(ctx, userId, row.botId, row.projectId);
        const all = await ctx.db
            .query("learnedSkills")
            .withIndex("by_userId_status", (q) => q.eq("userId", userId).eq("status", "active"))
            .take(LEARNED_LIMITS.activePerUser);

        if (scope.length >= LEARNED_LIMITS.activePerScope || all.length >= LEARNED_LIMITS.activePerUser) {
            throw new LunoraError("CONFLICT", "Too many active procedures here: archive one before you bring this one back");
        }

        await patchRow(ctx.db, "learnedSkills", row, { ...fields, archivedReason: undefined, lastUsedAt: ctx.now, status: "active", updatedAt: ctx.now });
        ctx.log.event("skills.learned_brought_back", { already: false, reason: row.archivedReason ?? "unknown" });

        return null;
    });

/** The owner deletes a procedure for good. A sign-in not the owner's own may not delete one the owner locked, as with an edit. */
export const deleteLearnedSkill = authMutation
    .use(rateLimit("skills/delete"))
    .input({ id: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await requireOwnLearned(ctx, args.id, ctx.user.userId);

        if (row.lockedAt !== undefined && (await callerSessionNotOwn(ctx))) {
            throw new LunoraError("FORBIDDEN", "A procedure its owner edited can't be deleted while impersonating or from a browser extension");
        }

        await ctx.db.delete("learnedSkills", row._id);
        ctx.log.event("skills.learned_deleted", { locked: row.lockedAt !== undefined, status: row.status });

        return null;
    });
