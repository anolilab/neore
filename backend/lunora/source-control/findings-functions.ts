/**
 * Develop mode, findings: what Neore found in a pull request and what the person did about it. The store is
 * `pullRequestFindings` (`findings-internal.ts`); the guide writes it, and only a person's own call changes a finding's standing
 * here. A finding is looked up under the caller, so another person's is never found.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { omit } from "../lib/collections";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { requireCapability } from "./capability-gate";
import { findingsRowFor, writeFindingsRow } from "./findings-internal";
import { readingView } from "./findings-logic";
import { openHost } from "./open-host";
import { draftFor, saveDraftCommentFor } from "./review-drafts";
import { writeToHost } from "./write-host";
import { vDismissReason, vFindingView, vReadingView, vThreadDismissal, vWriteFailed, vWriteFailedAt } from "./validators";

const vRef = { number: v.number(), repository: v.string().max(MAX_LENGTH.short) };

const vApplied = v.union(
    v.object({ commentId: v.union(v.string(), v.null()), status: v.literal("applied") }),
    v.object({ status: v.union(v.literal("head_moved"), v.literal("not_found"), v.literal("not_ready"), v.literal("submitting"), v.literal("too_many")) }),
);

export const getFindings = authQuery
    .input(vRef)
    .output(v.union(v.null(), v.object({ findings: v.array(vFindingView), reading: v.union(vReadingView, v.null()), threads: v.array(vThreadDismissal) })))
    .query(async ({ args, ctx }) => {
        const row = await findingsRowFor(ctx, { ...args, userId: ctx.user.userId });

        if (row === null) {
            return null;
        }

        // Whether a finding sits in the review draft is the draft's to say, in this same read: a deleted comment or a discarded review is not "in review".
        const draft = await draftFor(ctx, ctx.user.userId, args.repository, args.number);
        const held = new Set(draft?.comments.map((comment) => comment.id));

        return {
            findings: row.findings.map(({ draftCommentId, ...finding }) => {
                return { ...finding, inReview: draftCommentId !== undefined && held.has(draftCommentId) };
            }),
            reading: readingView(row.reading),
            threads: row.threads,
        };
    });

export const dismissFinding = authMutation
    .use(rateLimit("sourceControl/draft"))
    .input({ ...vRef, findingId: v.string().max(MAX_LENGTH.id), note: v.string().max(MAX_LENGTH.long), reason: vDismissReason })
    .output(v.object({ status: v.union(v.literal("dismissed"), v.literal("not_found")) }))
    .mutation(async ({ args, ctx }) => {
        const at = { ...args, userId: ctx.user.userId };
        const row = await findingsRowFor(ctx, at);

        if (row === null || row.findings.every((finding) => finding.id !== args.findingId)) {
            return { status: "not_found" as const };
        }

        await writeFindingsRow(ctx, row, at, {
            findings: row.findings.map((finding) => {
                if (finding.id !== args.findingId) {
                    return finding;
                }

                return { ...omit(finding, ["settledSha"]), dismissal: { at: ctx.now, note: args.note, reason: args.reason }, state: "dismissed" as const };
            }),
            reading: row.reading,
            threads: row.threads,
        });

        return { status: "dismissed" as const };
    });

export const reopenFinding = authMutation
    .use(rateLimit("sourceControl/draft"))
    .input({ ...vRef, findingId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ status: v.union(v.literal("not_found"), v.literal("open")) }))
    .mutation(async ({ args, ctx }) => {
        const at = { ...args, userId: ctx.user.userId };
        const row = await findingsRowFor(ctx, at);

        if (row === null || row.findings.every((finding) => finding.id !== args.findingId)) {
            return { status: "not_found" as const };
        }

        await writeFindingsRow(ctx, row, at, {
            findings: row.findings.map((finding) => {
                if (finding.id !== args.findingId || finding.state === "open") {
                    return finding;
                }

                return { ...omit(finding, ["dismissal", "settledSha"]), state: "open" as const };
            }),
            reading: row.reading,
            threads: row.threads,
        });

        return { status: "open" as const };
    });

/**
 * Puts a finding into the review draft, as a comment. Only for a finding whose line was read on the head the page shows
 * (`lastReadSha`): a line that may have moved is not put into a draft. Nothing reaches the host until the review is submitted.
 */
