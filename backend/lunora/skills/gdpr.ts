/**
 * The skills module's erasure for account deletion (called by
 * `gdpr/steps/deletion-steps.ts` and `residual-deletion-steps.ts`). Plain
 * functions over the caller's `ctx`, so the writes are the owner's.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalAction, internalQuery } from "../_generated/server";
import { browserExportUserPrefix } from "../browser/export-pages";
import { BATCH, type BatchResult, deleteOneByOne, full } from "../gdpr/batch";
import { fitText, jsonBytes, pickFields, RECORD_PAGE_ROWS } from "../gdpr/records-export";
import { withDependency } from "../lib/dependency";
import { MAX_LENGTH } from "../lib/validators";
import { scheduleObjectDeletion } from "../lib/storage-cleanup";
import { deleteSkillRatings } from "./rating-cascade";

/** Revisions one erasure call deletes; a revision keeps the instructions and may be near 1 MiB, and a shard reads at most 32 MiB per transaction. */
const USER_HISTORY_PAGE = 10;

/**
 * Deletes a page of the revisions the user wrote, through no skill, and returns whether more remain. A revision whose skill went
 * without it (a failed removal) is reached by no skill, so erasure finds it by its author, in its own step
 * (`gdpr/steps/deletion-steps.ts#deleteUserSkillHistory`) so a page never shares a mutation with the owned skills' history scan.
 */
export const deleteUserHistoryPage = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<boolean> => {
    const page = await ctx.db
        .query("skillHistory")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(USER_HISTORY_PAGE + 1);

    await Promise.all(page.slice(0, USER_HISTORY_PAGE).map((row) => ctx.db.delete("skillHistory", row._id)));

    return page.length > USER_HISTORY_PAGE;
};

/** One batch of the log of skills the person ran on this shard. */
export const eraseSkillInvocationsForUser = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<BatchResult> => {
    const rows = await ctx.db
        .query("skillInvocations")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(BATCH);

    await deleteOneByOne(rows, (row) => ctx.db.delete("skillInvocations", row._id));

    return { hasMore: full(rows) };
};

/** Deletes one batch of the log of skills run in a deleted thread. `true` when none are left; `false` means the page runs again. */
export const deleteSkillInvocationsOfThread = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<boolean> => {
    const rows = await ctx.db
        .query("skillInvocations")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .take(BATCH);

    await deleteOneByOne(rows, (row) => ctx.db.delete("skillInvocations", row._id));

    return !full(rows);
};

/**
 * The user's skills and everything they hang off, plus the skills' own
 * bookkeeping. Children first, parents only once every child delete has landed
 * (see the note inside).
 */
export const eraseSkillsForUser = async (ctx: MutationCtx, userId: string): Promise<void> => {
    // Direct userId tables
    const [skills, userSkills, invocations, learned] = await Promise.all([
        ctx.db.skills.findMany({ consistency: "primary", where: { userId } }).then((result) => result.page),
        ctx.db
            .query("userSkills")
            .withIndex("by_user_and_skill", (q) => q.eq("userId", userId))
            .collect(),
        ctx.db
            .query("skillInvocations")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .collect(),
        // Bounded by its caps (`skills/learned.ts`): at most the active and the archived ones.
        ctx.db
            .query("learnedSkills")
            .withIndex("by_userId_status", (q) => q.eq("userId", userId))
            .collect(),
    ]);

    // Cascade: fetch child records for each skill
    const [allHistory, allStats, allFiles] = await Promise.all([
        Promise.all(
            skills.map((skill) =>
                ctx.db
                    .query("skillHistory")
                    .withIndex("by_skill_version", (q) => q.eq("skillId", skill._id))
                    .collect(),
            ),
        ),
        Promise.all(skills.map((skill) => ctx.db.skillStats.findMany({ where: { skillId: skill._id } }).then((result) => result.page))),
        Promise.all(skills.map((skill) => ctx.db.skillFiles.findMany({ where: { skillId: skill._id } }).then((result) => result.page))),
    ]);

    // Other users' ratings of these skills: reachable only through `skillId`,
    // so they are children like the rest and go before the skills do.
    await Promise.all(skills.map((skill) => deleteSkillRatings(ctx.db, skill._id)));

    const flatFiles = allFiles.flat();

    await scheduleObjectDeletion(
        ctx,
        flatFiles.map((file) => file.storageId),
    );

    // Children FIRST, parents only once every child delete has landed.
    //
    // `skills`, `skillStats` and `skillFiles` are `.global()` D1 tables, so each
    // delete commits on its own — a failed mutation does not roll them back.
    // These used to go out in one parallel batch: when a child delete failed
    // (the `Network connection lost` storms), the `skills` row was already
    // gone, and the retried step found no skill to reach its children through —
    // `skillStats` and `skillFiles` carry no `userId` — so both rows survived the
    // erasure for good. Ordered, a crash at any point leaves the parent behind
    // and the retry finds everything that is left.
    await Promise.all([
        ...allHistory.flat().map((h) => ctx.db.delete("skillHistory", h._id)),
        ...allStats.flat().map((s) => ctx.db.delete("skillStats", s._id)),
        ...flatFiles.map((f) => ctx.db.delete("skillFiles", f._id)),
    ]);

    await Promise.all([
        ...skills.map((s) => ctx.db.delete("skills", s._id)),
        ...userSkills.map((us) => ctx.db.delete("userSkills", us._id)),
        ...invocations.map((inv) => ctx.db.delete("skillInvocations", inv._id)),
        ...learned.map((row) => ctx.db.delete("learnedSkills", row._id)),
    ]);
};

