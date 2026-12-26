/**
 * The conversation on an Azure DevOps pull request: threads on lines, comments on the whole, reviewers and their votes. A review is
 * sent in `azure-submit.ts`.
 *
 * A comment's number counts within its thread, so an id given out here names both (`12:3`).
 */
import z from "zod/v4";

import type { ListReviewsOptions } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { sendInParts } from "../labels-reviewers";
import { discard } from "../response";
import type {
    CursorPage,
    Discussion,
    LabelsAndReviewers,
    LabelsAndReviewersChange,
    PullRequestRef,
    PullRequestReview,
    ReviewThread,
    ThreadComment,
} from "../types";
import { COMMENT_CHANGED_REASON } from "../types";
import { cutText } from "../../lib/cut-text";
import type { AzureContext, Iteration, Me, Pull } from "./azure-context";
import { identitySchema, inParallel, isServiceAccount, loginOf, sameId, unconfirmed, withLineFeeds } from "./azure-context";
import { createSubmitCalls } from "./azure-submit";
import { newestAfter, toMs, withCommits } from "./shared";

export const MAX_REVIEWERS_PER_CALL = 20;

const THREAD_PAGE_SIZE = 100;
const COMMENT_MAX_CHARS = 20_000;
/** Teams of a project whose members are looked through for a reviewer, and how far into each. */
const MAX_TEAMS = 100;
const MEMBERS_PAGE_SIZE = 500;
const MAX_MEMBER_PAGES = 4;
const TEAMS_AT_ONCE = 5;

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
    lastContentUpdatedDate: z.string().nullish(),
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

const memberSchema = z.object({ identity: identitySchema });

const ATTACHMENT = /^\/([^/]+)\/_apis\/git\/repositories\/([^/]+)\/pullRequests\/(\d{1,10})\/attachments\/([^/]{1,400})$/iu;

/** The project, repository, number and file name of an attachment's address; empty for any other. */
const partsOfAttachment = (url: string, webRoot: string): string[] => {
    const { origin, pathname } = new URL(url);
    const page = `${origin}${pathname}`;

    try {
        return (ATTACHMENT.exec(page.startsWith(`${webRoot}/`) ? page.slice(webRoot.length) : "") ?? []).slice(1).map((part) => decodeURIComponent(part));
    } catch {
        // Not the encoding of any name.
        return [];
    }
};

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

