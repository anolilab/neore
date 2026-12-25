/**
 * Reviews on GitLab: the verdicts that stand, and submitting one.
 *
 * GitLab takes a review in steps: each comment is staged as a draft note only its author sees, then one call publishes them. So
 * nothing is visible until that call, and a failure before it takes the staged notes away again: a review is posted whole or not
 * at all. An approval is a call of its own, and comes last, because it can let the merge request merge.
 *
 * Read from GitLab's API documentation and source (19.8, 2026-12-24): `bulk_publish` takes a verdict and a summary since 19.2, and
 * the ids of the notes to publish since 19.7. An older server ignores what it does not know, so its version is read first.
 */
import z from "zod/v4";

import type { HostDriver } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { discard, parse, readJson } from "../response";
import type { LineComment, PullRequestRef, PullRequestReview, ReviewSubmission, SubmittedReview } from "../types";
import { positionOf } from "./gitlab-diff";
import type { GitlabHost, MergeRequest } from "./gitlab-host";
import {
    asMissingRight,
    byId,
    GITLAB_PAGE_SIZE,
    hasNextPage,
    headOf,
    isSameText,
    plainText,
    readable,
    readList,
    readWritten,
    refused,
    SHA,
    unconfirmed,
    userSchema,
} from "./gitlab-host";
import { toMs, withCommits } from "./shared";

/** The host lets one merge request have 200 reviewers. */
const MAX_REVIEWER_PAGES = 2;
/** Notes staged, or taken away, at a time. */
const NOTES_AT_ONCE = 5;
/** How long staging may take. The caller holds its draft for a minute; past that another tab could post the same review. */
const STAGING_MAX_MS = 15_000;

const approvalsSchema = z.object({
    approved_by: z.array(z.object({ approved_at: z.string().nullable().optional(), user: userSchema })),
    user_can_approve: z.boolean().optional(),
    user_has_approved: z.boolean().optional(),
});

const reviewersSchema = z.array(z.object({ state: z.string(), user: userSchema }));

export type GitlabReviewer = z.infer<typeof reviewersSchema>[number];

const draftNotesSchema = z.array(z.object({ id: z.int(), note: z.string() }));
// `line_code` is null for a note GitLab found no line for: published, it would be lost or land on no line.
const stagedSchema = z.object({ id: z.int(), line_code: z.string().nullable().optional() });

const versionsSchema = z.array(
    z.object({ base_commit_sha: z.string().nullable(), head_commit_sha: z.string(), id: z.int(), start_commit_sha: z.string().nullable() }),
);
/** One push to a merge request, with the head it left. */
const pushSchema = z.object({ created_at: z.string(), head_commit_sha: z.string() });
const versionDiffsSchema = z.object({ diffs: z.array(z.object({ diff: z.string(), new_path: z.string(), old_path: z.string() })) });

const REQUEST_CHANGES_QUERY = `query ($id: MergeRequestID!) { mergeRequest(id: $id) { allowsMultipleReviewers userPermissions { canApprove } } }`;

const requestChangesSchema = z.object({
    mergeRequest: z.object({ allowsMultipleReviewers: z.boolean(), userPermissions: z.object({ canApprove: z.boolean() }) }).nullable(),
});

const RELEASE = /^(?<major>\d+)\.(?<minor>\d+)\.\d+(?<pre>-(?:pre|rc))?/u;

/** What a server's `bulk_publish` understands. */
interface ReviewSupport {
    /** A person who is not a reviewer yet becomes one with their verdict. */
    addsReviewer: boolean;
    /** Publishes only the notes it is told to. */
    picksNotes: boolean;
    takesVerdict: boolean;
}

/** By the server's version; a version that cannot be read counts as an old one, which is asked for less. */
const supportOf = (version: string): ReviewSupport => {
    const { major, minor, pre } = RELEASE.exec(version)?.groups ?? {};
    // A pre-release may lack what the release will have.
    const release = Number(major ?? 0) * 100 + Number(minor ?? 0) - (pre === undefined ? 0 : 1);

    return { addsReviewer: release >= 1904, picksNotes: release >= 1907, takesVerdict: release >= 1902 };
};

/** `approved:<user>:<time>` or `requested_changes:<user>:0`: GitLab gives a review no id, and this names one standing verdict. */
const reviewIdOf = (state: "approved" | "requested_changes", user: number, at: number): string => `${state}:${String(user)}:${String(at)}`;

