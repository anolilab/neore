/**
 * One GitLab server, as the parts of its driver share it: how a project and a merge request are addressed there, how a page of
 * a list is read, and what every write has in common.
 */
import z from "zod/v4";

import { graphqlRequest } from "../graphql";
import { HostApiError } from "../origin-fetch";
import type { HostRequest, HostRequestOptions } from "../origin-fetch";
import { pathOnServer, serverAddressOf } from "../repo-address";
import { parse, readJson } from "../response";
import type { PullRequestRef } from "../types";

export const GITLAB_PAGE_SIZE = 100;

export const SHA = /^[0-9a-f]{40,64}$/u;

export interface GitlabServer {
    /** The folder the server is mounted under, `/gitlab`; empty or unset at the root of its origin. */
    basePath?: string;
    /** `https://gitlab.com`. */
    origin: string;
}

// A name may start with a dot (`.dotfiles`) but is never a dot segment, and never starts with a dash: `/-/` ends the project's path
// in a web address.
const SEGMENT = /^(?!\.{1,2}$)[\w.][\w.-]{0,254}$/u;
const MAX_SEGMENTS = 21;

/** Whether this is a project's full path, subgroups included (`group/sub/project`). */
export const isProject = (project: string): boolean => {
    const segments = project.split("/");

    return segments.length >= 2 && segments.length <= MAX_SEGMENTS && segments.every((segment) => SEGMENT.test(segment));
};

export const userSchema = z.object({ bot: z.boolean().optional(), id: z.int(), username: z.string() });

/** The names GitLab keeps for the accounts behind a project's or group's access tokens. */
const TOKEN_ACCOUNT = /^(?:group|project)_\d+_bot(?:_\w+)?$/u;

/** Whether an account is no person's. GitLab says so since 19.5; an older server only by the names it reserves. */
export const isBotAccount = ({ bot, username }: z.infer<typeof userSchema>): boolean => bot ?? TOKEN_ACCOUNT.test(username);

export const pageInfoSchema = z.object({ endCursor: z.string().nullable(), hasNextPage: z.boolean() });

const mergeRequestSchema = z.object({
    // Whether members who can merge may push to the branch of a fork.
    allow_collaboration: z.boolean().nullable().optional(),
    author: userSchema.nullable(),
    created_at: z.string(),
    description: z.string().nullable(),
    detailed_merge_status: z.string().optional(),
    // Empty right after a merge request is created, until the host has made its diff.
    diff_refs: z.object({ head_sha: z.string().nullable(), start_sha: z.string().nullable() }).nullable().optional(),
    diverged_commits_count: z.number().optional(),
    draft: z.boolean().optional(),
    // The branch goes with the merge, as set on the merge request.
    force_remove_source_branch: z.boolean().nullable().optional(),
    // Null when there is none, left out when the user may not see the project's pipelines.
    head_pipeline: z.object({ id: z.int(), project_id: z.int(), status: z.string(), web_url: z.string().nullable().optional() }).nullable().optional(),
    id: z.int(),
    iid: z.int(),
    labels: z.array(z.string()).optional(),
    merge_commit_sha: z.string().nullable().optional(),
    // Auto-merge, under its first name.
    merge_when_pipeline_succeeds: z.boolean().optional(),
    merged_at: z.string().nullable().optional(),
    // The project's path as it is now: a renamed project still answers under its old one, but GraphQL does not look there.
    references: z.object({ full: z.string() }).optional(),
    reviewers: z.array(userSchema).nullable().optional(),
    sha: z.string().nullable(),
    source_branch: z.string(),
    // Null once a fork is deleted.
    source_project_id: z.int().nullable(),
    squash: z.boolean().optional(),
    squash_commit_sha: z.string().nullable().optional(),
    // What a merge would do, the project's own setting included; `squash` is only the merge request's.
    squash_on_merge: z.boolean().optional(),
    state: z.string(),
    target_branch: z.string(),
    target_project_id: z.int(),
    title: z.string(),
    updated_at: z.string(),
    web_url: z.string(),
});

export type MergeRequest = z.infer<typeof mergeRequestSchema>;

export const headOf = (mergeRequest: MergeRequest): string => mergeRequest.sha ?? mergeRequest.diff_refs?.head_sha ?? "";

