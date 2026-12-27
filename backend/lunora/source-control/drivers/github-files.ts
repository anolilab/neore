/** GitHub's part of `repo-files.ts`: git trees and blobs by their ids. A tree names the size of every file in it. */
import z from "zod/v4";

import type { BlobRead } from "../file-at-head";
import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import type { RepoAtCommit, RepoEntry, RepoFileReader } from "../repo-files";
import { bytesOfBase64, SYMLINK_MODE } from "../repo-files";
import { parse, readBytes, readJson } from "../response";
import { splitGithubRepo } from "./github-address";

const entrySchema = z.object({
    mode: z.string().optional(),
    path: z.string(),
    sha: z.string(),
    size: z.number().optional(),
    type: z.enum(["blob", "tree"]),
});

const treeSchema = z.object({ tree: z.array(z.unknown()).optional(), truncated: z.boolean().optional() });

const tipSchema = z.array(z.object({ commit: z.object({ tree: z.object({ sha: z.string() }) }), sha: z.string() }));

/** The commit or blob is not there: 404, 422 (not a valid object), or 409 (an emptied repository). */
const NOT_THERE = new Set([404, 409, 422]);

const isNotThere = (error: unknown): boolean => error instanceof HostApiError && NOT_THERE.has(error.status);

const repoPath = (repo: string): string => {
    const parts = splitGithubRepo(repo);

    if (!parts) {
        throw new HostApiError("Not a GitHub repository address", 404);
    }

    return `/repos/${parts.owner}/${parts.name}`;
};

/** A blob's bytes as they are, not wrapped in JSON, so a large one is left after `maxBytes`. */
export const readGithubBlob = async (request: HostRequest, repo: string, sha: string, maxBytes: number): Promise<BlobRead> => {
    try {
        const response = await request(`${repoPath(repo)}/git/blobs/${encodeURIComponent(sha)}`, { accept: "application/vnd.github.raw+json" });

        return (await readBytes(response, maxBytes)) ?? "too_large";
    } catch (error) {
        if (isNotThere(error)) {
            return undefined;
        }

        throw error;
    }
};

const atCommit = (request: HostRequest, path: string, commit: string, root: string): RepoAtCommit => {
    return {
        commit,
        readBlob: async (sha) => {
            try {
                const response = await request(`${path}/git/blobs/${encodeURIComponent(sha)}`);
                const blob = z.object({ content: z.string(), encoding: z.literal("base64") }).safeParse(await readJson(response));

                return blob.success ? bytesOfBase64(blob.data.content) : undefined;
            } catch (error) {
                if (isNotThere(error)) {
                    return undefined;
                }

                throw error;
            }
        },
        readFolder: async (_path, sha = root) => {
            const { tree = [], truncated } = parse(treeSchema, await readJson(await request(`${path}/git/trees/${encodeURIComponent(sha)}`)));

            return {
                entries: tree.flatMap((value): RepoEntry[] => {
                    const { data: entry } = entrySchema.safeParse(value);

                    return entry === undefined
                        ? []
                        : [
                              {
                                  isLink: entry.mode === SYMLINK_MODE,
                                  name: entry.path,
                                  sha: entry.sha,
                                  size: entry.size,
                                  type: entry.type === "tree" ? "folder" : "file",
                              },
                          ];
                }),
                isCut: truncated === true,
            };
        },
    };
};

export const githubFileReader: RepoFileReader = {
    openCommit: async (request, repo, commit) => {
        const path = repoPath(repo);

        try {
            const found = await readJson(await request(`${path}/git/commits/${encodeURIComponent(commit)}`));

            return atCommit(request, path, commit, parse(z.object({ tree: z.object({ sha: z.string() }) }), found).tree.sha);
        } catch (error) {
            if (isNotThere(error)) {
                return undefined;
            }

            throw error;
        }
    },
    openTip: async (request, repo, branch) => {
        const path = repoPath(repo);

        try {
            const response = await request(`${path}/commits`, { query: { per_page: 1, ...(branch !== undefined && { sha: branch }) } });
            const [tip] = parse(tipSchema, await readJson(response));

            return tip && atCommit(request, path, tip.sha, tip.commit.tree.sha);
        } catch (error) {
            // How the host answers for a repository without a commit.
            if (error instanceof HostApiError && error.status === 409) {
                return undefined;
            }

            throw error;
        }
    },
};