/** A note to stage: the text as GitLab will keep it, and its place in the diff unless it is about the whole merge request. */
interface NoteToStage {
    note: string;
    position?: Record<string, unknown>;
    /** Where it sits, in words for a refusal. */
    where: string;
}

/**
 * Whether a failed publish can have happened: no answer, a server error, or a 422, which is a summary GitLab refused after it had
 * put the comments out. Every other refusal comes before the first note.
 */
const mayBePublished = (error: unknown): boolean =>
    error instanceof HostApiError && !error.rateLimited && (error.unconfirmed || error.status === 422 || error.status === 0 || error.status >= 500);

/** Runs `run` over all items, a few at a time, and answers the failures. With `stopAtFailure`, none starts after a batch with one. */
const inBatches = async <T>(items: T[], run: (item: T) => Promise<void>, stopAtFailure = false): Promise<unknown[]> => {
    const failures: unknown[] = [];

    for (let at = 0; at < items.length && !(stopAtFailure && failures.length > 0); at += NOTES_AT_ONCE) {
        // Settled, not raced: every item of the batch is accounted for before a failure is acted on.
        const settled = await Promise.allSettled(items.slice(at, at + NOTES_AT_ONCE).map(async (item) => await run(item)));

        failures.push(...settled.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : [])));
    }

    return failures;
};

const isGone = (error: unknown): boolean => error instanceof HostApiError && error.status === 404;

type GitlabReviews = Pick<HostDriver, "listReviews" | "reviewSubmittedAt" | "submitReview"> & {
    listReviewers: (request: HostRequest, ref: PullRequestRef) => Promise<GitlabReviewer[]>;
};