/** The project's path for a GraphQL write. A merge request without one is on a server older than any this can write to. */
export const projectPathOf = (mergeRequest: MergeRequest): string => {
    const [project = ""] = mergeRequest.references?.full.split("!", 1) ?? [];

    if (!isProject(project)) {
        throw new HostApiError("The host did not name the merge request's project", 0);
    }

    return project;
};

/** The entries of a list that have the shape this reads: one odd row does not hide the rest. */
export const readable = <T>(schema: z.ZodType<T>, values: unknown[]): T[] =>
    values.flatMap((value) => {
        const parsed = schema.safeParse(value);

        return parsed.success ? [parsed.data] : [];
    });

export const readList = async (response: Response): Promise<unknown[]> => parse(z.array(z.unknown()), await readJson(response));

export const hasNextPage = (response: Response): boolean => (response.headers.get("x-next-page") ?? "") !== "";

/** How many rows the host says a list has. It leaves that out past 10,000 rows: then `seen`, and one more when a page follows. */
export const totalOf = (response: Response, seen: number): number => {
    const header = response.headers.get("x-total");
    const total = header === null ? NaN : Number(header);

    if (Number.isSafeInteger(total) && total >= 0) {
        return total;
    }

    return hasNextPage(response) ? seen + 1 : seen;
};

/** A refusal in our own words, which a person can act on. Nothing was written. */
export const refused = (reason: string, status = 422): HostApiError => new HostApiError(reason, status, false, { detail: reason });

/** The host took a write, but what became of it cannot be told: the person has to look there before trying again. */
export const unconfirmed = (message: string): HostApiError => new HostApiError(message, 0, false, { unconfirmed: true });

/** Reads the answer of a write the host accepted. It has happened, so an answer that cannot be read is never "try again". */
export const readWritten = async <T>(response: Response, schema: z.ZodType<T>, what: string): Promise<T> => {
    try {
        return parse(schema, await readJson(response));
    } catch {
        throw unconfirmed(`The host's answer to ${what} could not be read`);
    }
};

const COMMAND = /^(?=\/[a-z][\w-]*(?:\s|$))/gimu;

/**
 * A comment or a description as GitLab keeps it. A line that starts with `/word` is a quick action there: GitLab would RUN it
 * (`/merge`, `/approve`, `/close`) and drop it from the text; it reads none in a title. Text is never a command here, least of all an
 * agent's, so such a line starts with a space, which reads the same. The carriage returns go first, since GitLab removes them before
 * it looks for commands.
 */
export const plainText = (text: string): string => text.replaceAll("\r\n", "\n").replaceAll("\r", "").replaceAll(COMMAND, " ");

/** Whether two texts are the same once GitLab has kept them: it drops carriage returns and blanks at the end. */
export const isSameText = (left: string, right: string): boolean => left.replaceAll("\r", "").trimEnd() === right.replaceAll("\r", "").trimEnd();

/**
 * GitLab words a missing right to approve or merge as `401 Unauthorized`, which reads as a lost sign-in. Only for a write that
 * follows a read with the same token; an expired token says so in other words, and stays a 401.
 */
export const asMissingRight = async <T>(write: () => Promise<T>): Promise<T> => {
    try {
        return await write();
    } catch (error) {
        throw error instanceof HostApiError && error.status === 401 && error.detail === "401 Unauthorized"
            ? new HostApiError(error.message, 403, false, { detail: error.detail })
            : error;
    }
};

/** GitLab answers 403 both for a missing right and for a call it will not carry out; only the second says why. */
const FORBIDDEN_REASON = /^403 Forbidden - (?<reason>\S.*)$/u;