/** Where a run's learned procedures are stored for the export file: under its browser prefix, deleted with the browser pages. */
export const learnedSkillsExportKey = (prefix: string): string => `${prefix}learned-skills.json`;

/**
 * The most the stored section can be. The caps keep 300 rows (`LEARNED_LIMITS`), each at most 4,280 characters of text,
 * counted by code point. A code point is at most 4 bytes in UTF-8 and in JSON (a quote, a backslash and a line break escape
 * to 2; other control characters and lone surrogates are scrubbed away), so the text is under 5.2 MB; the rest of a row is a
 * few hundred bytes.
 */
export const LEARNED_SKILLS_EXPORT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The user's learned procedures stored at `key` for the export file (`gdpr/steps.ts#generateExportFile`): at the caps they can
 * pass what a workflow step's result or a dispatch body carries, so only whether anything was stored goes back. As
 * `agent/gdpr.ts#storeGrantRevisionsExportPage`: nothing is stored once the run has stopped.
 */
export const storeLearnedSkillsExport = internalAction
    .input({ key: v.string(), runKey: v.string().max(MAX_LENGTH.key), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ stored: v.boolean() }))
    .action(async ({ args: { key, runKey, userId }, ctx }) => {
        // Only ever under the user's own export prefix: a key anywhere else would write another account's object.
        if (!key.startsWith(browserExportUserPrefix(userId))) {
            throw new LunoraError("FORBIDDEN", "The learned procedures belong under the user's own export prefix");
        }

        const stopIfRunStopped = async (): Promise<void> => {
            if ((await ctx.runQuery(internal.usage.gdpr.exportRunStopped, { runKey, userId })) !== true) {
                return;
            }

            await withDependency("file storage", () => ctx.storage.delete(key));

            throw new LunoraError("CONFLICT", "The export has stopped: its request ended or the account's deletion is underway");
        };

        await stopIfRunStopped();

        const rows = (await ctx.runQuery(internal.skills.gdpr.collectLearnedSkillsForExport, { userId })) as unknown[];

        if (rows.length === 0) {
            return { stored: false };
        }

        const blob = new Blob([JSON.stringify(rows)], { type: "application/json" });

        await withDependency("file storage", () =>
            ctx.storage.store(key, blob, {
                allowedContentTypes: ["application/json"],
                contentType: "application/json",
                maxSize: LEARNED_SKILLS_EXPORT_MAX_BYTES,
            }),
        );
        // A run that stopped while the object was written leaves none behind.
        await stopIfRunStopped();

        return { stored: true };
    });

/** The user's learned procedures for the GDPR export (`gdpr/workflows/export-workflow.ts`), active and archived. */
export const collectLearnedSkillsForExport = internalQuery
    .input({ userId: v.string() })
    .output(v.array(v.any()))
    .query(
        async ({ args: { userId }, ctx }) =>
            await ctx.db
                .query("learnedSkills")
                .withIndex("by_userId_status", (q) => q.eq("userId", userId))
                .collect(),
    );

/**
 * The user's own ratings (`skillRatings`), given the rows the caller read. The
 * averages are recomputed BEFORE this runs (`recomputeSkillRatings`), so the
 * rows are only deleted here. Sequential: every delete fires the audit triggers.
 */
export const eraseSkillRatingRows = async (ctx: MutationCtx, rows: ReadonlyArray<{ _id: Id<"skillRatings"> }>): Promise<void> => {
    for (const row of rows) {
        await ctx.db.delete("skillRatings", row._id);
    }
};

const SKILL_INVOCATION_FIELDS = ["createdAt", "durationMs", "skillId", "status", "threadId", "trigger"] as const;
const SKILL_ERROR_BYTES = 4096;
const SKILL_PARAMETERS_BYTES = 32 * 1024;

/** One run of a skill in the person's chats, as the export carries it. The parameters are the person's own input, whole while they fit, left out (and said so) when they do not. */
export const skillInvocationRow = (row: Pick<Doc<"skillInvocations">, "_id" | (typeof SKILL_INVOCATION_FIELDS)[number] | "errorMessage" | "parameters">) => {
    const error = row.errorMessage === undefined ? undefined : fitText(row.errorMessage, SKILL_ERROR_BYTES);
    const parametersFit = row.parameters === undefined || jsonBytes(row.parameters) <= SKILL_PARAMETERS_BYTES;
    const truncated = [error?.cut === true && "errorMessage", !parametersFit && "parameters"].filter((field): field is string => field !== false);

    return {
        ...pickFields(row, SKILL_INVOCATION_FIELDS),
        id: row._id as string,
        ...(error !== undefined && { errorMessage: error.text }),
        ...(row.parameters !== undefined && parametersFit && { parameters: row.parameters }),
        ...(truncated.length > 0 && { truncated }),
    };
};

/** One page of the log of skills run in the person's chats, for the export's records (`gdpr/records-section.ts`). */
export const collectSkillInvocationsForExport = internalQuery
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ cursor: v.union(v.string(), v.null()), rows: v.array(v.any()) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const page = await ctx.db
            .query("skillInvocations")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .paginate({ cursor: cursor ?? null, numItems: RECORD_PAGE_ROWS });

        return { cursor: page.isDone ? null : page.continueCursor, rows: page.page.map((row) => skillInvocationRow(row)) };
    });
