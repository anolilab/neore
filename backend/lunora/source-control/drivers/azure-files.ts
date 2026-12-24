/**
 * What a pull request changes, from the commit pair it is compared at: its files with patches made here, since the host has no
 * patch text, and its commits. Both are asked for by commit id, so a page is never read at a revision other than the one named.
 */
import z from "zod/v4";

import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { discard } from "../response";
import type { BranchComparison, CommitPage, FilePage, FileStatus, PullRequestFile, PullRequestRef } from "../types";
import type { AzureContext, Pull } from "./azure-context";
import { headOf, inParallel, readable, refOf, requireSha } from "./azure-context";
import { diffLines, isBinaryText } from "./azure-diff";
import { clampPage, fitPatches, toMs } from "./shared";

/** Files and commits listed for one pull request: ours, the host names no limit. */
export const AZURE_FILE_LIMIT = 1000;
export const AZURE_COMMIT_LIMIT = 1000;

/** Each file costs up to two more requests, for its two versions. */
const FILE_PAGE_SIZE = 50;
const COMMIT_PAGE_SIZE = 100;
/** Entries asked for at once, folders included, and how many times. */
const CHANGES_PAGE_SIZE = 2000;
const MAX_CHANGE_PAGES = 5;
/** A larger version of a file is not read: the file is then listed without a patch. */
const BLOB_MAX_BYTES = 1_000_000;
const BLOBS_AT_ONCE = 6;

const changeSchema = z.object({
    changeType: z.string(),
    item: z.object({
        gitObjectType: z.string().nullish(),
        objectId: z.string().nullish(),
        originalObjectId: z.string().nullish(),
        path: z.string().nullish(),
    }),
    /** Where a renamed file was. */
    sourceServerItem: z.string().nullish(),
});

const diffsSchema = z.object({
    aheadCount: z.int().nonnegative(),
    allChangesIncluded: z.boolean().nullish(),
    behindCount: z.int().nonnegative(),
    changes: z.array(z.unknown()).nullish(),
});

const commitSchema = z.object({
    author: z.object({ date: z.string().nullish(), name: z.string().nullish() }).nullish(),
    comment: z.string().nullish(),
    commitId: z.string(),
});

interface ChangedFile {
    after: string | null;
    before: string | null;
    path: string;
    previousPath: string | null;
    status: FileStatus;
}

interface Changes {
    ahead: number;
    files: ChangedFile[];
}

const withoutSlash = (path: string): string => (path.startsWith("/") ? path.slice(1) : path);

const statusOf = (types: ReadonlySet<string>): FileStatus => {
    if (types.has("add") || types.has("undelete")) {
        return "added";
    }

    if (types.has("delete")) {
        return "removed";
    }

    return types.has("rename") ? "renamed" : "modified";
};

const toChangedFile = ({ changeType, item, sourceServerItem }: z.infer<typeof changeSchema>): ChangedFile[] => {
    const types = new Set(changeType.split(",").map((type) => type.trim()));

    // A folder is listed beside its files, and a renamed file a second time where it was.
    if (item.path == null || item.gitObjectType === "tree" || types.has("sourceRename")) {
        return [];
    }

    const status = statusOf(types);

    return [
        {
            after: status === "removed" ? null : (item.objectId ?? null),
            before: status === "added" ? null : (item.originalObjectId ?? null),
            path: withoutSlash(item.path),
            previousPath: status === "renamed" && sourceServerItem != null ? withoutSlash(sourceServerItem) : null,
            status,
        },
    ];
};

/** The whole body, or `null` past `maxBytes`. Decoded with its byte order mark: a change that only adds or drops one is a change. */
const readWhole = async (response: Response, maxBytes: number): Promise<string | null> => {
    if (Number(response.headers.get("content-length")) > maxBytes) {
        await discard(response);

        return null;
    }

    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const body = response.body ?? [];
    let received = 0;
    let text = "";

    try {
        // Leaving the loop early cancels the body.
        for await (const chunk of body) {
            received += chunk.byteLength;

            if (received > maxBytes) {
                return null;
            }

            text += decoder.decode(chunk, { stream: true });
        }
    } catch {
        throw new HostApiError("The file could not be read", 0);
    }

    return text + decoder.decode();
};

