/**
 * What a pull request changes, from the commit pair it is compared at: its files with patches made here, since the host has no
 * patch text, and its commits. Both are asked for by commit id, so a page is never read at a revision other than the one named.
 */
import z from "zod/v4";

import type { HostRequest } from "../origin-fetch";
import { HostApiError } from "../origin-fetch";
import { discard } from "../response";
import type { BranchComparison, CommitPage, FilePage, FileStatus, PullRequestFile, PullRequestRef } from "../types";
import type { AzureContext, PullAtHead } from "./azure-context";
import { inParallel, readable, refOf, requireSha } from "./azure-context";
import { decodeBoth, diffLines, isBinary } from "./azure-diff";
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
    /** How many entries there are of each kind, folders included, whatever part of them the answer lists. */
    changeCounts: z.record(z.string(), z.int().nonnegative()).nullish(),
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
    /** Entries past the last one read. Folders are among them, so it is at least as many files as are missing. */
    unread: number;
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

/** The whole body, or `null` past `maxBytes`. */
const readBytes = async (response: Response, maxBytes: number): Promise<Uint8Array | null> => {
    if (Number(response.headers.get("content-length")) > maxBytes) {
        await discard(response);

        return null;
    }

    const body = response.body ?? [];
    const chunks: Uint8Array[] = [];
    let received = 0;

    try {
        // Leaving the loop early cancels the body.
        for await (const chunk of body) {
            received += chunk.byteLength;

            if (received > maxBytes) {
                return null;
            }

            chunks.push(chunk);
        }
    } catch {
        throw new HostApiError("The file could not be read", 0);
    }

    const bytes = new Uint8Array(received);
    let offset = 0;

    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return bytes;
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
        let entries = 0;

        for (let page = 0; ; page += 1) {
            const diffs = await readDiffs(request, repo, { baseVersion: requireSha(base), baseVersionType: "commit" }, requireSha(head), {
                skip: page * CHANGES_PAGE_SIZE,
                top: CHANGES_PAGE_SIZE,
            });
            const changes = diffs.changes ?? [];

            entries += changes.length;
            files.push(...readable(changeSchema, changes).flatMap((change) => toChangedFile(change)));

            if (diffs.allChangesIncluded === true || changes.length < CHANGES_PAGE_SIZE) {
                return { ahead: diffs.aheadCount, files, unread: 0 };
            }

            if (page + 1 >= MAX_CHANGE_PAGES) {
                const total = Object.values(diffs.changeCounts ?? {}).reduce((sum, count) => sum + count, 0);

                // Told to be cut, the list is never passed off as whole, even without a count.
                return { ahead: diffs.aheadCount, files, unread: Math.max(1, total - entries) };
            }
        }
    };

    /** What changes between two commits. They never compare differently, so one requester asks once for a pair. */
    const changesBetween = async (request: HostRequest, repo: string, base: string, head: string): Promise<Changes> => {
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

    /** What the pull request changes. */
    const changesOf = async (request: HostRequest, repo: string, pull: PullAtHead): Promise<Changes> =>
        await changesBetween(request, repo, pull.lastMergeTargetCommit?.commitId ?? "", pull.head);

    /** One version of a file; `null` when it is binary, too large, or no file at all (a submodule). */
    const readBlob = async (request: HostRequest, repo: string, sha: string): Promise<Uint8Array | null> => {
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

        const bytes = await readBytes(response, BLOB_MAX_BYTES);

        return bytes === null || isBinary(bytes) ? null : bytes;
    };

    const toFile = async (request: HostRequest, repo: string, change: ChangedFile): Promise<PullRequestFile> => {
        const { after, before, path, previousPath, status } = change;
        const file = { additions: 0, deletions: 0, path, previousPath, status };

        // A rename alone: the same content under another name. All of its patch is that there is none.
        if (after !== null && after === before) {
            return { ...file, patch: "", patchState: "full" };
        }

        const readVersion = async (sha: string | null): Promise<Uint8Array | null> => (sha === null ? new Uint8Array() : await readBlob(request, repo, sha));
        const [old, current] = await Promise.all([readVersion(before), readVersion(after)]);

        if (old === null || current === null) {
            // Without its lines a renamed file reads as moved and nothing else, and a review would pass it over.
            return { ...file, patch: null, patchState: "host_omitted", status: status === "renamed" ? "changed" : status };
        }

        const { additions, deletions, patch } = diffLines(...decodeBoth(old, current));

        // Without a line that differs, both are the same or empty: an empty file that was added is shown whole.
        return { ...file, additions, deletions, patch: patch ?? "", patchState: "full" };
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
        /**
         * How many files and commits a pull request holds; zero while the host still prepares it. Past what is read, the entries that are
         * left are counted as files, so what is not listed is never missing from the count.
         */
        countChanges: async (request: HostRequest, repo: string, pull: PullAtHead): Promise<{ commits: number; files: number }> => {
            if (pull.head === "" || pull.lastMergeTargetCommit == null) {
                return { commits: 0, files: 0 };
            }

            const { ahead, files, unread } = await changesOf(request, repo, pull);

            return { commits: ahead, files: files.length + unread };
        },
        listCommits: async (request: HostRequest, ref: PullRequestRef, page: number): Promise<CommitPage> => {
            const current = clampPage(page, AZURE_COMMIT_LIMIT / COMMIT_PAGE_SIZE);
            const pull = await context.readPullAtHead(request, ref);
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
                    "searchCriteria.compareVersion.version": pull.head,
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
            const { files } = await changesOf(request, ref.repository, await context.readPullAtHead(request, ref));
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
        readBlob,
        /** The host's own id of each file's content, from the same list of changes the files are read from. */
        readFileVersions: async (
            request: HostRequest,
            ref: PullRequestRef,
            at: { baseSha: string; headSha: string },
            paths: ReadonlyArray<string>,
        ): Promise<ReadonlyMap<string, string>> => {
            const wanted = new Set(paths);
            const { files } = await changesBetween(request, ref.repository, at.baseSha, at.headSha);

            return new Map(
                files.flatMap(({ after, before, path }): [string, string][] => {
                    const version = after ?? (before === null ? null : `removed:${before}`);

                    return version !== null && wanted.has(path) ? [[path, version]] : [];
                }),
            );
        },
    };
};
