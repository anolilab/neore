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
import { readingView, threadDismissalView } from "./findings-logic";
import { openHost } from "./open-host";
import { readFromHost } from "./read-host";
import { deleteDraftCommentFor, draftFor, saveDraftCommentFor } from "./review-drafts";
import { readReply, REPLY_POST_BY_MS, watchedRequest } from "./thread-reply";
import { writeToHost } from "./write-host";
import { vDismissReason, vFindingView, vReadingView, vThreadDismissalView, vWriteFailed, vWriteFailedAt } from "./validators";

const vRef = { number: v.number(), repository: v.string().max(MAX_LENGTH.short) };

const vApplied = v.union(
    v.object({ commentId: v.union(v.string(), v.null()), status: v.literal("applied") }),
    v.object({ status: v.union(v.literal("head_moved"), v.literal("not_found"), v.literal("not_ready"), v.literal("submitting"), v.literal("too_many")) }),
);

export const getFindings = authQuery
    .input(vRef)
    .output(v.union(v.null(), v.object({ findings: v.array(vFindingView), reading: v.union(vReadingView, v.null()), threads: v.array(vThreadDismissalView) })))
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
            threads: row.threads.map((thread) => threadDismissalView(thread)),
        };
    });

/**
 * Dismisses a finding of Neore's, for the person alone. One that sits in their review draft leaves it: a dismissed finding is not posted with
 * the review. While that review is being submitted the comment may be on its way, so nothing is dismissed then.
 */
export const dismissFinding = authMutation
    .use(rateLimit("sourceControl/draft"))
    .input({ ...vRef, findingId: v.string().max(MAX_LENGTH.id), note: v.string().max(MAX_LENGTH.long), reason: vDismissReason })
    .output(v.object({ status: v.union(v.literal("dismissed"), v.literal("not_found"), v.literal("submitting")) }))
    .mutation(async ({ args, ctx }) => {
        const at = { ...args, userId: ctx.user.userId };
        const row = await findingsRowFor(ctx, at);
        const dismissed = row?.findings.find((finding) => finding.id === args.findingId);

        if (row === null || dismissed === undefined) {
            return { status: "not_found" as const };
        }

        if (dismissed.draftCommentId !== undefined) {
            const { status } = await deleteDraftCommentFor(ctx, ctx.user.userId, { ...args, commentId: dismissed.draftCommentId });

            if (status === "submitting") {
                return { status: "submitting" as const };
            }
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
 * Dismisses a thread on the host: a reply with the reason, then a resolve, as two writes, each with its own retry after a token renewal. The
 * reply is claimed first (`claimThreadReply`), so the same dismissal sent twice, from two tabs or again after an answer that never came, posts
 * one. A claim that ran out is settled by what the thread holds; where that does not tell, nothing is posted and the answer says `unclear`.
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

        const claim = crypto.randomUUID();
        const words = { note: args.note, reason: args.reason, text: args.body };
        const held = { claim, number: args.number, repository: args.repository, threadId: args.threadId, userId };
        const settle = async (outcome: "again" | "posted" | "refused" | "unsure"): Promise<boolean> => {
            const settled = await ctx.runMutation(internal.source_control.findings_internal.settleThreadReply, {
                ...held,
                outcome,
                ...(outcome === "again" && { again: words }),
            });

            return settled.held;
        };
        const stopped = <T extends { status: string }>(failure: T): T & { stage: "reply" } => {
            ctx.log.event("source_control.dismiss_thread", { stage: "reply", status: failure.status });

            return { ...failure, stage: "reply" as const };
        };

        const token = await readToken();
        let claimed = await ctx.runMutation(internal.source_control.findings_internal.claimThreadReply, { ...held, ...words });

        if (claimed.status === "busy") {
            return stopped({ status: "busy" as const });
        }

        let claimedAt = Date.now();

        if (claimed.status === "check") {
            const { at, text } = claimed;
            const read = await readFromHost(driver, token, async (request) => {
                return { reply: await readReply(driver, request, args, { at, text, threadId: args.threadId }) };
            });

            if (read.status !== "ok" || read.reply === "unclear") {
                await settle("unsure");

                return stopped({ status: read.status === "ok" ? ("unclear" as const) : read.status });
            }

            if (!(await settle(read.reply === "posted" ? "posted" : "again"))) {
                return stopped({ status: "busy" as const });
            }

            claimed = { status: read.reply === "posted" ? "posted" : "claimed" };
            claimedAt = Date.now();
        }

        if (claimed.status === "claimed") {
            // Only a write that went out can have been taken by the host: a read before it that fails posted nothing.
            let isSent = false;
            const replied = await writeToHost(driver, token, async (request) => {
                isSent = false;

                const watched = watchedRequest(request, claimedAt + REPLY_POST_BY_MS, () => {
                    isSent = true;
                });

                await driver.replyToThread(watched, args, args.commentId, args.body);

                return {};
            });

            if (replied.status !== "ok") {
                const isUnsure = replied.status === "unconfirmed" && isSent;

                await settle(isUnsure ? "unsure" : "refused");

                return stopped(replied.status === "unconfirmed" && !isSent ? { status: "host_error" as const } : replied);
            }

            await settle("posted");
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
