/**
 * Sending a review to Azure DevOps in parts, since it takes none as a whole: every comment, then the vote, then the summary. The
 * comments are the parts that must never be sent twice, so each is looked for on the host before it is posted and again when its
 * answer was lost. A vote names no commit, so the head is held to the reviewed one before the first part, before the vote and after it.
 */
import z from "zod/v4";

import { FETCH_TIMEOUT_MS } from "../../lib/fetch-timeout";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import type { LineComment, PullRequestRef, ReviewSubmission, ReviewVerdict, SubmittedReview } from "../types";
import type { AzureContext, Me } from "./azure-context";
import { identitySchema, readable, requireSha, sameId, unconfirmed, withLineFeeds } from "./azure-context";
import { toMs } from "./shared";

const CHANGES_PAGE_SIZE = 2000;
const MAX_CHANGE_PAGES = 50;
/** A summary has no line to know it by, so only one posted this recently is taken for the same one sent again. */
const SAME_SUMMARY_MS = 10 * 60 * 1000;

/**
 * "Request changes" is a vote to wait for the author, not a rejection: both hold the pull request where the branch asks for approvals,
 * and only the first says that a next push is expected to settle it. A plain comment casts no vote, so it takes none back either.
 */
const VOTES: Record<ReviewVerdict, number | null> = { approve: 10, comment: null, request_changes: -5 };

const iterationChangesSchema = z.object({ changeEntries: z.array(z.unknown()), nextSkip: z.int().nullish() });

const iterationChangeSchema = z.object({
    changeTrackingId: z.int(),
    item: z.object({ path: z.string().nullish() }).nullish(),
    // A deleted file has no current path.
    originalPath: z.string().nullish(),
});

const createdThreadSchema = z.object({ comments: z.array(z.object({ id: z.int().positive() })).min(1), id: z.int().positive() });

const lineSchema = z.object({ line: z.int() }).nullish();

const placeSchema = z.object({
    pullRequestThreadContext: z.object({ iterationContext: z.object({ secondComparingIteration: z.int() }).nullish() }).nullish(),
    threadContext: z
        .object({ filePath: z.string().nullish(), leftFileEnd: lineSchema, leftFileStart: lineSchema, rightFileEnd: lineSchema, rightFileStart: lineSchema })
        .nullish(),
});

const postedThreadSchema = placeSchema.extend({
    comments: z.array(z.object({ author: identitySchema.nullish(), content: z.string().nullish(), isDeleted: z.boolean().nullish() })).nullish(),
    id: z.int().positive(),
    isDeleted: z.boolean().nullish(),
    publishedDate: z.string().nullish(),
});

type Place = z.infer<typeof placeSchema>;

/** A thread the person started: what it says and where, and when. */
interface OwnThread {
    id: number;
    key: string;
    publishedAt: number;
}

/** What tells one comment from another: its text, its lines and the push they are in. */
const keyOf = ({ pullRequestThreadContext, threadContext }: Place, body: string): string =>
    JSON.stringify([
        threadContext?.filePath ?? null,
        threadContext?.leftFileStart?.line ?? null,
        threadContext?.leftFileEnd?.line ?? null,
        threadContext?.rightFileStart?.line ?? null,
        threadContext?.rightFileEnd?.line ?? null,
        threadContext?.filePath == null ? null : (pullRequestThreadContext?.iterationContext?.secondComparingIteration ?? null),
        withLineFeeds(body).trim(),
    ]);

/** Whether the host may have done what it was asked although it did not say so. */
const mayHaveRun = (error: unknown): boolean => error instanceof HostApiError && (error.unconfirmed || error.status >= 500);