/** The people and groups on a pull request, but for the ones who declined. */
export const reviewersOf = (pull: Pull): string[] =>
    (pull.reviewers ?? []).filter((reviewer) => reviewer.hasDeclined !== true).map((reviewer) => loginOf(reviewer));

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
    const { createThread } = createSubmitCalls(context);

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
                    body: cutText(body, COMMENT_MAX_CHARS),
                    ...(body.length > COMMENT_MAX_CHARS && { bodyTruncated: true as const }),
                    ...(sameId(comment.author?.id, me.id) && { canEdit: true }),
                    createdAt: toMs(comment.publishedDate),
                    id: `${String(thread.id)}:${String(comment.id)}`,
                    ...(isServiceAccount(comment.author) && { isBot: true as const }),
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
                : [
                      {
                          canReply: true,
                          canResolve: !isResolved,
                          canUnresolve: isResolved,
                          comments,
                          id: String(thread.id),
                          // One without a status was posted by another program, as a remark.
                          isResolvable: thread.status != null && thread.status !== "unknown",
                          isResolved,
                      },
                  ];
        });

        const systemNotes = threads.flatMap((thread) => thread.comments ?? []).filter((comment) => comment.commentType === "system").length;

        // All of them are read for every page: they are counted with the first.
        return { ...pageOf(items, after), ...(after === null && { systemNotes }) };
    };

    /** Resolving a thread or voting changes no comment's content, so neither is taken for one. */
    const newestNoteAt = async (request: HostRequest, ref: PullRequestRef, since: number): Promise<number | null> => {
        const [me, threads] = await Promise.all([context.readMe(request), readThreads(request, ref)]);

        return newestAfter(
            since,
            threads
                .flatMap((thread) => thread.comments ?? [])
                .flatMap((comment) =>
                    comment.isDeleted === true || comment.commentType === "system" || sameId(comment.author?.id, me.id) || isServiceAccount(comment.author)
                        ? []
                        : [toMs(comment.lastContentUpdatedDate ?? comment.publishedDate)],
                ),
        );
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

    /**
     * The ids of account names, from the members of the project's teams: the host's search for people is on an origin the token is not
     * for. `complete` is false when there were more teams or members than were read, so a missing name may still be one of theirs.
     */
    const findPeople = async (
        request: HostRequest,
        project: string,
        logins: ReadonlyArray<string>,
    ): Promise<{ complete: boolean; people: Map<string, string> }> => {
        const wanted = new Set(logins);
        const people = new Map<string, string>();
        const teamsPath = `/_apis/projects/${encodeURIComponent(project)}/teams`;
        const teams = await context.list(request, teamsPath, z.object({ id: z.string() }), { query: { $top: MAX_TEAMS } });
        let complete = teams.length < MAX_TEAMS;

        await inParallel(teams, TEAMS_AT_ONCE, async (team) => {
            for (let page = 0; page < MAX_MEMBER_PAGES; page += 1) {
                if (people.size === wanted.size) {
                    return;
                }

                const members = await context.list(request, `${teamsPath}/${encodeURIComponent(team.id)}/members`, memberSchema, {
                    query: { $skip: page * MEMBERS_PAGE_SIZE, $top: MEMBERS_PAGE_SIZE },
                });

                for (const { identity } of members) {
                    const login = loginOf(identity).toLowerCase();

                    if (wanted.has(login)) {
                        people.set(login, identity.id);
                    }
                }

                if (members.length < MEMBERS_PAGE_SIZE) {
                    return;
                }
            }

            complete = false;
        });

        return { complete, people };
    };

    const requestReviewers = async (request: HostRequest, ref: PullRequestRef, logins: string[]): Promise<void> => {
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

        const { complete, people } = await findPeople(request, pull.repository.project.id, missing);
        const unknown = missing.filter((login) => !people.has(login));

        if (unknown.length > 0) {
            throw new HostApiError("Not a member of the project", 422, false, {
                detail: complete
                    ? `Nobody in a team of this project has the account name ${unknown.join(", ")}.`
                    : `This project has more people than are looked through here, and ${unknown.join(", ")} was not among them. Add them on Azure DevOps.`,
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
    };

    return {
        /** Azure DevOps takes one label and one person to remove in a call, so a change goes out as several. A label it does not know is made. */
        changeLabelsAndReviewers: async (
            request: HostRequest,
            ref: PullRequestRef,
            { addLabels, addReviewers, removeLabels, removeReviewers }: LabelsAndReviewersChange,
        ): Promise<LabelsAndReviewers> => {
            const path = context.pullPath(ref);
            const { reviewers } = await context.readPull(request, ref);
            const leaving = new Set(removeReviewers.map((login) => login.toLowerCase()));
            const removed = (reviewers ?? []).filter((reviewer) => leaving.has(loginOf(reviewer).toLowerCase()));
            const refusal = await sendInParts([
                ...addLabels.map((name) => async () => {
                    await discard(await context.ask(request, `${path}/labels`, { json: { name }, method: "POST" }));
                }),
                ...removeLabels.map((name) => async () => {
                    await discard(await context.ask(request, `${path}/labels/${encodeURIComponent(name)}`, { method: "DELETE" }));
                }),
                ...(addReviewers.length > 0 ? [async () => await requestReviewers(request, ref, addReviewers)] : []),
                ...removed.map(({ id }) => async () => {
                    await discard(await context.ask(request, `${path}/reviewers/${encodeURIComponent(id)}`, { method: "DELETE" }));
                }),
            ]);
            const after = await context.readPull(request, ref).catch(() => {
                throw unconfirmed("change");
            });

            return { labels: (after.labels ?? []).map(({ name }) => name), reviewers: reviewersOf(after), ...(refusal !== undefined && { refusal }) };
        },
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
        listReviews: async (
            request: HostRequest,
            ref: PullRequestRef,
            options?: ListReviewsOptions,
        ): Promise<{ items: PullRequestReview[]; total: number }> => {
            const items = await readReviews(request, ref);

            // A vote outlives a push here unless a branch policy resets it, and it names no commit.
            if (options?.commits !== true || items.every((review) => review.state !== "approved")) {
                return { items, total: items.length };
            }

            const iterations = await context.readIterations(request, ref);
            const pushes = iterations.flatMap(({ createdDate, sourceRefCommit }) =>
                sourceRefCommit?.commitId && createdDate ? [{ at: toMs(createdDate), commitSha: sourceRefCommit.commitId }] : [],
            );

            return { items: withCommits(items, pushes), total: items.length };
        },
        listThreads,
        newestNoteAt,
        postComment: async (request: HostRequest, ref: PullRequestRef, body: string): Promise<{ id: string }> => {
            const { commentId } = await createThread(request, ref, body);

            return { id: commentId };
        },
        /** An attachment is kept with the pull request, and its address names both. */
        readUpload: async (
            request: HostRequest,
            ref: PullRequestRef,
            { url }: { commentId: string | null; url: string },
            options: { range?: string; timeoutMs: number },
        ): Promise<Response> => {
            const [project, repo, number, file] = partsOfAttachment(url, context.webRoot);
            const { repository: stored } = await context.readPull(request, ref);
            const isOneOf = (value: string | undefined, names: string[]): boolean =>
                value !== undefined && names.some((name) => name.toLowerCase() === value.toLowerCase());

            if (
                file === undefined ||
                number !== String(ref.number) ||
                !isOneOf(project, [stored.project.id, stored.project.name]) ||
                !isOneOf(repo, [stored.id, stored.name])
            ) {
                throw new HostApiError("Not an attachment of this pull request", 404);
            }

            return await context.ask(request, `${context.pullPath(ref)}/attachments/${encodeURIComponent(file)}`, options);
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
        requestReviewers,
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
    };
};
