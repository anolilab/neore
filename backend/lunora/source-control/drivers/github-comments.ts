/**
 * Comments on a GitHub pull request: the ones on the pull request as a whole, and changing one of the user's own, there or in a
 * review thread. A review comment's id is its number, as a reply takes it; one on the pull request as a whole is `issue-<number>`,
 * since the host keeps the two apart under separate addresses. Edits read the comment first: the host's call names no revision, and
 * a maintainer's token may rewrite anyone's comment, which is never what is meant here.
 */
import z from "zod/v4";

import { graphqlRequest } from "../graphql";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { discard, parse, readJson } from "../response";
import type { CursorPage, Discussion, PullRequestRef, ThreadComment } from "../types";
import { COMMENT_CHANGED_REASON } from "../types";
import { cutText } from "../../lib/cut-text";
import { GITHUB_WEB_ORIGIN, signedInLogin, splitGithubRepo } from "./github-address";
import { newestAfter, toMs } from "./shared";

const DISCUSSION_PAGE_SIZE = 50;
/** Comments one look for a changed one reads, of those on the pull request and of those on its files. */
const CHANGED_COMMENTS = 100;
const COMMENT_MAX_CHARS = 20_000;

/** What a comment's GraphQL node is read with, in a review thread and on the pull request as a whole. */
export const COMMENT_FIELDS = "fullDatabaseId url author { __typename login } body createdAt viewerCanUpdate viewerDidAuthor";

const commentSchema = z.object({
    author: z.object({ __typename: z.string().optional(), login: z.string() }).nullable(),
    body: z.string(),
    createdAt: z.string(),
    fullDatabaseId: z.union([z.string(), z.number()]),
    url: z.string().nullable().optional(),
    viewerCanUpdate: z.boolean().optional(),
    viewerDidAuthor: z.boolean().optional(),
});

const REVIEW_COMMENT_ID = /^\d{1,20}$/u;
const ISSUE_COMMENT_ID = /^issue-(\d{1,20})$/u;

/** The comments of a list of nodes; one that cannot be read, or has no usable id, is left out. */
export const commentsOf = (nodes: unknown[], prefix = ""): ThreadComment[] =>
    nodes.flatMap((node) => {
        const { data } = commentSchema.safeParse(node);
        const id = String(data?.fullDatabaseId ?? "");

        if (data === undefined || !REVIEW_COMMENT_ID.test(id)) {
            return [];
        }

        return [
            {
                authorLogin: data.author?.login ?? "ghost",
                body: cutText(data.body, COMMENT_MAX_CHARS),
                ...(data.body.length > COMMENT_MAX_CHARS && { bodyTruncated: true as const }),
                // The host also lets a maintainer rewrite other people's comments.
                ...(data.viewerDidAuthor === true && data.viewerCanUpdate === true && { canEdit: true }),
                createdAt: toMs(data.createdAt),
                id: `${prefix}${id}`,
                ...(data.author?.__typename === "Bot" && { isBot: true as const }),
                ...(data.url?.startsWith(`${GITHUB_WEB_ORIGIN}/`) && { url: data.url }),
            },
        ];
    });

const DISCUSSIONS_QUERY = `query ($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(first: ${DISCUSSION_PAGE_SIZE}, after: $after) {
        totalCount
        pageInfo { endCursor hasNextPage }
        nodes { ${COMMENT_FIELDS} }
      }
    }
  }
}`;

const discussionsSchema = z.object({
    repository: z
        .object({
            pullRequest: z
                .object({
                    comments: z.object({
                        nodes: z.array(z.unknown()),
                        pageInfo: z.object({ endCursor: z.string().nullable(), hasNextPage: z.boolean() }),
                        totalCount: z.number(),
                    }),
                })
                .nullable(),
        })
        .nullable(),
});

const addressOf = (ref: PullRequestRef): { name: string; number: number; owner: string } => {
    const parts = splitGithubRepo(ref.repository);

    if (!parts || !Number.isSafeInteger(ref.number) || ref.number < 1) {
        throw new HostApiError("Not a GitHub pull request address", 404);
    }

    return { ...parts, number: ref.number };
};

export const listDiscussions = async (request: HostRequest, ref: PullRequestRef, after: string | null): Promise<CursorPage<Discussion>> => {
    const { repository } = await graphqlRequest(request, DISCUSSIONS_QUERY, { ...addressOf(ref), after }, discussionsSchema);
    const comments = repository?.pullRequest?.comments;

    if (comments === undefined) {
        throw new HostApiError("The pull request was not found", 404);
    }

    return {
        endCursor: comments.pageInfo.endCursor,
        hasMore: comments.pageInfo.hasNextPage,
        // GitHub has no replies or resolving here: each comment stands on its own.
        items: commentsOf(comments.nodes, "issue-").map((comment) => {
            return { canReply: false, canResolve: false, canUnresolve: false, comments: [comment], id: comment.id, isResolvable: false, isResolved: false };
        }),
        total: comments.totalCount,
    };
};

const changedCommentsSchema = z.array(z.object({ updated_at: z.string(), user: z.object({ login: z.string(), type: z.string().optional() }).nullable() }));

