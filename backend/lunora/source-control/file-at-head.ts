/**
 * The text of one file a pull request changes, at the head commit whose diff is on screen: for the lines around its changes.
 *
 * This is no general file reader. The path is looked up in the host's own list of what the pull request changes, and what is read is the
 * content that list (or the host, asked for that path at that commit) names, by its id: no path from a client is ever part of an address. The
 * content is passed on, and neither stored nor logged.
 */
import type { HostRequest } from "./origin-fetch";
import type { PullComparison, PullRequestRef } from "./types";

/** A larger file is not read: ours, as much as a page of patches may hold (`PAGE_PATCH_BUDGET_CHARS`). */
export const FILE_MAX_BYTES = 600_000;

/** The bytes of a blob; `undefined` for an id that is no file's content there, as a submodule's commit is. */
export type BlobRead = Uint8Array | "too_large" | undefined;

export interface ChangedFileReader {
    /**
     * The id of a changed file's content at the head. `undefined` when the pull request does not change `path`, `null` when it does and the
     * head holds no content for it (deleted, or a submodule). `page` is the page of the file list the path was on, for a host that has to
     * be asked for the list again.
     */
    find: (request: HostRequest, ref: PullRequestRef, at: PullComparison, file: { page: number; path: string }) => Promise<string | null | undefined>;
    /** Reads at most `maxBytes`, from the repository the pull request is in: it holds the commits of a fork's pull request, too. */
    readBlob: (request: HostRequest, repo: string, id: string, maxBytes: number) => Promise<BlobRead>;
}

/** Why a file has no text to show: the head is another one by now, or what the file is. */
export type FileRefusal = "moved" | "not_a_file" | "not_changed" | "not_text" | "too_large";

export type FileAtHead = { reason: FileRefusal } | { text: string };

/** The text, byte order mark included, as the patch has it. A NUL or bytes that are not UTF-8 make it none. */
const textOf = (bytes: Uint8Array): string | undefined => {
    if (bytes.includes(0)) {
        return undefined;
    }

    try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        return undefined;
    }
};

export const readFileAtHead = async (
    driver: { changedFiles: ChangedFileReader; readComparison: (request: HostRequest, ref: PullRequestRef) => Promise<PullComparison> },
    request: HostRequest,
    ref: PullRequestRef,
    { headSha, page, path }: { headSha: string; page: number; path: string },
): Promise<FileAtHead> => {
    const before = await driver.readComparison(request, ref);

    if (before.headSha !== headSha) {
        return { reason: "moved" };
    }

    const id = await driver.changedFiles.find(request, ref, before, { page, path });

    if (id === undefined) {
        return { reason: "not_changed" };
    }

    if (id === null) {
        return { reason: "not_a_file" };
    }

    // Asked again: a host's list of files names no commit, so a push meanwhile could have given the id of another version.
    const [blob, after] = await Promise.all([driver.changedFiles.readBlob(request, ref.repository, id, FILE_MAX_BYTES), driver.readComparison(request, ref)]);

    if (after.headSha !== headSha) {
        return { reason: "moved" };
    }

    if (blob === undefined) {
        return { reason: "not_a_file" };
    }

    if (blob === "too_large") {
        return { reason: "too_large" };
    }

    const text = textOf(blob);

    return text === undefined ? { reason: "not_text" } : { text };
};
