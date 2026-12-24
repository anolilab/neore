/**
 * The conversation on an Azure DevOps pull request: threads on lines, comments on the whole, reviewers and their votes, and a review
 * sent as one from its parts. The host has no batched review: every comment is there the moment it is posted, and a verdict is a vote.
 *
 * A comment's number counts within its thread, so an id given out here names both (`12:3`).
 */
import z from "zod/v4";

import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import type {
    CursorPage,
    Discussion,
    LineComment,
    PullRequestRef,
    PullRequestReview,
    ReviewSubmission,
    ReviewThread,
    ReviewVerdict,
    SubmittedReview,
    ThreadComment,
} from "../types";
import { COMMENT_CHANGED_REASON } from "../types";
import type { AzureContext, Iteration, Me } from "./azure-context";
import { headOf, identitySchema, inParallel, loginOf, readable, requireSha, sameId, unconfirmed } from "./azure-context";
import { toMs } from "./shared";

export const MAX_REVIEWERS_PER_CALL = 20;

const THREAD_PAGE_SIZE = 100;
const COMMENT_MAX_CHARS = 20_000;
const CHANGES_PAGE_SIZE = 2000;
const MAX_CHANGE_PAGES = 5;
/** Teams of a project whose members are looked through for a reviewer. */
const MAX_TEAMS = 50;
const MAX_TEAM_MEMBERS = 500;
const TEAMS_AT_ONCE = 5;

/**
 * "Request changes" is a vote to wait for the author, not a rejection: both hold the pull request where the branch asks for approvals,
 * and only the first says that a next push is expected to settle it. A plain comment casts no vote, so it takes none back either.
 */
const VOTES: Record<ReviewVerdict, number | null> = { approve: 10, comment: null, request_changes: -5 };

const THREAD_ID = /^[1-9]\d{0,9}$/u;
const COMMENT_ID = /^([1-9]\d{0,9}):([1-9]\d{0,9})$/u;
/** An account name on the host is an email address. */
const ACCOUNT_NAME = /^[^\s\p{Cc}@]{1,64}@[a-z\d][a-z\d.-]{0,252}$/iu;

const RESOLVED_STATES: ReadonlySet<string> = new Set(["byDesign", "closed", "fixed", "wontFix"]);

const commentSchema = z.object({
    author: identitySchema.nullish(),
    commentType: z.string().nullish(),
    content: z.string().nullish(),
    id: z.int().positive(),
    isDeleted: z.boolean().nullish(),
    publishedDate: z.string().nullish(),
});

const positionSchema = z.object({ line: z.int().positive() }).nullish();

const propertySchema = z.object({ $value: z.unknown() }).nullish();

const threadSchema = z.object({
    comments: z.array(commentSchema).nullish(),
    id: z.int().positive(),
    // The people a thread the host wrote itself names, by the number its properties use.
    identities: z.record(z.string(), identitySchema).nullish(),
    isDeleted: z.boolean().nullish(),
    properties: z.object({ CodeReviewVotedByIdentity: propertySchema, CodeReviewVoteResult: propertySchema }).nullish(),
    publishedDate: z.string().nullish(),
    pullRequestThreadContext: z
        .object({ trackingCriteria: z.object({ origLeftFileEnd: positionSchema, origRightFileEnd: positionSchema }).nullish() })
        .nullish(),
    status: z.string().nullish(),
    threadContext: z
        .object({
            filePath: z.string().nullish(),
            leftFileEnd: positionSchema,
            leftFileStart: positionSchema,
            rightFileEnd: positionSchema,
            rightFileStart: positionSchema,
        })
        .nullish(),
});

type Thread = z.infer<typeof threadSchema>;

const iterationChangesSchema = z.object({ changeEntries: z.array(z.unknown()), nextSkip: z.int().nullish() });

const iterationChangeSchema = z.object({
    changeTrackingId: z.int(),
    item: z.object({ path: z.string().nullish() }).nullish(),
    // A deleted file has no current path.
    originalPath: z.string().nullish(),
});

const memberSchema = z.object({ identity: identitySchema });

