/** The rows behind `viewed-marks.ts`, one for each person and pull request, and when they go. */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { hostOriginOf } from "./host-drivers";
import { vViewedMark } from "./validators";
import { MARKS_KEPT_AFTER_CLOSE_MS, MARKS_KEPT_MS, MAX_VIEWED_MARKS, MAX_VIEWED_MARKS_BYTES } from "./viewed-marks";

const SWEEP_BATCH = 100;

const address = { number: v.number(), repository: v.string().max(MAX_LENGTH.short), userId: v.string().max(MAX_LENGTH.id) };

interface Address {
    number: number;
    repository: string;
    userId: string;
}

/** The hosts read an address in any case, and a chat's link holds it in lower case where the inbox does not: one row serves both. */
const storedRepo = (repo: string): string => repo.toLowerCase();

const rowFor = async (ctx: MutationCtx | QueryCtx, { number, repository, userId }: Address): Promise<Doc<"viewedFileMarks"> | null> =>
    await ctx.db
        .query("viewedFileMarks")
        .withIndex("by_user_and_pull", (q) =>
            q.eq("userId", userId).eq("hostOrigin", hostOriginOf(repository)).eq("repository", storedRepo(repository)).eq("number", number),
        )
        .first();

export const readViewedMarks = internalQuery
    .input(address)
    .output(v.array(vViewedMark))
    .query(async ({ args, ctx }) => {
        const row = await rowFor(ctx, args);

        return row?.files ?? [];
    });

/** Sets one mark. `saved` is false when the pull request already has as many as are kept. */
export const saveViewedMark = internalMutation
    .input({ ...address, mark: v.object({ headSha: v.string(), path: v.string().max(MAX_LENGTH.key), version: v.string() }) })
    .output(v.object({ saved: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const row = await rowFor(ctx, args);
        const files = [...(row?.files ?? []).filter((mark) => mark.path !== args.mark.path), args.mark];

        if (files.length > MAX_VIEWED_MARKS || new TextEncoder().encode(JSON.stringify(files)).byteLength > MAX_VIEWED_MARKS_BYTES) {
            return { saved: false };
        }

        const kept = { expiresAt: ctx.now + MARKS_KEPT_MS, files, updatedAt: ctx.now };

        if (row === null) {
            await ctx.db.insert("viewedFileMarks", {
                ...kept,
                hostOrigin: hostOriginOf(args.repository),
                number: args.number,
                repository: storedRepo(args.repository),
                userId: args.userId,
            });
        } else {
            await ctx.db.patch("viewedFileMarks", row._id, kept);
        }

        return { saved: true };
    });

export const removeViewedMark = internalMutation
    .input({ ...address, path: v.string().max(MAX_LENGTH.key) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await rowFor(ctx, args);

        if (row === null) {
            return null;
        }

        const files = row.files.filter((mark) => mark.path !== args.path);

        if (files.length === 0) {
            await ctx.db.delete("viewedFileMarks", row._id);
        } else {
            await ctx.db.patch("viewedFileMarks", row._id, { files, updatedAt: ctx.now });
        }

        return null;
    });

/** The pull request was seen merged or closed: its marks go soon. Setting one again (it was reopened) keeps them as long as before. */
export const endViewedMarks = internalMutation
    .input(address)
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await rowFor(ctx, args);
        const expiresAt = ctx.now + MARKS_KEPT_AFTER_CLOSE_MS;

        if (row !== null && row.expiresAt > expiresAt) {
            await ctx.db.patch("viewedFileMarks", row._id, { expiresAt });
        }

        return null;
    });

/** Housekeeping sweep (`shardSweeps()`): drops the marks whose time is up, a batch at a time. */
export const sweepViewedMarks = internalMutation
    .input({})
    .output(v.object({ deleted: v.number() }))
    .mutation(async ({ ctx }) => {
        const rows = await ctx.db
            .query("viewedFileMarks")
            .withIndex("by_expiresAt", (q) => q.lte("expiresAt", ctx.now))
            .take(SWEEP_BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete("viewedFileMarks", row._id)));

        return { deleted: rows.length };
    });
