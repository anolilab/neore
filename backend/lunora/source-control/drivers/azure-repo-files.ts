/** Azure DevOps' part of `repo-files.ts`: git trees and blobs by their ids. A tree names the size of every file in it. */
import z from "zod/v4";

import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import type { RepoAtCommit, RepoEntry, RepoFileReader } from "../repo-files";
import { SYMLINK_MODE } from "../repo-files";
import type { AzureContext } from "./azure-context";
import { readable, refOf } from "./azure-context";

const entrySchema = z.object({
    gitObjectType: z.enum(["blob", "tree"]),
    mode: z.string().nullish(),
    objectId: z.string(),
    relativePath: z.string(),
    size: z.int().nonnegative().nullish(),
});

/** The host answers 400 for an id that is none of the repository's objects. */
const NOT_THERE = new Set([400, 404]);

export const azureFileReader = (
    context: AzureContext,
    readBlob: (request: HostRequest, repo: string, sha: string) => Promise<Uint8Array | null>,
): RepoFileReader => {
    const openAt = async (request: HostRequest, repo: string, commit: string): Promise<RepoAtCommit> => {
        const path = context.repoPath(repo);
        const { treeId } = await context.read(request, `${path}/commits/${encodeURIComponent(commit)}`, z.object({ treeId: z.string() }));

        return {
            commit,
            readBlob: async (sha) => (await readBlob(request, repo, sha)) ?? undefined,
            readFolder: async (_path, sha = treeId) => {
                const tree = await context.read(request, `${path}/trees/${encodeURIComponent(sha)}`, z.object({ treeEntries: z.array(z.unknown()) }));

                return {
                    entries: readable(entrySchema, tree.treeEntries).map((entry): RepoEntry => {
                        return {
                            isLink: entry.mode === SYMLINK_MODE,
                            name: entry.relativePath,
                            sha: entry.objectId,
                            size: entry.size ?? undefined,
                            type: entry.gitObjectType === "tree" ? "folder" : "file",
                        };
                    }),
                    isCut: false,
                };
            },
        };
    };

    return {
        openCommit: async (request, repo, commit) => {
            try {
                return await openAt(request, repo, commit);
            } catch (error) {
                if (error instanceof HostApiError && !error.rateLimited && NOT_THERE.has(error.status)) {
                    return undefined;
                }

                throw error;
            }
        },
        openTip: async (request, repo, branch) => {
            const path = context.repoPath(repo);
            const { defaultBranch } = branch === undefined ? await context.read(request, path, z.object({ defaultBranch: z.string().nullish() })) : {};
            const refName = branch === undefined ? defaultBranch : refOf(branch);

            if (refName == null) {
                if (branch === undefined) {
                    return undefined;
                }

                throw new HostApiError("Not a branch", 404);
            }

            const tip = await context.readRef(request, path, refName);

            if (tip === undefined) {
                throw new HostApiError("The branch was not found", 404);
            }

            return await openAt(request, repo, tip);
        },
    };
};
