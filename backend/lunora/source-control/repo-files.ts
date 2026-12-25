/**
 * Reading a repository's files at one commit, a folder at a time: the part of a driver behind the rule-file import
 * (`repo-rule-files.ts`), which decides what is read, how much and how many requests it may cost. A driver reads only what it is asked
 * for, never follows a symlink, and passes on what its requester throws.
 */
import type { HostRequest } from "./origin-fetch";

export interface RepoEntry {
    /** A symlink: its content is the path it leads to. */
    isLink: boolean;
    name: string;
    sha: string;
    /** In bytes. Always there for a file the caller wanted; one without it was not told by the host. */
    size?: number;
    type: "file" | "folder";
}

export interface RepoFolder {
    entries: RepoEntry[];
    /** The host, or the pages read, left entries out. */
    isCut: boolean;
}

export interface RepoAtCommit {
    commit: string;
    /** The content of a file by the id its folder gave it; `undefined` when the host holds none, or does not send it as bytes. */
    readBlob: (sha: string) => Promise<Uint8Array | undefined>;
    /**
     * One level of a folder its parent lists, by its path and the id given there; the root is `""`. `isWanted` says which files' sizes
     * are needed: a host that names none in a listing is asked for those alone.
     */
    readFolder: (path: string, sha: string | undefined, isWanted: (path: string) => boolean) => Promise<RepoFolder>;
}

export interface RepoFileReader {
    /** The repository at `commit`, looked up under this repository. `undefined` when it holds no such commit. */
    openCommit: (request: HostRequest, repo: string, commit: string) => Promise<RepoAtCommit | undefined>;
    /** The repository at the tip of `branch`, else of its default branch. `undefined` when it has no commit yet; a branch that is not there throws. */
    openTip: (request: HostRequest, repo: string, branch: string | undefined) => Promise<RepoAtCommit | undefined>;
}

/** A git tree entry's mode for a symlink. */
export const SYMLINK_MODE = "120000";

/** Base64 as bytes, or `undefined` when it is not base64. */
export const bytesOfBase64 = (content: string): Uint8Array | undefined => {
    try {
        return Uint8Array.from(atob(content.replaceAll(/\s/gu, "")), (character) => character.codePointAt(0) ?? 0);
    } catch {
        return undefined;
    }
};