const createdThreadSchema = z.object({ comments: z.array(z.object({ id: z.int().positive() })).min(1), id: z.int().positive() });

const withLineFeeds = (text: string): string => text.replaceAll("\r\n", "\n");

const partsOf = (commentId: string): { comment: string; thread: string } => {
    const [, thread, comment] = COMMENT_ID.exec(commentId) ?? [];

    if (thread === undefined || comment === undefined) {
        throw new HostApiError("Not a comment id", 404);
    }

    return { comment, thread };
};

const requireThread = (threadId: string): string => {
    if (!THREAD_ID.test(threadId)) {
        throw new HostApiError("Not a thread id", 404);
    }

    return threadId;
};

const pageOf = <T>(items: T[], after: string | null): CursorPage<T> => {
    const asked = Number(after ?? 0);
    const from = Number.isSafeInteger(asked) && asked > 0 ? asked : 0;
    const next = from + THREAD_PAGE_SIZE;
    const hasMore = next < items.length;

    return { endCursor: hasMore ? String(next) : null, hasMore, items: items.slice(from, next), total: items.length };
};

const reviewStateOf = (vote: number): PullRequestReview["state"] | null => {
    if (vote === 0) {
        return null;
    }

    return vote > 0 ? "approved" : "changes_requested";
};

export const isReviewerLogin = (login: string): boolean => ACCOUNT_NAME.test(login);