export const newestNoteAt = async (request: HostRequest, ref: PullRequestRef, since: number): Promise<number | null> => {
    const { name, number, owner } = addressOf(ref);
    const query = { per_page: CHANGED_COMMENTS, since: new Date(since).toISOString() };
    const read = async (path: string, order = {}) =>
        parse(
            changedCommentsSchema,
            await readJson(await request(`/repos/${owner}/${name}/${path}/${String(number)}/comments`, { query: { ...query, ...order } })),
        );
    const [login, onWhole, onFiles] = await Promise.all([signedInLogin(request), read("issues"), read("pulls", { direction: "desc", sort: "updated" })]);

    return newestAfter(
        since,
        [...onWhole, ...onFiles].flatMap((comment) =>
            comment.user === null || comment.user.type === "Bot" || comment.user.login === login ? [] : [toMs(comment.updated_at)],
        ),
    );
};

export const postComment = async (request: HostRequest, ref: PullRequestRef, body: string): Promise<{ id: string }> => {
    const { name, number, owner } = addressOf(ref);
    const response = await request(`/repos/${owner}/${name}/issues/${String(number)}/comments`, { json: { body }, method: "POST" });

    try {
        return { id: `issue-${String(parse(z.object({ id: z.number() }), await readJson(response)).id)}` };
    } catch {
        // The host answered 2xx, so it took the comment; a retry would post it a second time.
        throw new HostApiError("The host's answer to the comment could not be read", 0, false, { unconfirmed: true });
    }
};

const storedCommentSchema = z.object({
    body: z.string().nullable(),
    /** On a comment on the pull request as a whole; a review comment names its pull request in `pull_request_url`. */
    issue_url: z.string().optional(),
    pull_request_url: z.string().optional(),
    user: z.object({ login: z.string() }).nullable(),
});

const withLineFeeds = (text: string): string => text.replaceAll("\r\n", "\n");

/** An image or a video pasted into a text on GitHub. */
const ATTACHMENT = /^https:\/\/github\.com\/user-attachments\/assets\/(?<id>[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/u;

/**
 * Where an attachment of the description or of one comment is. GitHub's API has no call for one, and its page wants a sign-in there. But
 * a text read as HTML has each of its attachments under a signed address that holds for some minutes. The token so goes to the API
 * alone, and only an attachment that is in this very text can be found.
 */
export const readUpload = async (
    request: HostRequest,
    ref: PullRequestRef,
    { commentId, url }: { commentId: string | null; url: string },
): Promise<Response> => {
    const { name, number, owner } = addressOf(ref);
    const attachment = ATTACHMENT.exec(url)?.groups?.["id"];
    const onWhole = ISSUE_COMMENT_ID.exec(commentId ?? "")?.[1];

    if (attachment === undefined || (commentId !== null && onWhole === undefined && !REVIEW_COMMENT_ID.test(commentId))) {
        throw new HostApiError("Not an attachment of this pull request", 404);
    }

    let path = `pulls/${String(number)}`;

    if (commentId !== null) {
        path = onWhole === undefined ? `pulls/comments/${commentId}` : `issues/comments/${onWhole}`;
    }

    const html = parse(
        z.object({ body_html: z.string().nullable().optional(), issue_url: z.string().optional(), pull_request_url: z.string().optional() }),
        await readJson(await request(`/repos/${owner}/${name}/${path}`, { accept: "application/vnd.github.full+json" })),
    );

    // The address of a comment names the repository alone, so one of another pull request would answer as well.
    if (commentId !== null && !(html.issue_url ?? html.pull_request_url)?.endsWith(`/${String(number)}`)) {
        throw new HostApiError("That comment is not on this pull request", 404);
    }

    const signed = new RegExp(String.raw`https://private-user-images\.githubusercontent\.com/[\w/-]*${attachment}\.\w{1,5}\?jwt=[\w.-]+`, "u").exec(
        html.body_html ?? "",
    )?.[0];

    if (signed === undefined) {
        throw new HostApiError("The attachment is not in that text", 404);
    }

    return new Response(null, { headers: { location: signed }, status: 302 });
};

export const editComment = async (request: HostRequest, ref: PullRequestRef, commentId: string, edit: { body: string; bodyAtRead: string }): Promise<void> => {
    const { name, number, owner } = addressOf(ref);
    const onWhole = ISSUE_COMMENT_ID.exec(commentId)?.[1];

    if (onWhole === undefined && !REVIEW_COMMENT_ID.test(commentId)) {
        throw new HostApiError("Not a comment id", 404);
    }

    const path = `/repos/${owner}/${name}/${onWhole === undefined ? `pulls/comments/${commentId}` : `issues/comments/${onWhole}`}`;
    const [login, response] = await Promise.all([signedInLogin(request), request(path)]);
    const stored = parse(storedCommentSchema, await readJson(response));

    // The address names the repository alone, so a comment of another pull request would answer as well.
    if (!(stored.issue_url ?? stored.pull_request_url)?.endsWith(`/${String(number)}`)) {
        throw new HostApiError("That comment is not on this pull request", 404);
    }

    if (stored.user?.login.toLowerCase() !== login.toLowerCase()) {
        throw new HostApiError("Only your own comments can be changed", 403);
    }

    if (withLineFeeds(stored.body ?? "") !== withLineFeeds(edit.bodyAtRead)) {
        throw new HostApiError("The comment changed since it was read", 409, false, { detail: COMMENT_CHANGED_REASON });
    }

    await discard(await request(path, { json: { body: edit.body }, method: "PATCH" }));
};