export const addFindingToReview = authMutation
    .use(rateLimit("sourceControl/draft"))
    .input({ ...vRef, findingId: v.string().max(MAX_LENGTH.id), headSha: v.string().max(MAX_LENGTH.short) })
    .output(vApplied)
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const at = { ...args, userId };
        const row = await findingsRowFor(ctx, at);
        const finding = row?.findings.find((candidate) => candidate.id === args.findingId);

        if (row === null || finding === undefined) {
            return { status: "not_found" as const };
        }

        if (finding.state !== "open") {
            return { status: "not_ready" as const };
        }

        // In the draft already: only a comment the draft no longer holds can be added again.
        const draft = await draftFor(ctx, userId, args.repository, args.number);

        if (finding.draftCommentId !== undefined && draft?.comments.some((comment) => comment.id === finding.draftCommentId)) {
            return { status: "not_ready" as const };
        }

        if (finding.lastReadSha !== args.headSha) {
            return { status: "head_moved" as const };
        }

        const saved = await saveDraftCommentFor(ctx, userId, {
            body: finding.body === "" ? finding.title : finding.body,
            commitId: args.headSha,
            line: finding.line,
            number: args.number,
            path: finding.path,
            repository: args.repository,
            side: finding.side,
            startLine: finding.startLine,
        });

        if (saved.status !== "ok") {
            return { status: saved.status };
        }

        await writeFindingsRow(ctx, row, at, {
            findings: row.findings.map((candidate) =>
                candidate.id === finding.id ? { ...candidate, ...(saved.commentId !== null && { draftCommentId: saved.commentId }) } : candidate,
            ),
            reading: row.reading,
            threads: row.threads,
        });

        return { commentId: saved.commentId, status: "applied" as const };
    });

const vDone = v.object({ status: v.literal("ok") });

/**
 * Dismisses a thread on the host: a reply with the reason, then the dismissal is recorded, then the thread is resolved. A dismissal
 * already recorded is not replied to again, so a retry after a failed resolve only resolves. A reply whose answer never came
 * (`unconfirmed`) records nothing and says it stopped at the reply. The reply and the resolve are two writes, each with its own retry
 * after a token renewal, so one is never sent twice.
 */
export const dismissThread = authAction
    .use(rateLimit("sourceControl/write"))
    .input({
        ...vRef,
        body: v.string().max(MAX_LENGTH.long),
        commentId: v.string().max(MAX_LENGTH.id),
        note: v.string().max(MAX_LENGTH.long),
        reason: vDismissReason,
        threadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.union(vDone, vWriteFailedAt))
    .action(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const { driver, readToken } = await openHost(ctx, userId, args.repository);

        requireCapability(driver, "review.replies");
        requireCapability(driver, "review.resolveThreads");

        const at = { number: args.number, repository: args.repository, userId };
        const recorded = await ctx.runQuery(internal.source_control.findings_internal.readThreadDismissal, { ...at, threadId: args.threadId });
        const token = await readToken();

        if (!recorded) {
            const replied = await writeToHost(driver, token, async (request) => {
                const reply = await driver.replyToThread(request, args, args.commentId, args.body);

                return { commentId: reply.id };
            });

            if (replied.status !== "ok") {
                ctx.log.event("source_control.dismiss_thread", { stage: "reply", status: replied.status });

                return { ...replied, stage: "reply" as const };
            }

            await ctx.runMutation(internal.source_control.findings_internal.recordThreadDismissal, {
                ...at,
                note: args.note,
                reason: args.reason,
                threadId: args.threadId,
            });
        }

        const resolved = await writeToHost(driver, token, async (request) => {
            await driver.setThreadResolved(request, args, args.threadId, true);

            return {};
        });

        ctx.log.event("source_control.dismiss_thread", { stage: "resolve", status: resolved.status });

        return resolved.status === "ok" ? { status: "ok" as const } : { ...resolved, stage: "resolve" as const };
    });

/** Opens the thread again on the host, then removes the record: a failure keeps the record, so the page does not show it open when it is not. */
export const undoThreadDismissal = authAction
    .use(rateLimit("sourceControl/write"))
    .input({ ...vRef, threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(vDone, vWriteFailed))
    .action(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const { driver, readToken } = await openHost(ctx, userId, args.repository);

        requireCapability(driver, "review.resolveThreads");

        const token = await readToken();
        const opened = await writeToHost(driver, token, async (request) => {
            await driver.setThreadResolved(request, args, args.threadId, false);

            return {};
        });

        ctx.log.event("source_control.undo_thread_dismissal", { status: opened.status });

        if (opened.status !== "ok") {
            return opened;
        }

        await ctx.runMutation(internal.source_control.findings_internal.removeThreadDismissal, {
            number: args.number,
            repository: args.repository,
            threadId: args.threadId,
            userId,
        });

        return { status: "ok" as const };
    });