export const gitlabReviews = (host: GitlabHost): GitlabReviews => {
    const listReviewers = async (request: HostRequest, ref: PullRequestRef): Promise<GitlabReviewer[]> => {
        const reviewers: GitlabReviewer[] = [];

        for (let page = 1; page <= MAX_REVIEWER_PAGES; page += 1) {
            const response = await request(`${host.mergeRequestPath(ref)}/reviewers`, { query: { page, per_page: GITLAB_PAGE_SIZE } });

            reviewers.push(...parse(reviewersSchema, await readJson(response)));

            if (!hasNextPage(response)) {
                break;
            }
        }

        return reviewers;
    };

    const readApprovals = async (request: HostRequest, ref: PullRequestRef): Promise<z.infer<typeof approvalsSchema>> =>
        parse(approvalsSchema, await readJson(await request(`${host.mergeRequestPath(ref)}/approvals`)));

    /** The verdicts that stand now: GitLab keeps no history of reviews here, only who approves and who asks for changes. */
    const readReviews = async (request: HostRequest, ref: PullRequestRef): Promise<PullRequestReview[]> => {
        const [approvals, reviewers] = await Promise.all([readApprovals(request, ref), listReviewers(request, ref)]);
        const approved = approvals.approved_by.map(({ approved_at: approvedAt, user }): PullRequestReview => {
            const submittedAt = toMs(approvedAt);

            return {
                authorId: String(user.id),
                authorLogin: user.username,
                body: "",
                id: reviewIdOf("approved", user.id, submittedAt),
                state: "approved",
                submittedAt,
            };
        });
        const requested = reviewers.flatMap(({ state, user }): PullRequestReview[] =>
            state === "requested_changes"
                ? [
                      {
                          authorId: String(user.id),
                          authorLogin: user.username,
                          body: "",
                          id: reviewIdOf("requested_changes", user.id, 0),
                          state: "changes_requested",
                          // The host gives the time the person became a reviewer, not the time of the verdict.
                          submittedAt: 0,
                      },
                  ]
                : [],
        );

        return [...requested, ...approved.toSorted((left, right) => right.submittedAt - left.submittedAt)];
    };

    const readSupport = async (request: HostRequest): Promise<ReviewSupport> => {
        try {
            return supportOf(parse(z.object({ version: z.string() }), await readJson(await request(`${host.api}/version`))).version);
        } catch (error) {
            if (!(error instanceof HostApiError) || error.status === 401 || error.rateLimited) {
                throw error;
            }

            return supportOf("");
        }
    };

    /** The comments as notes to stage, placed in the version of the diff the person saw. Nothing is written when one has no place there. */
    const placeComments = async (request: HostRequest, ref: PullRequestRef, comments: LineComment[], commitId: string): Promise<NoteToStage[]> => {
        if (comments.length === 0) {
            return [];
        }

        const path = `${host.mergeRequestPath(ref)}/versions`;
        const versions = parse(versionsSchema, await readJson(await request(path, { query: { per_page: GITLAB_PAGE_SIZE } })));
        // The newest first: a new target branch makes another version of the same commit.
        const version = versions.find((entry) => entry.head_commit_sha === commitId);

        if (version?.base_commit_sha == null || version.start_commit_sha === null) {
            throw refused("GitLab no longer has the commit you reviewed in this merge request.", 409);
        }

        const { diffs } = parse(versionDiffsSchema, await readJson(await request(`${path}/${String(version.id)}`)));
        const files = diffs.map((file) => {
            return { diff: file.diff, newPath: file.new_path, oldPath: file.old_path };
        });
        const refs = { baseSha: version.base_commit_sha, headSha: version.head_commit_sha, startSha: version.start_commit_sha };

        return await Promise.all(
            comments.map(async (comment) => {
                const where = `${comment.path}:${comment.startLine === null ? "" : `${String(comment.startLine)}-`}${String(comment.line)}`;
                const position = await positionOf(comment, files, refs);

                if (position === null) {
                    throw refused(`${where} is not one stretch of lines in the diff GitLab has for this commit. Nothing was posted.`);
                }

                return { note: plainText(comment.body), position, where };
            }),
        );
    };

    /** Refuses, before anything is written, a request for changes GitLab would quietly turn into a comment. */
    const requireChangesVerdict = async (
        request: HostRequest,
        mergeRequest: MergeRequest,
        reviewers: GitlabReviewer[],
        login: string,
        support: ReviewSupport,
    ): Promise<void> => {
        if (!support.takesVerdict) {
            throw refused("This GitLab server takes a request for changes only on its own page: its API can since GitLab 19.2.");
        }

        const { mergeRequest: found } = await host.askGraphql(request, REQUEST_CHANGES_QUERY, byId(mergeRequest), requestChangesSchema);

        if (found?.userPermissions.canApprove !== true) {
            throw refused("GitLab takes a request for changes only from people who may approve this merge request.");
        }

        const isReviewer = reviewers.some(({ user }) => user.username === login);
        const becomesReviewer = support.addsReviewer && mergeRequest.author?.username !== login && (found.allowsMultipleReviewers || reviewers.length === 0);

        if (!isReviewer && !becomesReviewer) {
            throw refused("GitLab takes a request for changes only from a reviewer. Add yourself as a reviewer of this merge request first.");
        }
    };

    /** Whether an approval is still to be given; throws when it would be refused. */
    const needsApproval = async (request: HostRequest, ref: PullRequestRef): Promise<boolean> => {
        const approvals = await readApprovals(request, ref);

        if (approvals.user_has_approved === true) {
            return false;
        }

        if (approvals.user_can_approve === false) {
            throw refused("GitLab does not let you approve this merge request.");
        }

        return true;
    };

    const requireHead = (mergeRequest: MergeRequest, commitId: string): void => {
        if (headOf(mergeRequest) !== commitId) {
            throw refused("The merge request has new commits. Look at them before you approve.", 409);
        }
    };

    /** All the person's draft notes. GitLab sends them in one answer (every version from 16.0 to 19.8); a server that pages them is refused. */
    const readDrafts = async (request: HostRequest, ref: PullRequestRef): Promise<z.infer<typeof draftNotesSchema>> => {
        const response = await request(`${host.mergeRequestPath(ref)}/draft_notes`);

        // Part of them is not enough to tell the person's own from ours.
        if (hasNextPage(response)) {
            await discard(response);

            throw refused("You have more pending comments on this merge request on GitLab than can be read. Publish or delete them there first.");
        }

        return parse(draftNotesSchema, await readJson(response));
    };

    /** The notes one submission stages: puts them there, and takes them away again. */
    const createStage = (request: HostRequest, ref: PullRequestRef, before: ReadonlySet<number>) => {
        const path = `${host.mergeRequestPath(ref)}/draft_notes`;
        const staged = new Set<number>();
        /** Texts whose answer never came: the note may be there. */
        const lost: string[] = [];

        const put = async ({ note, position, where }: NoteToStage): Promise<void> => {
            let response: Response;

            try {
                response = await host.write(request, path, { json: { note, ...(position && { position }) }, method: "POST" });
            } catch (error) {
                if (error instanceof HostApiError && (error.unconfirmed || error.status >= 500)) {
                    lost.push(note);
                }

                throw error;
            }

            const created = await readWritten(response, stagedSchema, "a draft comment").catch((error: unknown) => {
                lost.push(note);

                throw error;
            });

            staged.add(created.id);

            if (position !== undefined && created.line_code === null) {
                throw refused(`GitLab found no line for the comment on ${where}. Nothing was posted.`);
            }
        };

        return {
            putAll: async (notes: NoteToStage[]): Promise<void> => {
                const until = Date.now() + STAGING_MAX_MS;
                const [failure] = await inBatches(
                    notes,
                    async (note) => {
                        if (Date.now() > until) {
                            throw refused("GitLab took too long to accept the comments. Nothing was posted.");
                        }

                        await put(note);
                    },
                    true,
                );

                if (failure !== undefined) {
                    throw failure;
                }
            },
            staged,
            /** Removes what this submission staged, never a note that was there before; answers how many are left behind. */
            takeAway: async (): Promise<number> => {
                if (staged.size === 0 && lost.length === 0) {
                    return 0;
                }

                const isOurs = ({ id, note }: { id: number; note: string }): boolean =>
                    staged.has(id) || (!before.has(id) && lost.some((text) => isSameText(text, note)));
                const ours = await readDrafts(request, ref)
                    .then((drafts) => drafts.filter((draft) => isOurs(draft)).map(({ id }) => id))
                    .catch(() => [...staged]);
                const failures = await inBatches(ours, async (id) => await discard(await host.write(request, `${path}/${String(id)}`, { method: "DELETE" })));

                return failures.filter((error) => !isGone(error)).length;
            },
        };
    };

    /** What a failure before anything was published comes to: always a refusal, since nothing is visible to anyone. */
    const asNothingPosted = (error: unknown, left: number): unknown => {
        if (!(error instanceof HostApiError)) {
            return error;
        }

        if (left > 0) {
            return refused(
                `${error.detail ?? "GitLab did not take the review."} Nothing was posted, but ${String(left)} of its comments are still pending on GitLab, where only you see them. Delete them there before you submit again.`,
            );
        }

        return error.unconfirmed || error.status === 0 || error.status >= 500
            ? refused("GitLab did not take every comment, so nothing was posted. Try again.")
            : error;
    };

    /** A 204 does not say that every note went out, nor that the verdict stands. A check that cannot be read changes nothing. */
    const requireWhole = async (request: HostRequest, ref: PullRequestRef, staged: ReadonlySet<number>, requester: string | null): Promise<void> => {
        const [drafts, reviewers] = await Promise.all([
            staged.size === 0 ? [] : readDrafts(request, ref).catch(() => []),
            requester === null ? [] : listReviewers(request, ref).catch(() => []),
        ]);

        if (drafts.some(({ id }) => staged.has(id))) {
            throw unconfirmed("GitLab published the review without some of its comments");
        }

        if (reviewers.some(({ state, user }) => user.username === requester && state !== "requested_changes")) {
            throw unconfirmed("GitLab published the review without its request for changes");
        }
    };

    const approve = async (request: HostRequest, ref: PullRequestRef, commitId: string): Promise<void> => {
        await asMissingRight(async () => {
            await discard(await host.write(request, `${host.mergeRequestPath(ref)}/approve`, { json: { sha: commitId }, method: "POST" }));
        });
    };

    /**
     * The review as `listReviews` lists it. GitLab gives an id to none and keeps a comment as notes alone, so that has none; nor does a
     * verdict that cannot be read back, which is no reason to doubt the review.
     */
    const submittedReview = async (request: HostRequest, ref: PullRequestRef, verdict: ReviewSubmission["verdict"]): Promise<SubmittedReview> => {
        const url = host.pullRequestUrl(ref);

        if (verdict === "comment") {
            return { id: "", url };
        }

        const state = verdict === "approve" ? "approved" : "changes_requested";
        const [login, standing] = await Promise.all([host.readLogin(request), readReviews(request, ref)]).catch(() => ["", []] as const);

        return { id: standing.find((review) => review.state === state && review.authorLogin === login)?.id ?? "", url };
    };

    const submitReview = async (request: HostRequest, ref: PullRequestRef, submission: ReviewSubmission): Promise<SubmittedReview> => {
        const { comments, commitId, verdict } = submission;

        if (!SHA.test(commitId)) {
            throw new HostApiError("Not a commit id", 404);
        }

        const summary = plainText(submission.body);
        const hasSummary = summary.trim() !== "";
        const mergeRequest = await host.readMergeRequest(request, ref);

        if (verdict === "approve") {
            requireHead(mergeRequest, commitId);
        }

        const approves = verdict === "approve" && (await needsApproval(request, ref));

        if (verdict === "approve" && comments.length === 0 && !hasSummary) {
            if (approves) {
                await approve(request, ref, commitId);
            }

            return await submittedReview(request, ref, verdict);
        }

        const [support, drafts, login, reviewers] = await Promise.all([
            readSupport(request),
            readDrafts(request, ref),
            host.readLogin(request),
            listReviewers(request, ref),
        ]);

        if (verdict === "request_changes") {
            await requireChangesVerdict(request, mergeRequest, reviewers, login, support);
        }

        // Every note would go out with ours on a server that cannot be told which: theirs are not ours to publish.
        const requireNoOthers = (count: number): void => {
            if (count > 0 && !support.picksNotes) {
                throw refused(
                    `You have ${String(count)} pending comments on this merge request on GitLab, and this server would publish them too. Publish or delete them there first.`,
                );
            }
        };

        requireNoOthers(drafts.length);

        const notes = await placeComments(request, ref, comments, commitId);
        const stage = createStage(request, ref, new Set(drafts.map(({ id }) => id)));

        // An older server takes no summary with the call, so it goes along as a note of its own, which GitLab shows as a thread.
        if (hasSummary && !support.takesVerdict) {
            notes.push({ note: summary, where: "the merge request" });
        }

        // A comment leaves the person's own request for changes standing: GitLab would drop it with `reviewed`, and could then merge.
        const own = reviewers.find(({ user }) => user.username === login);
        const asksForChanges = verdict === "request_changes" || own?.state === "requested_changes";
        // Since 19.4 a state makes whoever sends it a reviewer. A comment changes nobody's part, so only a reviewer's carries one.
        const setsState = verdict === "request_changes" || (verdict === "comment" && own !== undefined);

        let publishing = false;

        try {
            await stage.putAll(notes);

            // Both can have changed while the notes were staged.
            if (approves) {
                requireHead(await host.readMergeRequest(request, ref), commitId);
            }

            if (!support.picksNotes) {
                const now = await readDrafts(request, ref);

                requireNoOthers(now.filter(({ id }) => !stage.staged.has(id)).length);
            }

            const json = {
                ...(support.picksNotes && { ids: [...stage.staged] }),
                ...(support.takesVerdict && {
                    ...(hasSummary && { note: summary }),
                    ...(setsState && { reviewer_state: asksForChanges ? "requested_changes" : "reviewed" }),
                }),
            };

            publishing = true;
            // The one call that makes the notes visible. Not through `host.write`: that turns a 403 into a 422, and here they differ.
            await discard(await request(`${host.mergeRequestPath(ref)}/draft_notes/bulk_publish`, { json, method: "POST" }));
        } catch (error) {
            if (publishing && mayBePublished(error)) {
                throw unconfirmed("GitLab did not say whether the review was published");
            }

            throw asNothingPosted(error, await stage.takeAway());
        }

        await requireWhole(request, ref, stage.staged, verdict === "request_changes" ? login : null);

        if (approves) {
            await approve(request, ref, commitId).catch(() => {
                throw unconfirmed("The comments are on GitLab, but the approval was not confirmed");
            });
        }

        return await submittedReview(request, ref, verdict);
    };

    return {
        listReviewers,
        listReviews: async (request, ref, options) => {
            const items = await readReviews(request, ref);

            // An approval outlives a push here unless the project resets them, and it names no commit.
            if (options?.commits !== true || items.every((review) => review.state !== "approved")) {
                return { items, total: items.length };
            }

            const versions = await readList(await request(`${host.mergeRequestPath(ref)}/versions`, { query: { per_page: GITLAB_PAGE_SIZE } }));
            const pushes = readable(pushSchema, versions).map((version) => {
                return { at: toMs(version.created_at), commitSha: version.head_commit_sha };
            });

            return { items: withCommits(items, pushes), total: items.length };
        },
        reviewSubmittedAt: async (request, ref, reviewId) => {
            const standing = await readReviews(request, ref);
            const review = standing.find((item) => item.id === reviewId);

            if (!review) {
                throw new HostApiError("That review no longer stands", 404);
            }

            return review.submittedAt;
        },
        submitReview,
    };
};