export interface GitlabHost {
    api: string;
    askGraphql: <T>(request: HostRequest, query: string, variables: Record<string, unknown>, schema: z.ZodType<T>) => Promise<T>;
    /** With its `.git`: GitLab redirects a clone without it. */
    cloneUrl: (address: string) => string;
    mergeRequestPath: (ref: PullRequestRef) => string;
    /** A GraphQL write. Its answer that cannot be read is unconfirmed: the host has taken it. */
    mutate: <T>(request: HostRequest, query: string, variables: Record<string, unknown>, schema: z.ZodType<T>) => Promise<T>;
    origin: string;
    /** The project's path on the server: a repository's address without the server in front of it. */
    projectOf: (address: string) => string;
    projectPath: (address: string) => string;
    /** The project's page. */
    projectUrl: (address: string) => string;
    pullRequestUrl: (ref: PullRequestRef) => string;
    readLogin: (request: HostRequest) => Promise<string>;
    readMergeRequest: (request: HostRequest, ref: PullRequestRef, query?: Record<string, string>) => Promise<MergeRequest>;
    /** The server's address, which every repository's address starts with. */
    server: string;
    webRoot: string;
    /** A link the host sent, kept only when it leads to this server. */
    webUrl: (url: string | null | undefined) => string | null;
    /** A write, whose refusal keeps the host's reason. */
    write: (request: HostRequest, path: string, options: HostRequestOptions & { method: "DELETE" | "POST" | "PUT" }) => Promise<Response>;
}

/** The variables that name a merge request in GraphQL: by its own id, which a renamed or moved project does not change. */
export const byId = (mergeRequest: MergeRequest): { id: string } => {
    return { id: `gid://gitlab/MergeRequest/${String(mergeRequest.id)}` };
};

export const createGitlabHost = ({ basePath = "", origin }: GitlabServer): GitlabHost => {
    const webRoot = `${origin}${basePath}`;
    const api = `${basePath}/api/v4`;
    const server = serverAddressOf({ basePath, origin });
    const logins = new WeakMap<HostRequest, Promise<string>>();

    /** The project's path in GitLab's own form: a repository's address without the server in front of it. */
    const projectOf = (address: string): string => {
        const project = pathOnServer(address, server);

        if (project === null || !isProject(project)) {
            throw new HostApiError("Not a GitLab project address", 404);
        }

        return project;
    };

    const projectPath = (address: string): string => `${api}/projects/${encodeURIComponent(projectOf(address))}`;

    const mergeRequestPath = (ref: PullRequestRef): string => {
        if (!Number.isSafeInteger(ref.number) || ref.number < 1) {
            throw new HostApiError("Not a GitLab merge request address", 404);
        }

        return `${projectPath(ref.repository)}/merge_requests/${String(ref.number)}`;
    };

    const askGraphql: GitlabHost["askGraphql"] = async (request, query, variables, schema) =>
        await graphqlRequest(request, query, variables, schema, `${basePath}/api/graphql`);

    return {
        api,
        askGraphql,
        cloneUrl: (address) => `${webRoot}/${projectOf(address)}.git`,
        mergeRequestPath,
        mutate: async (request, query, variables, schema) => {
            try {
                return await askGraphql(request, query, variables, schema);
            } catch (error) {
                throw error instanceof HostApiError && error.status === 0 ? unconfirmed("The host's answer to the change could not be read") : error;
            }
        },
        origin,
        projectOf,
        projectPath,
        projectUrl: (address) => `${webRoot}/${projectOf(address)}`,
        pullRequestUrl: (ref) => `${webRoot}/${projectOf(ref.repository)}/-/merge_requests/${String(ref.number)}`,
        readLogin: async (request) => {
            const known = logins.get(request);

            if (known) {
                return await known;
            }

            const read = (async () => parse(z.object({ username: z.string() }), await readJson(await request(`${api}/user`))).username)();

            logins.set(request, read);
            // A failed read is not kept, so a retry asks again.
            read.catch(() => logins.delete(request));

            return await read;
        },
        readMergeRequest: async (request, ref, query) => parse(mergeRequestSchema, await readJson(await request(mergeRequestPath(ref), { query }))),
        server,
        webRoot,
        webUrl: (url) => (url?.startsWith(`${webRoot}/`) ? url : null),
        write: async (request, path, options) => {
            try {
                return await request(path, options);
            } catch (error) {
                const refusal = error instanceof HostApiError && error.status === 403 && !error.rateLimited ? error : undefined;
                const reason = FORBIDDEN_REASON.exec(refusal?.detail ?? "")?.groups?.["reason"];

                throw refusal === undefined || reason === undefined ? error : new HostApiError(refusal.message, 422, false, { detail: reason });
            }
        },
    };
};