export const createFileReads = (context: AzureContext) => {
    const changesRead = new WeakMap<HostRequest, Map<string, Promise<Changes>>>();

    const readDiffs = async (request: HostRequest, repo: string, base: Record<string, string>, head: string, page: { skip: number; top: number }) =>
        await context.read(request, `${context.repoPath(repo)}/diffs/commits`, diffsSchema, {
            query: {
                ...base,
                $skip: page.skip,
                $top: page.top,
                diffCommonCommit: "true",
                targetVersion: head,
                targetVersionType: "commit",
            },
        });

    const readChanges = async (request: HostRequest, repo: string, base: string, head: string): Promise<Changes> => {
        const files: ChangedFile[] = [];

        for (let page = 0; ; page += 1) {
            const diffs = await readDiffs(request, repo, { baseVersion: requireSha(base), baseVersionType: "commit" }, requireSha(head), {
                skip: page * CHANGES_PAGE_SIZE,
                top: CHANGES_PAGE_SIZE,
            });
            const changes = diffs.changes ?? [];

            files.push(...readable(changeSchema, changes).flatMap((change) => toChangedFile(change)));

            if (diffs.allChangesIncluded === true || changes.length < CHANGES_PAGE_SIZE || page + 1 >= MAX_CHANGE_PAGES) {
                return { ahead: diffs.aheadCount, files };
            }
        }
    };

    /** What the pull request changes. Two commits never compare differently, so one requester asks once for a pair. */
    const changesOf = async (request: HostRequest, repo: string, pull: Pull): Promise<Changes> => {
        const base = pull.lastMergeTargetCommit?.commitId ?? "";
        const head = headOf(pull);

        // Until the host has tried the merge of a new pull request it names neither commit.
        if (base === "" || head === "") {
            throw new HostApiError("The host is still preparing this pull request", 409);
        }

        const known = changesRead.get(request) ?? new Map<string, Promise<Changes>>();
        const key = `${repo}:${base}:${head}`;
        const reading = known.get(key) ?? readChanges(request, repo, base, head);

        known.set(key, reading);
        changesRead.set(request, known);
        reading.catch(() => known.delete(key));

        return await reading;
    };

    /** One version of a file as text; `null` when it is binary, too large, or no file at all (a submodule). */
    const readBlob = async (request: HostRequest, repo: string, sha: string): Promise<string | null> => {
        let response: Response;

        try {
            response = await context.ask(request, `${context.repoPath(repo)}/blobs/${encodeURIComponent(sha)}`, { query: { $format: "octetstream" } });
        } catch (error) {
            // The host answers 400 for an object the repository does not hold, as a submodule's commit is.
            if (error instanceof HostApiError && !error.rateLimited && [400, 404].includes(error.status)) {
                return null;
            }

            throw error;
        }

        const text = await readWhole(response, BLOB_MAX_BYTES);

        return text === null || isBinaryText(text) ? null : text;
    };

    const toFile = async (request: HostRequest, repo: string, change: ChangedFile): Promise<PullRequestFile> => {
        const { after, before, path, previousPath, status } = change;
        const file = { additions: 0, deletions: 0, patch: null, patchState: "host_omitted" as const, path, previousPath, status };

        // A rename alone: the same content under another name.
        if (after !== null && after === before) {
            return file;
        }

        const readVersion = async (sha: string | null): Promise<string | null> => (sha === null ? "" : await readBlob(request, repo, sha));
        const [old, current] = await Promise.all([readVersion(before), readVersion(after)]);

        if (old === null || current === null) {
            // Without its lines a renamed file reads as moved and nothing else, and a review would pass it over.
            return status === "renamed" ? { ...file, status: "changed" } : file;
        }

        const { additions, deletions, patch } = diffLines(old, current);

        return { ...file, additions, deletions, patch, patchState: patch === null ? "host_omitted" : "full" };
    };

    return {
        /** How a head commit compares with where a branch points now. */
        compare: async (request: HostRequest, repo: string, baseBranch: string, headSha: string): Promise<BranchComparison> => {
            if (refOf(baseBranch) === undefined) {
                throw new HostApiError("Not a branch to compare", 404);
            }

            const diffs = await readDiffs(request, repo, { baseVersion: baseBranch, baseVersionType: "branch" }, requireSha(headSha), { skip: 0, top: 1 });

            return { aheadBy: diffs.aheadCount, behindBy: diffs.behindCount };
        },
        /** How many files and commits a pull request holds; zero while the host still prepares it. */
        countChanges: async (request: HostRequest, repo: string, pull: Pull): Promise<{ commits: number; files: number }> => {
            if (headOf(pull) === "" || pull.lastMergeTargetCommit == null) {
                return { commits: 0, files: 0 };
            }

            const { ahead, files } = await changesOf(request, repo, pull);

            return { commits: ahead, files: files.length };
        },
        listCommits: async (request: HostRequest, ref: PullRequestRef, page: number): Promise<CommitPage> => {
            const current = clampPage(page, AZURE_COMMIT_LIMIT / COMMIT_PAGE_SIZE);
            const pull = await context.readPull(request, ref);
            const { ahead } = await changesOf(request, ref.repository, pull);
            // The host lists the newest first and this the oldest first, so the pages are counted from the list's end.
            const end = ahead - (current - 1) * COMMIT_PAGE_SIZE;

            if (end <= 0) {
                return { commits: [], hasMore: false, page: current };
            }

            const skip = Math.max(0, end - COMMIT_PAGE_SIZE);
            const commits = await context.list(request, `${context.repoPath(ref.repository)}/commits`, commitSchema, {
                query: {
                    "searchCriteria.$skip": skip,
                    "searchCriteria.$top": end - skip,
                    "searchCriteria.compareVersion.version": headOf(pull),
                    "searchCriteria.compareVersion.versionType": "commit",
                    "searchCriteria.itemVersion.version": pull.lastMergeTargetCommit?.commitId ?? "",
                    "searchCriteria.itemVersion.versionType": "commit",
                },
            });

            return {
                commits: commits.toReversed().map((commit) => {
                    return {
                        authorName: commit.author?.name ?? "",
                        committedAt: toMs(commit.author?.date),
                        message: commit.comment ?? "",
                        sha: commit.commitId,
                    };
                }),
                hasMore: skip > 0 && current < AZURE_COMMIT_LIMIT / COMMIT_PAGE_SIZE,
                page: current,
            };
        },
        listFiles: async (request: HostRequest, ref: PullRequestRef, page: number): Promise<FilePage> => {
            const current = clampPage(page, AZURE_FILE_LIMIT / FILE_PAGE_SIZE);
            const { files } = await changesOf(request, ref.repository, await context.readPull(request, ref));
            const start = (current - 1) * FILE_PAGE_SIZE;
            const listed = await inParallel(
                files.slice(start, start + FILE_PAGE_SIZE),
                BLOBS_AT_ONCE / 2,
                async (change) => await toFile(request, ref.repository, change),
            );

            return {
                files: fitPatches(listed),
                hasMore: files.length > start + FILE_PAGE_SIZE && current < AZURE_FILE_LIMIT / FILE_PAGE_SIZE,
                page: current,
            };
        },
    };
};
