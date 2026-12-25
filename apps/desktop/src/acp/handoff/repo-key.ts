import { createHmac } from "node:crypto";

import type { Git } from "../commit";
import { realpathOrEmpty, runGitCommand } from "../commit";
import type { MoveGit } from "../move/enumerate";
import { gitIn } from "../move/enumerate";
import type { SignedPostOptions } from "../signed-post";
import { isRecord, postSigned } from "../signed-post";
import { normalisedRemote } from "./remote";

/**
 * The keyed hashes that stand for a repository and for a pushed commit outside this computer. The key is the account's own (`POST /hosts/repo-key`), made
 * by the backend from a secret of its own: two people's hashes of one address differ, and the stored rows alone give neither the address nor the commit
 * away. The backend could still test a guess against one. The key is kept in memory only here, for the pairing it was given to.
 */
const HASH_DIGITS = 32;
const KEY_SHAPE = /^[0-9a-f]{64}$/u;
const KEY_TIMEOUT_MS = 5000;
/** The most the reading of the folders' addresses takes: the ones that were not read by then are not named. */
const FOLDERS_TIMEOUT_MS = 5000;
/** How long the backend's word on whether it wants the hashes is taken for. */
const OFFERS_KEEP_MS = 30 * 60_000;
const NEWLINE_END = /\n$/u;

const keyed = (key: string, kind: "commit" | "repository", value: string): string =>
    createHmac("sha256", Buffer.from(key, "hex")).update(`neore.${kind}\n${value}`).digest("hex").slice(0, HASH_DIGITS);

/** The hash of a remote's address, or `undefined` when it names no repository another computer could have. */
export const repoKeyOf = (key: string, remote: string): string | undefined => {
    const address = normalisedRemote(remote);

    return address === undefined ? undefined : keyed(key, "repository", address);
};

/** The hash that ties a handoff branch to the one commit that was pushed on it. */
export const sealOf = (key: string, commit: string): string => keyed(key, "commit", commit);

interface RepoKeysOptions extends SignedPostOptions {
    /** This computer's own paired device, `undefined` while it has none. */
    deviceId: () => string | undefined;
    endpoint: URL;
    git?: Git;
    now?: () => number;
}

/** The hash of the repository this folder is the top of; none for a folder that is no such top, or whose `origin` names nothing another computer could have. */
const hashOf = async (run: MoveGit, folderPath: string, key: string): Promise<string | undefined> => {
    const top = await run(["rev-parse", "--show-toplevel"]);
    const origin = await run(["remote", "get-url", "origin"]);
    const isTop = top.code === 0 && (await realpathOrEmpty(top.stdout.replace(NEWLINE_END, ""))) === folderPath;

    return isTop && origin.code === 0 ? repoKeyOf(key, origin.stdout) : undefined;
};

export class RepoKeys {
    private held: { deviceId: string; key: string } | undefined;

    /** The hashes as they were last read, for a folder that cannot be read in time. */
    private named: Record<string, string> = {};

    /** Whether the backend wants the folders' repositories named for this account, and when it said so. */
    private offers: { at: number; wanted: boolean } | undefined;

    public constructor(private readonly options: RepoKeysOptions) {}

    /** The account's key, asked for once per pairing. `undefined` while there is no pairing or the backend does not answer; the next call asks again. */
    public async key(): Promise<string | undefined> {
        const deviceId = this.options.deviceId();

        if (deviceId === undefined) {
            this.held = undefined;

            return undefined;
        }

        if (this.held?.deviceId !== deviceId) {
            await this.ask(deviceId);
        }

        return this.held?.deviceId === deviceId ? this.held.key : undefined;
    }

    /**
     * The hash of each folder's `origin`, by folder id, for an account the backend wants them of; none for any other. A folder that is not the top of a
     * repository, or has no such remote, is left out. `undefined` when the backend did not say: what was named before stands.
     */
    public async ofFolders(folders: ReadonlyArray<{ folderId: string; folderPath: string }>): Promise<Record<string, string> | undefined> {
        const found: Record<string, string> = {};
        const deviceId = this.options.deviceId();

        if (deviceId === undefined || folders.length === 0) {
            return found;
        }

        // The answer about the account is asked for again now and then; the key it comes with is always the same one.
        const isRecent = this.now() < (this.offers?.at ?? -Infinity) + OFFERS_KEEP_MS;
        const isAnswered = (isRecent && this.held?.deviceId === deviceId) || (await this.ask(deviceId));
        const key = this.held?.key;

        if (!isAnswered || key === undefined || this.offers === undefined) {
            return undefined;
        }

        if (!this.offers.wanted) {
            return found;
        }

        const signal = AbortSignal.timeout(FOLDERS_TIMEOUT_MS);

        for (const { folderId, folderPath } of folders) {
            if (Object.hasOwn(found, folderId)) {
                continue;
            }

            try {
                // eslint-disable-next-line no-await-in-loop -- one folder at a time
                const hash = await hashOf(gitIn(folderPath, this.options.git ?? runGitCommand, signal), folderPath, key);

                if (hash !== undefined) {
                    found[folderId] = hash;
                }
            } catch {
                // Not read in time: the folder is named as it was.
                const before = this.named[folderId];

                if (before !== undefined) {
                    found[folderId] = before;
                }
            }
        }

        this.named = found;

        return found;
    }

    /** Asks for the key and for whether the folders are to be named. `true` when the backend answered both: it may not know the second for a moment. */
    private async ask(deviceId: string): Promise<boolean> {
        try {
            const payload = JSON.stringify({ check: "repo_key", deviceId, issuedAt: this.now(), kind: "turn", v: 1 });
            const response = await postSigned(this.options, this.options.endpoint, payload, KEY_TIMEOUT_MS);

            if (response.status !== 200) {
                await response.body?.cancel();

                return false;
            }

            const body: unknown = await response.json();

            if (isRecord(body) && typeof body.key === "string" && KEY_SHAPE.test(body.key) && this.options.deviceId() === deviceId) {
                if (this.held?.deviceId !== deviceId) {
                    this.offers = undefined;
                    this.named = {};
                }

                this.held = { deviceId, key: body.key };

                if (typeof body.offers !== "boolean") {
                    return false;
                }

                this.offers = { at: this.now(), wanted: body.offers };

                return true;
            }
        } catch {
            // Not reachable, not signed, not JSON: no answer.
        }

        return false;
    }

    private now(): number {
        return (this.options.now ?? Date.now)();
    }
}
