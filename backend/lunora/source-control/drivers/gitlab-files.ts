/**
 * GitLab's part of `repo-files.ts`. A folder is listed by its path at the commit, a page at a time, without the size of anything in it:
 * the sizes of the files wanted are asked for in one GraphQL call.
 */
import z from "zod/v4";

import { HostApiError } from "../origin-fetch";
import type { HostRequest } from "../origin-fetch";
import type { RepoAtCommit, RepoEntry, RepoFileReader } from "../repo-files";
import { bytesOfBase64, SYMLINK_MODE } from "../repo-files";
import { parse, readJson } from "../response";
import type { GitlabHost } from "./gitlab-host";
import { GITLAB_PAGE_SIZE, hasNextPage, readable, readList } from "./gitlab-host";

/** Pages read of one folder: a folder that holds more is said to be cut. */
const MAX_FOLDER_PAGES = 5;

const projectSchema = z.object({ default_branch: z.string().nullish(), path_with_namespace: z.string() });

const entrySchema = z.object({ id: z.string(), mode: z.string(), name: z.string(), path: z.string(), type: z.enum(["blob", "tree"]) });

// A size is a BigInt, which travels as text.
const sizesSchema = z.object({
    project: z
        .object({
            repository: z
                .object({ blobs: z.object({ nodes: z.array(z.object({ oid: z.string(), path: z.string(), size: z.coerce.number() }).nullable()) }).nullable() })
                .nullable(),
        })
        .nullable(),
});

const SIZES_QUERY = `query ($project: ID!, $commit: String!, $paths: [String!]!) {
  project(fullPath: $project) { repository { blobs(ref: $commit, paths: $paths, first: ${String(GITLAB_PAGE_SIZE)}) { nodes { path oid size } } } }
}`;

const isNotFound = (error: unknown): boolean => error instanceof HostApiError && error.status === 404;

export const gitlabFileReader = (host: GitlabHost): RepoFileReader => {
    const readProject = async (request: HostRequest, repo: string) => parse(projectSchema, await readJson(await request(host.projectPath(repo))));

    /** The sizes of `paths` by path and id, a page of them at a time. */
    const readSizes = async (request: HostRequest, project: string, commit: string, paths: string[]): Promise<Map<string, number>> => {
        const sizes = new Map<string, number>();

        for (let start = 0; start < paths.length; start += GITLAB_PAGE_SIZE) {
            const answer = await host.askGraphql(request, SIZES_QUERY, { commit, paths: paths.slice(start, start + GITLAB_PAGE_SIZE), project }, sizesSchema);
            const nodes = answer.project?.repository?.blobs?.nodes ?? [];

            for (const node of nodes) {
                if (node !== null && Number.isSafeInteger(node.size)) {
                    sizes.set(`${node.oid} ${node.path}`, node.size);
                }
            }
        }

        // Files the listing just named, and the host tells the size of none: that is a failure, never an empty folder.
        if (paths.length > 0 && sizes.size === 0) {
            throw new HostApiError("The host did not name the size of any file", 0);
        }

        return sizes;
    };

    const atCommit = (request: HostRequest, repo: string, project: string, commit: string): RepoAtCommit => {
        const base = `${host.projectPath(repo)}/repository`;

        return {
            commit,
            readBlob: async (sha) => {
                try {
                    const response = await request(`${base}/blobs/${encodeURIComponent(sha)}`);
                    const blob = z.object({ content: z.string(), encoding: z.literal("base64") }).safeParse(await readJson(response));

                    return blob.success ? bytesOfBase64(blob.data.content) : undefined;
                } catch (error) {
                    if (isNotFound(error)) {
                        return undefined;
                    }

                    throw error;
                }
            },
            readFolder: async (path, _sha, isWanted) => {
                const listed: z.infer<typeof entrySchema>[] = [];
                let isCut: boolean;
                let page = 0;

                do {
                    page += 1;

                    const response = await request(`${base}/tree`, { query: { page, path, per_page: GITLAB_PAGE_SIZE, ref: commit } });

                    listed.push(...readable(entrySchema, await readList(response)));
                    isCut = hasNextPage(response);
                } while (isCut && page < MAX_FOLDER_PAGES);

                const wanted = listed.filter((entry) => entry.type === "blob" && isWanted(entry.path)).map((entry) => entry.path);
                const sizes = await readSizes(request, project, commit, wanted);

                return {
                    entries: listed.map((entry): RepoEntry => {
                        return {
                            isLink: entry.mode === SYMLINK_MODE,
                            name: entry.name,
                            sha: entry.id,
                            size: sizes.get(`${entry.id} ${entry.path}`),
                            type: entry.type === "tree" ? "folder" : "file",
                        };
                    }),
                    // A file without its size is not read, so a listing that lost one is not whole.
                    isCut: isCut || sizes.size < wanted.length,
                };
            },
        };
    };

    return {
        openCommit: async (request, repo, commit) => {
            const project = await readProject(request, repo);

            try {
                await request(`${host.projectPath(repo)}/repository/commits/${encodeURIComponent(commit)}`);
            } catch (error) {
                if (isNotFound(error)) {
                    return undefined;
                }

                throw error;
            }

            return atCommit(request, repo, project.path_with_namespace, commit);
        },
        openTip: async (request, repo, branch) => {
            const project = await readProject(request, repo);

            // Left out, not empty: how GitLab answers someone who may see the project and not its code.
            if (project.default_branch === undefined) {
                throw new HostApiError("The project's code may not be read", 403);
            }

            const name = branch ?? project.default_branch;

            if (name === null) {
                return undefined;
            }

            let found: unknown;

            try {
                found = await readJson(await request(`${host.projectPath(repo)}/repository/branches/${encodeURIComponent(name)}`));
            } catch (error) {
                // A project without a commit can name the default branch it will have.
                if (branch === undefined && isNotFound(error)) {
                    return undefined;
                }

                throw error;
            }

            return atCommit(request, repo, project.path_with_namespace, parse(z.object({ commit: z.object({ id: z.string() }) }), found).commit.id);
        },
    };
};