export const createReviewCalls = (context: AzureContext) => {
    const readThreads = async (request: HostRequest, ref: PullRequestRef, iteration?: Iteration): Promise<Thread[]> => {
        const threads = await context.list(request, `${context.pullPath(ref)}/threads`, threadSchema, {
            // Both sides at one push asks for the lines as they are in that push, against what it is based on.
            query: iteration === undefined ? {} : { $baseIteration: iteration.id, $iteration: iteration.id },
        });

        return threads.filter((thread) => thread.isDeleted !== true);
    };

    const commentsOf = (thread: Thread, me: Me, pageUrl: string): ThreadComment[] =>
        (thread.comments ?? []).flatMap((comment) => {
            // What the host writes itself ("voted 10", "updated the branch") is no comment.
            if (comment.isDeleted === true || comment.commentType === "system") {
                return [];
            }

            const body = comment.content ?? "";

            return [
                {
                    authorLogin: loginOf(comment.author),
                    body: body.slice(0, COMMENT_MAX_CHARS),
                    ...(body.length > COMMENT_MAX_CHARS && { bodyTruncated: true as const }),
                    ...(sameId(comment.author?.id, me.id) && { canEdit: true }),
                    createdAt: toMs(comment.publishedDate),
                    id: `${String(thread.id)}:${String(comment.id)}`,
                    url: `${pageUrl}?discussionId=${String(thread.id)}`,
                },
            ];
        });

    const listThreads = async (request: HostRequest, ref: PullRequestRef, after: string | null): Promise<CursorPage<ReviewThread>> => {
        const [me, iterations] = await Promise.all([context.readMe(request), context.readIterations(request, ref)]);
        const threads = await readThreads(request, ref, iterations.at(-1));
        const pageUrl = context.pullRequestUrl(ref);
        const items = threads.flatMap((thread): ReviewThread[] => {
            const place = thread.threadContext;
            const comments = commentsOf(thread, me, pageUrl);

            if (place?.filePath == null || comments.length === 0) {
                return [];
            }

            const side = place.rightFileEnd == null && place.leftFileEnd != null ? "old" : "new";
            const [start, end] = side === "new" ? [place.rightFileStart, place.rightFileEnd] : [place.leftFileStart, place.leftFileEnd];
            const original = thread.pullRequestThreadContext?.trackingCriteria;
            const isResolved = RESOLVED_STATES.has(thread.status ?? "");
            const line = end?.line ?? null;

            return [
                {
                    canResolve: !isResolved,
                    canUnresolve: isResolved,
                    commentCount: comments.length,
                    comments,
                    id: String(thread.id),
                    // The host follows a line through later pushes; one it had and lost is of an earlier push.
                    isOutdated: line === null && (original?.origRightFileEnd ?? original?.origLeftFileEnd) != null,
                    isResolved,
                    line,
                    path: place.filePath.startsWith("/") ? place.filePath.slice(1) : place.filePath,
                    side,
                    startLine: line !== null && start != null && start.line < line ? start.line : null,
                },
            ];
        });

        return pageOf(items, after);
    };

    const listDiscussions = async (request: HostRequest, ref: PullRequestRef, after: string | null): Promise<CursorPage<Discussion>> => {
        const [me, threads] = await Promise.all([context.readMe(request), readThreads(request, ref)]);
        const pageUrl = context.pullRequestUrl(ref);
        const items = threads.flatMap((thread): Discussion[] => {
            const comments = thread.threadContext?.filePath == null ? commentsOf(thread, me, pageUrl) : [];
            const isResolved = RESOLVED_STATES.has(thread.status ?? "");

            return comments.length === 0
                ? []
                : [{ canReply: true, canResolve: !isResolved, canUnresolve: isResolved, comments, id: String(thread.id), isResolved }];
        });

        return pageOf(items, after);
    };

    /**
     * The votes that stand now. The host keeps them without a time, so the time is taken from the note it writes into the
     * conversation when someone votes; without one the time is 0. A group's vote only repeats its members'.
     */
    const readReviews = async (request: HostRequest, ref: PullRequestRef): Promise<PullRequestReview[]> => {
        const [pull, threads] = await Promise.all([context.readPull(request, ref), readThreads(request, ref)]);
        const votedAt = new Map<string, number>();

        for (const { identities, properties, publishedDate } of threads) {
            const voter = identities?.[String(properties?.CodeReviewVotedByIdentity?.$value)];

            if (voter !== undefined && properties?.CodeReviewVoteResult != null) {
                const key = `${voter.id}:${String(properties.CodeReviewVoteResult.$value)}`;

                votedAt.set(key, Math.max(votedAt.get(key) ?? 0, toMs(publishedDate)));
            }
        }

        return (pull.reviewers ?? [])
            .flatMap((reviewer): PullRequestReview[] => {
                const state = reviewer.isContainer === true ? null : reviewStateOf(reviewer.vote);
                const submittedAt = votedAt.get(`${reviewer.id}:${String(reviewer.vote)}`) ?? 0;

                return state === null
                    ? []
                    : [
                          {
                              authorId: reviewer.id,
                              authorLogin: loginOf(reviewer),
                              body: "",
                              id: `${reviewer.id}:${String(reviewer.vote)}:${String(submittedAt)}`,
                              state,
                              submittedAt,
                          },
                      ];
            })
            .toSorted((left, right) => right.submittedAt - left.submittedAt);
    };

    const createThread = async (request: HostRequest, ref: PullRequestRef, body: string, thread: Record<string, unknown>): Promise<string> => {
        const created = await context.write(request, `${context.pullPath(ref)}/threads`, createdThreadSchema, "comment", {
            json: { comments: [{ commentType: "text", content: body, parentCommentId: 0 }], status: "active", ...thread },
            method: "POST",
        });

        return `${String(created.id)}:${String(created.comments[0]?.id ?? 1)}`;
    };

    /** The number the host follows each file by, for the push a review was written on. */
    const readTracking = async (request: HostRequest, ref: PullRequestRef, iteration: number): Promise<Map<string, number>> => {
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

                if (path != null) {
                    tracking.set(path, change.changeTrackingId);
                }
            }

            if (nextSkip == null || nextSkip <= skip) {
                break;
            }

            skip = nextSkip;
        }

        return tracking;
    };

    /** Where each comment goes, all known before the first is posted: one that has no place refuses the whole review, with nothing sent. */
    const placesOf = async (
        request: HostRequest,
        ref: PullRequestRef,
        commitId: string,
        comments: ReadonlyArray<LineComment>,
    ): Promise<Record<string, unknown>[]> => {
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

        const tracking = await readTracking(request, ref, iteration.id);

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

    const vote = async (request: HostRequest, ref: PullRequestRef, me: Me, value: number): Promise<void> => {
        const cast = await context.write(request, `${context.pullPath(ref)}/reviewers/${encodeURIComponent(me.id)}`, z.object({ vote: z.int() }), "vote", {
            json: { id: me.id, vote: value },
            method: "PUT",
        });

        if (cast.vote !== value) {
            throw unconfirmed("vote");
        }
    };

    /**
     * Posts a review in parts: every comment, then the vote, then the summary. Nothing after a failed part is sent. What the host
     * already holds by then is named in `stopped`, so the caller keeps only the rest: the comments are the one part that must not
     * be sent twice, since voting again changes nothing and the summary comes last.
     */
    const submitReview = async (request: HostRequest, ref: PullRequestRef, submission: ReviewSubmission): Promise<SubmittedReview> => {
        requireSha(submission.commitId);

        const value = VOTES[submission.verdict];
        const [me, before, places] = await Promise.all([
            context.readMe(request),
            context.readPull(request, ref),
            placesOf(request, ref, submission.commitId, submission.comments),
        ]);
        const url = context.pullRequestUrl(ref);
        const postedComments: number[] = [];
        const inTime = (): void => {
            if (submission.startBy !== undefined && Date.now() > submission.startBy) {
                throw new HostApiError("The review took too long to post", 409, false, { detail: "Posting took too long and was stopped." });
            }
        };

        try {
            for (const [index, place] of places.entries()) {
                inTime();
                await createThread(request, ref, submission.comments[index]?.body ?? "", place);
                postedComments.push(index);
            }

            if (value !== null) {
                // A vote names no commit: it counts for whatever the head is, so it is not cast on a push that came in meanwhile.
                if (places.length > 0 && headOf(await context.readPull(request, ref)) !== headOf(before)) {
                    throw new HostApiError("The pull request moved on", 409, false, {
                        detail: "New changes were pushed before your vote, so it was not cast.",
                    });
                }

                inTime();
                await vote(request, ref, me, value);
            }

            if (submission.body.trim() !== "") {
                inTime();
                // An open thread holds up a branch that asks for every comment to be resolved: praise must not.
                await createThread(request, ref, submission.body, submission.verdict === "approve" ? { status: "closed" } : {});
            }
        } catch (error) {
            if (error instanceof HostApiError && postedComments.length > 0) {
                return { id: me.id, stopped: { error, postedComments }, url };
            }

            throw error;
        }

        return { id: me.id, url };
    };

    /** The ids of account names, among the people the pull request already names and the members of the project's teams. */
    const findPeople = async (request: HostRequest, project: string, logins: ReadonlyArray<string>): Promise<Map<string, string>> => {
        const wanted = new Set(logins);
        const found = new Map<string, string>();
        const teams = await context.list(request, `/_apis/projects/${encodeURIComponent(project)}/teams`, z.object({ id: z.string() }), {
            query: { $top: MAX_TEAMS },
        });

        await inParallel(teams, TEAMS_AT_ONCE, async (team) => {
            if (found.size === wanted.size) {
                return;
            }

            const members = await context.list(
                request,
                `/_apis/projects/${encodeURIComponent(project)}/teams/${encodeURIComponent(team.id)}/members`,
                memberSchema,
                { query: { $top: MAX_TEAM_MEMBERS } },
            );

            for (const { identity } of members) {
                const login = loginOf(identity).toLowerCase();

                if (wanted.has(login)) {
                    found.set(login, identity.id);
                }
            }
        });

        return found;
    };

    return {
        editComment: async (request: HostRequest, ref: PullRequestRef, commentId: string, edit: { body: string; bodyAtRead: string }): Promise<void> => {
            const { comment, thread } = partsOf(commentId);
            const path = `${context.pullPath(ref)}/threads/${thread}/comments/${comment}`;
            const [me, stored] = await Promise.all([context.readMe(request), context.read(request, path, commentSchema)]);

            if (stored.isDeleted === true) {
                throw new HostApiError("That comment was deleted", 404);
            }

            if (!sameId(stored.author?.id, me.id)) {
                throw new HostApiError("Only your own comments can be changed", 403);
            }

            if (withLineFeeds(stored.content ?? "") !== withLineFeeds(edit.bodyAtRead)) {
                throw new HostApiError("The comment changed since it was read", 409, false, { detail: COMMENT_CHANGED_REASON });
            }

            const changed = await context.write(request, path, commentSchema, "edit", { json: { content: edit.body }, method: "PATCH" });

            if (withLineFeeds(changed.content ?? "") !== withLineFeeds(edit.body)) {
                throw unconfirmed("edit");
            }
        },
        listDiscussions,
        listReviews: async (request: HostRequest, ref: PullRequestRef): Promise<{ items: PullRequestReview[]; total: number }> => {
            const items = await readReviews(request, ref);

            return { items, total: items.length };
        },
        listThreads,
        postComment: async (request: HostRequest, ref: PullRequestRef, body: string): Promise<{ id: string }> => {
            return { id: await createThread(request, ref, body, {}) };
        },
        replyToThread: async (request: HostRequest, ref: PullRequestRef, commentId: string, body: string): Promise<{ id: string }> => {
            const { thread } = partsOf(commentId);
            // Every reply hangs on the thread's first comment, as the host's own page posts it.
            const reply = await context.write(request, `${context.pullPath(ref)}/threads/${thread}/comments`, commentSchema, "reply", {
                json: { commentType: "text", content: body, parentCommentId: 1 },
                method: "POST",
            });

            return { id: `${thread}:${String(reply.id)}` };
        },
        requestReviewers: async (request: HostRequest, ref: PullRequestRef, logins: string[]): Promise<void> => {
            const wanted = [...new Set(logins.map((login) => login.toLowerCase()))];

            if (wanted.length === 0 || wanted.length > MAX_REVIEWERS_PER_CALL || wanted.some((login) => !isReviewerLogin(login))) {
                throw new HostApiError("Not a list of account names", 422);
            }

            const pull = await context.readPull(request, ref);
            const asked = new Set((pull.reviewers ?? []).map((reviewer) => loginOf(reviewer).toLowerCase()));
            // Adding someone a second time could take their vote back.
            const missing = wanted.filter((login) => !asked.has(login));

            if (missing.length === 0) {
                return;
            }

            const people = await findPeople(request, pull.repository.project.id, missing);
            const unknown = missing.filter((login) => !people.has(login));

            if (unknown.length > 0) {
                throw new HostApiError("Not a member of the project", 422, false, {
                    detail: `Nobody in a team of this project has the account name ${unknown.join(", ")}.`,
                });
            }

            const ids = [...people.values()];
            const added = await context.write(request, `${context.pullPath(ref)}/reviewers`, z.object({ value: z.array(identitySchema) }), "review request", {
                json: ids.map((id) => {
                    return { id };
                }),
                method: "POST",
            });

            if (ids.some((id) => added.value.every((reviewer) => !sameId(reviewer.id, id)))) {
                throw unconfirmed("review request");
            }
        },
        reviewSubmittedAt: async (request: HostRequest, ref: PullRequestRef, reviewId: string): Promise<number> => {
            const standing = await readReviews(request, ref);
            const review = standing.find((item) => item.id === reviewId);

            if (!review) {
                throw new HostApiError("That review no longer stands", 404);
            }

            return review.submittedAt;
        },
        setThreadResolved: async (request: HostRequest, ref: PullRequestRef, threadId: string, resolved: boolean): Promise<void> => {
            const changed = await context.write(
                request,
                `${context.pullPath(ref)}/threads/${requireThread(threadId)}`,
                z.object({ status: z.string().nullish() }),
                "thread change",
                { json: { status: resolved ? "fixed" : "active" }, method: "PATCH" },
            );

            if (RESOLVED_STATES.has(changed.status ?? "") !== resolved) {
                throw new HostApiError("The host did not confirm the thread change", 0);
            }
        },
        submitReview,
    };
};
