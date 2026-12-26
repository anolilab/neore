/**
 * What people wrote on a merge request: the threads on its files and the ones on the merge request as a whole. GitLab keeps both as
 * discussions, so a comment's id names its discussion and its note: a reply is posted to the first, an edit goes to the second.
 */
import z from "zod/v4";

import type { HostDriver } from "../driver";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { discard, parse, readJson } from "../response";
import type { CursorPage, Discussion, PullRequestRef, ReviewThread, ThreadComment } from "../types";
import { COMMENT_CHANGED_REASON } from "../types";
import { cutText } from "../../lib/cut-text";
import type { GitlabHost, MergeRequest } from "./gitlab-host";
import { byId, hasNextPage, headOf, isBotAccount, isSameText, pageInfoSchema, plainText, readable, readList, readWritten, userSchema } from "./gitlab-host";
import { clampPage, newestAfter, toMs } from "./shared";

const DISCUSSION_PAGE_SIZE = 50;
const MAX_DISCUSSION_PAGE = 100;
/** Discussions whose rights one read asks for; GitLab answers 100 at most. */
const RIGHTS_PAGE_SIZE = 100;
/** Pages of rights one read goes through. A discussion past them is not offered to be resolved. */
const MAX_RIGHTS_PAGES = 10;
const COMMENT_MAX_CHARS = 20_000;
/** Notes one look for a changed one reads, the last changed first. */
const CHANGED_NOTES = 100;
/** Notes one query asks the edit time of: GitLab limits how much a query may ask. */
const EDITS_PER_QUERY = 25;

const DISCUSSION_ID = /^[\da-f]{40}$/u;
/** `<discussion>:<note>` from a list, or the note alone from a comment just posted. */
const COMMENT_ID = /^(?:(?<discussion>[\da-f]{40}):)?(?<note>\d{1,20})$/u;

const lineSchema = z.object({ new_line: z.int().nullable().optional(), old_line: z.int().nullable().optional() });

const positionSchema = lineSchema.extend({
    head_sha: z.string().nullable().optional(),
    line_range: z.object({ start: lineSchema }).nullable().optional(),
    new_path: z.string().nullable().optional(),
    old_path: z.string().nullable().optional(),
});

const noteSchema = z.object({
    author: userSchema.nullable(),
    body: z.string(),
    created_at: z.string(),
    id: z.int(),
    position: positionSchema.nullable().optional(),
    resolvable: z.boolean().optional(),
    resolved: z.boolean().optional(),
    system: z.boolean(),
});

type Note = z.infer<typeof noteSchema>;

const discussionSchema = z.object({ id: z.string(), notes: z.array(noteSchema) });

const changedNoteSchema = z.object({ author: userSchema.nullable(), created_at: z.string(), id: z.int(), system: z.boolean(), updated_at: z.string() });

/** Whose hand a note was last changed by, and when: set by an edit of its text alone, while resolving or reopening it only moves `updated_at`. */
const editsSchema = z.record(
    z.string(),
    z.object({ lastEditedAt: z.string().nullable(), lastEditedBy: z.object({ username: z.string() }).nullable() }).nullable(),
);

const createdSchema = z.object({ id: z.int() });

const RIGHTS_QUERY = `query ($id: MergeRequestID!, $cursor: String) {
  mergeRequest(id: $id) {
    discussions(first: ${String(RIGHTS_PAGE_SIZE)}, after: $cursor) { nodes { id userPermissions { resolveNote } } pageInfo { endCursor hasNextPage } }
  }
}`;

const rightsSchema = z.object({
    mergeRequest: z
        .object({
            discussions: z.object({
                nodes: z.array(z.object({ id: z.string(), userPermissions: z.object({ resolveNote: z.boolean() }) })),
                pageInfo: pageInfoSchema,
            }),
        })
        .nullable(),
});

/** Lines of the new file where the comment has one, else of the old: a comment on an unchanged line names both. */
const lineOf = (line: z.infer<typeof lineSchema>, side: "new" | "old"): number | null => (side === "new" ? line.new_line : line.old_line) ?? null;

/** Whether the thread stands resolved, and whether it can be at all: a plain comment cannot. */
const resolutionOf = (notes: Note[]): { isResolved: boolean; resolvable: boolean } => {
    const resolvable = notes.some((note) => note.resolvable === true);

    return { isResolved: resolvable && notes.every((note) => note.resolvable !== true || note.resolved === true), resolvable };
};

interface DiscussionPage {
    endCursor: string | null;
    hasMore: boolean;
    /** Each with the notes people wrote; GitLab's own notes are left out, and a discussion of only those with them. */
    items: { id: string; notes: Note[] }[];
    systemNotes: number;
}

type GitlabComments = Required<
    Pick<HostDriver, "editComment" | "listDiscussions" | "listThreads" | "newestNoteAt" | "postComment" | "replyToThread" | "setThreadResolved">
>;