export const createSubmitCalls = (context: AzureContext) => {
    const createThread = async (
        request: HostRequest,
        ref: PullRequestRef,
        body: string,
        thread: Place & { status?: string } = {},
        timeoutMs?: number,
    ): Promise<{ commentId: string; threadId: number }> => {
        const created = await context.write(request, `${context.pullPath(ref)}/threads`, createdThreadSchema, "comment", {
            json: { comments: [{ commentType: "text", content: body, parentCommentId: 0 }], status: "active", ...thread },
            method: "POST",
            timeoutMs,
        });

        return { commentId: `${String(created.id)}:${String(created.comments[0]?.id ?? 1)}`, threadId: created.id };
    };

    const readOwnThreads = async (request: HostRequest, ref: PullRequestRef, me: Me, timeoutMs?: number): Promise<OwnThread[]> => {
        // Without a push to follow them to, threads are answered where they were posted.
        const threads = await context.list(request, `${context.pullPath(ref)}/threads`, postedThreadSchema, { timeoutMs });

        return threads.flatMap((thread) => {
            const [first] = thread.comments ?? [];

            return first === undefined || thread.isDeleted === true || first.isDeleted === true || !sameId(first.author?.id, me.id)
                ? []
                : [{ id: thread.id, key: keyOf(thread, first.content ?? ""), publishedAt: toMs(thread.publishedDate) }];
        });
    };

    /** The number the host follows each of `wanted` by, for the push a review was written on. Reads on until all are found. */
    const readTracking = async (request: HostRequest, ref: PullRequestRef, iteration: number, wanted: ReadonlySet<string>): Promise<Map<string, number>> => {
        const tracking = new Map<string, number>();
        let skip = 0;

        for (let page = 0; page < MAX_CHANGE_PAGES; page += 1) {
            const { changeEntries, nextSkip } = await context.read(
                request,
                `${context.pullPath(ref)}/iterations/${String(iteration)}/changes`,
                iterationChangesSchema,
                { query: { $compareTo: 0, $skip: skip, $top: CHANGES_PAGE_SIZE } },
            );

            for (const change of readable(iterationChangeSchema, changeEntries)) {
                const path = change.item?.path ?? change.originalPath;

                if (path != null && wanted.has(path)) {
                    tracking.set(path, change.changeTrackingId);
                }
            }

            if (tracking.size === wanted.size || nextSkip == null || nextSkip <= skip) {
                return tracking;
            }

            skip = nextSkip;
        }

        throw new HostApiError("The pull request changes too many files to find one", 422, false, {
            detail: "This pull request changes too many files to place a comment on one from here. Comment on Azure DevOps instead.",
        });
    };

    /** Where each comment goes, all known before the first is posted: one that has no place refuses the whole review, with nothing sent. */
    const placesOf = async (request: HostRequest, ref: PullRequestRef, commitId: string, comments: ReadonlyArray<LineComment>): Promise<Place[]> => {
        if (comments.length === 0) {
            return [];
        }

        const iterations = await context.readIterations(request, ref);
        const iteration = iterations.findLast((entry) => entry.sourceRefCommit?.commitId === commitId);

        if (iteration === undefined) {
            throw new HostApiError("The host has no push at that commit", 409, false, {
                detail: "The commit these comments were written on is no longer part of this pull request.",
            });
        }

        const tracking = await readTracking(request, ref, iteration.id, new Set(comments.map(({ path }) => `/${path}`)));

        return comments.map(({ line, path, side, startLine }) => {
            const filePath = `/${path}`;
            const changeTrackingId = tracking.get(filePath);

            if (changeTrackingId === undefined) {
                throw new HostApiError("A comment is on a file this pull request does not change", 422, false, {
                    detail: `This pull request does not change ${path}, so a comment cannot be placed there.`,
                });
            }

            const start = { line: startLine ?? line, offset: 1 };
            const end = { line, offset: 1 };

            return {
                pullRequestThreadContext: {
                    changeTrackingId,
                    iterationContext: { firstComparingIteration: iteration.id, secondComparingIteration: iteration.id },
                },
                threadContext: side === "new" ? { filePath, rightFileEnd: end, rightFileStart: start } : { filePath, leftFileEnd: end, leftFileStart: start },
            };
        });
    };

    const vote = async (request: HostRequest, ref: PullRequestRef, me: Me, value: number, timeoutMs?: number): Promise<void> => {
        const cast = await context.write(request, `${context.pullPath(ref)}/reviewers/${encodeURIComponent(me.id)}`, z.object({ vote: z.int() }), "vote", {
            json: { id: me.id, vote: value },
            method: "PUT",
            timeoutMs,
        });

        if (cast.vote !== value) {
            throw unconfirmed("vote");
        }
    };

    /**
     * What the host already holds when a part fails is named in `stopped`, so the caller keeps only the rest. Voting again changes
     * nothing, and the summary comes last.
     */
    const submitReview = async (request: HostRequest, ref: PullRequestRef, submission: ReviewSubmission): Promise<SubmittedReview> => {
        const { comments, startBy } = submission;
        const reviewed = requireSha(submission.commitId);
        const value = VOTES[submission.verdict];
        const me = await context.readMe(request);
        const [before, places, held] = await Promise.all([
            context.readPullAtHead(request, ref),
            placesOf(request, ref, reviewed, comments),
            readOwnThreads(request, ref, me),
        ]);

        // A comment stays with the push it was written on. A verdict is on whatever the head is, so it goes only to the one reviewed.
        if (value !== null && before.head !== reviewed) {
            throw new HostApiError("The pull request moved on", 409, false, {
                detail: "New changes were pushed since you wrote this review, and a vote on Azure DevOps counts for the newest ones. Look at them first.",
            });
        }

        const url = context.pullRequestUrl(ref);
        const postedComments: number[] = [];
        const known = new Set(held.map((thread) => thread.id));
        const inTime = (): void => {
            if (startBy !== undefined && Date.now() > startBy) {
                throw new HostApiError("The review took too long to post", 409, false, { detail: "Posting took too long and was stopped." });
            }
        };
        /** What a request may still take: a part started just in time is over one deadline after `startBy`, and so is all that follows it. */
        const left = (): number | undefined =>
            startBy === undefined ? undefined : Math.max(1, Math.min(FETCH_TIMEOUT_MS, startBy + FETCH_TIMEOUT_MS - Date.now()));

        /** Posts one thread, unless the host has it: from a try before this one, or from this one although its answer was lost. */
        const postOnce = async (body: string, thread: Place & { status?: string }, since: number): Promise<void> => {
            const key = keyOf(thread, body);
            const at = held.findIndex((entry) => entry.key === key && entry.publishedAt >= since);

            if (at !== -1) {
                held.splice(at, 1);

                return;
            }

            inTime();

            try {
                const { threadId } = await createThread(request, ref, body, thread, left());

                known.add(threadId);
            } catch (error) {
                const now = mayHaveRun(error) ? await readOwnThreads(request, ref, me, left()).catch(() => []) : [];
                const landed = now.find((entry) => entry.key === key && !known.has(entry.id));

                if (landed === undefined) {
                    throw error;
                }

                known.add(landed.id);
            }
        };

        const castVote = async (cast: number): Promise<void> => {
            if (places.length > 0) {
                const current = await context.readPullAtHead(request, ref, left());

                if (current.head !== reviewed) {
                    throw new HostApiError("The pull request moved on", 409, false, {
                        detail: "New changes were pushed before your vote, so it was not cast.",
                    });
                }
            }

            inTime();
            await vote(request, ref, me, cast, left());

            const after = await context.readPullAtHead(request, ref, left()).catch(() => {
                throw unconfirmed("vote");
            });

            if (after.head === reviewed) {
                return;
            }

            const earlier = before.reviewers?.find((reviewer) => sameId(reviewer.id, me.id))?.vote ?? 0;
            let isBack = true;

            try {
                await vote(request, ref, me, earlier, left());
            } catch {
                isBack = false;
            }

            throw new HostApiError("The pull request moved on during the vote", 409, false, {
                detail: isBack
                    ? "New changes were pushed while you voted, so your vote was taken back."
                    : "New changes were pushed while you voted, and your vote could not be taken back. It counts for them now: check it on Azure DevOps.",
            });
        };

        try {
            for (const [index, place] of places.entries()) {
                await postOnce(comments[index]?.body ?? "", place, 0);
                postedComments.push(index);
            }

            if (value !== null) {
                await castVote(value);
            }

            if (submission.body.trim() !== "") {
                // An open thread holds up a branch that asks for every comment to be resolved: praise must not.
                await postOnce(submission.body, submission.verdict === "approve" ? { status: "closed" } : {}, Date.now() - SAME_SUMMARY_MS);
            }
        } catch (error) {
            if (error instanceof HostApiError && postedComments.length > 0) {
                return { id: me.id, stopped: { error, postedComments }, url };
            }

            throw error;
        }

        return { id: me.id, url };
    };

    return { createThread, submitReview };
};
