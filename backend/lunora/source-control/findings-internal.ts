/** The rows behind the findings of a pull request (`pullRequestFindings`), one for each person and pull request, and when they go. */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import type { EarlierAnswer, Finding, FoldInput, ProposedFinding, Reading, SentFile, ThreadDismissal } from "./findings-logic";
import { FINDINGS_KEPT_AFTER_CLOSE_MS, FINDINGS_KEPT_MS, fitRow, foldFindings, MAX_THREAD_DISMISSALS, settlePosted } from "./findings-logic";
import { hostOriginOf, storedRepo } from "./host-drivers";
import { vDismissReason, vDiffSide } from "./validators";

const SWEEP_BATCH = 100;

const address = { number: v.number(), repository: v.string().max(MAX_LENGTH.short), userId: v.string().max(MAX_LENGTH.id) };

export interface Address {
    number: number;
    repository: string;
    userId: string;
}

export const findingsRowFor = async (ctx: MutationCtx | QueryCtx, { number, repository, userId }: Address): Promise<Doc<"pullRequestFindings"> | null> =>
    await ctx.db
        .query("pullRequestFindings")
        .withIndex("by_user_and_pull", (q) =>
            q.eq("userId", userId).eq("hostOrigin", hostOriginOf(repository)).eq("repository", storedRepo(repository)).eq("number", number),
        )
        .first();

interface Content {
    findings: Finding[];
    reading: Reading | null;
    threads: ThreadDismissal[];
}

/** Writes the row within its byte bound, and moves its time out. */
export const writeFindingsRow = async (ctx: MutationCtx, row: Doc<"pullRequestFindings"> | null, at: Address, content: Content): Promise<void> => {
    const kept = { ...fitRow(content), expiresAt: ctx.now + FINDINGS_KEPT_MS, updatedAt: ctx.now };

    if (row === null) {
        await ctx.db.insert("pullRequestFindings", {
            ...kept,
            hostOrigin: hostOriginOf(at.repository),
            number: at.number,
            repository: storedRepo(at.repository),
            userId: at.userId,
        });
    } else {
        await ctx.db.patch("pullRequestFindings", row._id, kept);
    }
};

export interface FoldArgs {
    earlier: ReadonlyArray<EarlierAnswer>;
    found: ReadonlyArray<ProposedFinding>;
    hashes: ReadonlyArray<{ hash: string; path: string }>;
    headSha: string;
    leftOut: number;
    sent: ReadonlyArray<SentFile>;
    source: "cloud" | "host";
    total: number;
}

/** Folds one finished guide into the store, in the caller's transaction. */
export const foldIntoStore = async (ctx: MutationCtx, at: Address, args: FoldArgs): Promise<void> => {
    const row = await findingsRowFor(ctx, at);
    const input: FoldInput = {
        ...args,
        newId: () => crypto.randomUUID(),
        now: ctx.now,
        previous: row?.reading ?? null,
        stored: row?.findings ?? [],
    };
    const { findings, reading } = foldFindings(input);

    await writeFindingsRow(ctx, row, at, { findings, reading, threads: row?.threads ?? [] });
};

/** The review that held these draft comments was confirmed by the host: the open findings that became them are `posted`. */
export const settlePostedComments = async (ctx: MutationCtx, at: Address, commentIds: ReadonlyArray<string>): Promise<void> => {
    if (commentIds.length === 0) {
        return;
    }

    const row = await findingsRowFor(ctx, at);

    if (row === null) {
        return;
    }

    const findings = settlePosted(row.findings, new Set(commentIds));

    if (findings.some((finding, index) => finding !== row.findings[index])) {
        await writeFindingsRow(ctx, row, at, { findings, reading: row.reading, threads: row.threads });
    }
};

/** The open findings of a pull request, oldest first, as the guide's prompt shows them. */
export const readOpenFindings = internalQuery
    .input(address)
    .output(v.array(v.object({ body: v.string(), id: v.string(), line: v.number(), path: v.string(), side: vDiffSide, title: v.string() })))
    .query(async ({ args, ctx }) => {
        const row = await findingsRowFor(ctx, args);

        return (row?.findings ?? [])
            .filter((finding) => finding.state === "open")
            .toSorted((a, b) => a.firstSeenAt - b.firstSeenAt)
            .map(({ body, id, line, path, side, title }) => {
                return { body, id, line, path, side, title };
            });
    });

/** Whether the person dismissed this thread here already. */
export const readThreadDismissal = internalQuery
    .input({ ...address, threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const row = await findingsRowFor(ctx, args);

        return row?.threads.some((thread) => thread.threadId === args.threadId) ?? false;
    });

export const recordThreadDismissal = internalMutation
    .input({ ...address, note: v.string().max(MAX_LENGTH.long), reason: vDismissReason, threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await findingsRowFor(ctx, args);
        const others = (row?.threads ?? []).filter((thread) => thread.threadId !== args.threadId);
        const threads = [...others, { at: ctx.now, note: args.note, reason: args.reason, threadId: args.threadId }].slice(-MAX_THREAD_DISMISSALS);

        await writeFindingsRow(ctx, row, args, { findings: row?.findings ?? [], reading: row?.reading ?? null, threads });

        return null;
    });

export const removeThreadDismissal = internalMutation
    .input({ ...address, threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await findingsRowFor(ctx, args);

        if (row !== null && row.threads.some((thread) => thread.threadId === args.threadId)) {
            await writeFindingsRow(ctx, row, args, {
                findings: row.findings,
                reading: row.reading,
                threads: row.threads.filter((thread) => thread.threadId !== args.threadId),
            });
        }

        return null;
    });

/** The pull request was seen merged or closed: its findings go soon. Writing again (it was reopened) keeps them as long as before. */
export const endFindings = internalMutation
    .input(address)
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await findingsRowFor(ctx, args);
        const expiresAt = ctx.now + FINDINGS_KEPT_AFTER_CLOSE_MS;

        if (row !== null && row.expiresAt > expiresAt) {
            await ctx.db.patch("pullRequestFindings", row._id, { expiresAt });
        }

        return null;
    });

/** Housekeeping sweep (`shardSweeps()`): drops the findings whose time is up, a batch at a time. */
export const sweepFindings = internalMutation
    .input({})
    .output(v.object({ deleted: v.number() }))
    .mutation(async ({ ctx }) => {
        const rows = await ctx.db
            .query("pullRequestFindings")
            .withIndex("by_expiresAt", (q) => q.lte("expiresAt", ctx.now))
            .take(SWEEP_BATCH);

        await Promise.all(rows.map((row) => ctx.db.delete("pullRequestFindings", row._id)));

        return { deleted: rows.length };
    });