export const gitlabComments = (host: GitlabHost): GitlabComments => {
    const readPage = async (request: HostRequest, path: string, after: string | null): Promise<DiscussionPage> => {
        const page = clampPage(after === null ? 1 : Number(after), MAX_DISCUSSION_PAGE);
        const response = await request(`${path}/discussions`, { query: { page, per_page: DISCUSSION_PAGE_SIZE } });
        let systemNotes = 0;
        const items = readable(discussionSchema, await readList(response)).flatMap(({ id, notes }) => {
            const written = notes.filter((note) => !note.system);

            systemNotes += notes.length - written.length;

            return written.length === 0 ? [] : [{ id, notes: written }];
        });
        const hasMore = hasNextPage(response) && page < MAX_DISCUSSION_PAGE;

        return { endCursor: hasMore ? String(page + 1) : null, hasMore, items, systemNotes };
    };

    /** Which of `wanted` the signed-in user may resolve: a developer any, the merge request's author any, anyone else their own. */
    const readRights = async (request: HostRequest, mergeRequest: MergeRequest, wanted: string[]): Promise<ReadonlySet<string>> => {
        const missing = new Set(wanted);
        const allowed = new Set<string>();
        let cursor: string | null = null;

        for (let page = 1; page <= MAX_RIGHTS_PAGES && missing.size > 0; page += 1) {
            const { mergeRequest: found }: z.infer<typeof rightsSchema> = await host.askGraphql(
                request,
                RIGHTS_QUERY,
                { ...byId(mergeRequest), cursor },
                rightsSchema,
            );
            const told = found?.discussions.nodes ?? [];

            for (const { id, userPermissions } of told) {
                const discussion = id.slice(id.lastIndexOf("/") + 1);

                if (missing.delete(discussion) && userPermissions.resolveNote) {
                    allowed.add(discussion);
                }
            }

            cursor = found?.discussions.pageInfo.hasNextPage === true ? found.discussions.pageInfo.endCursor : null;

            if (cursor === null) {
                break;
            }
        }

        return allowed;
    };

    /** When the text of each of `notes` was last edited. A server before 15.9 cannot say: there only a new note counts. */
    const readEdits = async (request: HostRequest, notes: z.infer<typeof changedNoteSchema>[], login: string): Promise<number[]> => {
        const fields = notes
            .filter((note) => note.updated_at !== note.created_at)
            .map(({ id }) => `n${String(id)}: note(id: "gid://gitlab/Note/${String(id)}") { lastEditedAt lastEditedBy { username } }`);
        const queries = Array.from({ length: Math.ceil(fields.length / EDITS_PER_QUERY) }, (_, index) =>
            fields.slice(index * EDITS_PER_QUERY, (index + 1) * EDITS_PER_QUERY).join(" "),
        );

        try {
            const answers = await Promise.all(queries.map(async (query) => await host.askGraphql(request, `query { ${query} }`, {}, editsSchema)));

            return answers
                .flatMap((edits) => Object.values(edits))
                .flatMap((edit) => (edit?.lastEditedBy == null || edit.lastEditedBy.username === login ? [] : [toMs(edit.lastEditedAt)]));
        } catch (error) {
            if (error instanceof HostApiError && error.status === 422) {
                return [];
            }

            throw error;
        }
    };

    const toComments = (ref: PullRequestRef, discussion: string, notes: Note[], login: string): ThreadComment[] =>
        notes.map((note) => {
            return {
                authorLogin: note.author?.username ?? "ghost",
                body: cutText(note.body, COMMENT_MAX_CHARS),
                ...(note.body.length > COMMENT_MAX_CHARS && { bodyTruncated: true as const }),
                // GitLab also lets a maintainer rewrite other people's comments.
                ...(note.author?.username === login && { canEdit: true }),
                createdAt: toMs(note.created_at),
                id: `${discussion}:${String(note.id)}`,
                ...(note.author !== null && isBotAccount(note.author) && { isBot: true as const }),
                url: `${host.pullRequestUrl(ref)}#note_${String(note.id)}`,
            };
        });

    const readAll = async (request: HostRequest, ref: PullRequestRef, after: string | null) => {
        // First, so that an address that is none asks the host nothing.
        const path = host.mergeRequestPath(ref);
        const [mergeRequest, page, login] = await Promise.all([host.readMergeRequest(request, ref), readPage(request, path, after), host.readLogin(request)]);
        const resolvable = page.items.filter(({ notes }) => resolutionOf(notes).resolvable).map(({ id }) => id);

        return { allowed: await readRights(request, mergeRequest, resolvable), login, mergeRequest, page };
    };

    const listThreads = async (request: HostRequest, ref: PullRequestRef, after: string | null): Promise<CursorPage<ReviewThread>> => {
        const { allowed, login, mergeRequest, page } = await readAll(request, ref, after);
        const items = page.items.flatMap(({ id, notes }): ReviewThread[] => {
            const position = notes[0]?.position;
            const file = position?.new_path ?? position?.old_path;

            // A thread on the merge request as a whole belongs to no file.
            if (position == null || file == null) {
                return [];
            }

            // The host moves a thread's position along with a push until its lines change; then the lines are of an earlier commit.
            const isOutdated = position.head_sha !== headOf(mergeRequest);
            const side = position.new_line == null && position.old_line != null ? "old" : "new";
            // Null for a thread on a whole file or an image, too: it has no line to show it at.
            const line = isOutdated ? null : lineOf(position, side);
            const start = line === null || position.line_range == null ? null : lineOf(position.line_range.start, side);
            const { isResolved } = resolutionOf(notes);
            const mayResolve = allowed.has(id);

            return [
                {
                    canResolve: mayResolve && !isResolved,
                    canUnresolve: mayResolve && isResolved,
                    commentCount: notes.length,
                    comments: toComments(ref, id, notes, login),
                    id,
                    isOutdated,
                    isResolved,
                    line,
                    path: file,
                    side,
                    startLine: start === line ? null : start,
                },
            ];
        });

        return { ...page, items };
    };

    const listDiscussions = async (request: HostRequest, ref: PullRequestRef, after: string | null): Promise<CursorPage<Discussion>> => {
        const { allowed, login, page } = await readAll(request, ref, after);
        const items = page.items.flatMap(({ id, notes }): Discussion[] => {
            const position = notes[0]?.position;

            if ((position?.new_path ?? position?.old_path) != null) {
                return [];
            }

            const { isResolved, resolvable } = resolutionOf(notes);
            const mayResolve = allowed.has(id);

            return [
                {
                    // A reply to a plain comment turns it into a thread.
                    canReply: true,
                    canResolve: mayResolve && !isResolved,
                    canUnresolve: mayResolve && isResolved,
                    comments: toComments(ref, id, notes, login),
                    id,
                    isResolvable: resolvable,
                    isResolved,
                },
            ];
        });

        return { ...page, items };
    };

    return {
        editComment: async (request, ref, commentId, edit) => {
            const note = COMMENT_ID.exec(commentId)?.groups?.["note"];

            if (note === undefined) {
                throw new HostApiError("Not a comment id", 404);
            }

            const path = `${host.mergeRequestPath(ref)}/notes/${note}`;
            const [login, stored] = await Promise.all([
                host.readLogin(request),
                request(path).then(async (response) => parse(noteSchema, await readJson(response))),
            ]);

            if (stored.system || stored.author?.username !== login) {
                throw new HostApiError("Only your own comments can be changed", 403);
            }

            if (!isSameText(stored.body, edit.bodyAtRead)) {
                throw new HostApiError("The comment changed since it was read", 409, false, { detail: COMMENT_CHANGED_REASON });
            }

            await discard(await host.write(request, path, { json: { body: plainText(edit.body) }, method: "PUT" }));
        },
        listDiscussions,
        listThreads,
        newestNoteAt: async (request, ref, since) => {
            const [response, login] = await Promise.all([
                request(`${host.mergeRequestPath(ref)}/notes`, { query: { order_by: "updated_at", per_page: CHANGED_NOTES, sort: "desc" } }),
                host.readLogin(request),
            ]);

            const changed = readable(changedNoteSchema, await readList(response)).filter(
                (note) => !note.system && note.author !== null && note.author.username !== login && !isBotAccount(note.author) && toMs(note.updated_at) > since,
            );

            return newestAfter(since, [...changed.map((note) => toMs(note.created_at)), ...(await readEdits(request, changed, login))]);
        },
        postComment: async (request, ref, body) => {
            const response = await host.write(request, `${host.mergeRequestPath(ref)}/notes`, { json: { body: plainText(body) }, method: "POST" });

            const { id } = await readWritten(response, createdSchema, "the comment");

            return { id: String(id) };
        },
        replyToThread: async (request, ref, commentId, body) => {
            const discussion = COMMENT_ID.exec(commentId)?.groups?.["discussion"];

            if (discussion === undefined) {
                throw new HostApiError("Not a comment of a thread", 404);
            }

            const path = `${host.mergeRequestPath(ref)}/discussions/${discussion}/notes`;
            const response = await host.write(request, path, { json: { body: plainText(body) }, method: "POST" });

            const { id } = await readWritten(response, createdSchema, "the reply");

            return { id: `${discussion}:${String(id)}` };
        },
        setThreadResolved: async (request, ref, threadId, resolved) => {
            if (!DISCUSSION_ID.test(threadId)) {
                throw new HostApiError("Not a thread id", 404);
            }

            const response = await host.write(request, `${host.mergeRequestPath(ref)}/discussions/${threadId}`, { json: { resolved }, method: "PUT" });
            const { notes } = parse(discussionSchema, await readJson(response));

            // An answer without the state asked for is a thread the host did not change.
            if (resolutionOf(notes).isResolved !== resolved) {
                throw new HostApiError("The host did not confirm the thread change", 0);
            }
        },
    };
};
