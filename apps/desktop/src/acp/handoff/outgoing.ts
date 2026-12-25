import { containsKnownSecret } from "@neore/ai/utils/secret-redaction";

import type { MoveGit } from "../move/enumerate";
import { need, recordsOf } from "../move/enumerate";
import type { PrivateGit } from "./private-git";
import type { GitAddress } from "./remote";
import { looksSecret } from "./scan";
import { withoutSignatures } from "./signature";
import { HANDOFF_LIMITS, HandoffRefused } from "./types";

/** The most content of one step's answer that is held at once. */
const BATCH_BYTES = 32 * 1024 * 1024;
const LARGE_FILE_POINTER = "version https://git-lfs.github.com/spec/";
const OBJECT_LINE = /^(?<oid>[0-9a-f]+) (?<kind>blob|commit) (?<size>\d+)$/u;

const REMOTE_REF = /^(?<oid>[0-9a-f]+)\t(?<name>refs\/.+)$/u;
/** How long the remote is given to say which commits its branches hold. */
const HISTORY_TIMEOUT_MS = 60_000;
/** The room that fetch wants for each byte it may write: a pack, and what git makes of it. */
const HISTORY_SPACE_MULTIPLE = 2;

interface JudgedObject {
    kind: "blob" | "commit";
    oid: string;
    size: number;
}

const kindsOf = async (run: MoveGit, oids: ReadonlyArray<string>): Promise<string[]> => {
    const listing = oids.length === 0 ? "" : await need(run, ["cat-file", "--batch-check"], { bytes: true, input: `${oids.join("\n")}\n` });
    const lines = listing.split("\n").filter((line) => line !== "");

    if (lines.length !== oids.length) {
        throw new HandoffRefused("git_failed");
    }

    return lines;
};

/** The files and commits among these objects, each once, with its size. */
export const contentsOf = async (run: MoveGit, oids: Iterable<string>): Promise<JudgedObject[]> => {
    const lines = await kindsOf(run, [...new Set(oids)]);

    if (lines.some((line) => line.endsWith(" missing"))) {
        throw new HandoffRefused("git_failed");
    }

    return lines.flatMap((line) => {
        const { kind, oid, size } = OBJECT_LINE.exec(line)?.groups ?? {};

        return oid === undefined ? [] : [{ kind: kind as JudgedObject["kind"], oid, size: Number(size) }];
    });
};

/** Hands the content of each to `visit`, a bounded amount of it in memory at a time. */
export const readContents = async (
    run: MoveGit,
    objects: ReadonlyArray<JudgedObject>,
    visit: (object: JudgedObject, content: Buffer) => Promise<void>,
): Promise<void> => {
    let batch: JudgedObject[] = [];
    let bytes = 0;

    const flush = async (): Promise<void> => {
        const output =
            batch.length === 0 ? "" : await need(run, ["cat-file", "--batch"], { bytes: true, input: `${batch.map(({ oid }) => oid).join("\n")}\n` });
        let at = 0;

        for (const object of batch) {
            const { kind, oid, size } = object;
            const header = `${oid} ${kind} ${String(size)}\n`;

            if (!output.startsWith(header, at)) {
                throw new HandoffRefused("git_failed");
            }

            at += header.length;
            // eslint-disable-next-line no-await-in-loop -- one at a time
            await visit(object, Buffer.from(output.slice(at, at + size), "latin1"));
            at += size + 1;
        }

        batch = [];
        bytes = 0;
    };

    for (const object of objects) {
        if (bytes + object.size > BATCH_BYTES) {
            // eslint-disable-next-line no-await-in-loop -- the batch before must be done with
            await flush();
        }

        batch.push(object);
        bytes += object.size;
    }

    await flush();
};

/** What a push of a commit takes along: the commits the remote does not have, and the ones it has that they stand on. */
export interface Outgoing {
    boundary: string[];
    commits: string[];
}

const commitsBeyond = async (run: MoveGit, head: string, theirs: ReadonlyArray<string>): Promise<Outgoing> => {
    const listed = await need(run, ["rev-list", "--boundary", "--stdin"], { input: `${[head, ...theirs.map((oid) => `^${oid}`)].join("\n")}\n` });
    const lines = listed.split("\n").filter((line) => line !== "");

    return { boundary: lines.filter((line) => line.startsWith("-")).map((line) => line.slice(1)), commits: lines.filter((line) => !line.startsWith("-")) };
};

/**
 * What a push of the private directory's `head` takes along, by the remote's own branches and tags at this moment. What this repository believes of its
 * remote is not asked: a tracking ref can be old, or written by anyone.
 *
 * A tip this repository does not have (somebody pushed since the last fetch) says nothing by itself, so the commits behind such tips are fetched, without
 * their files, into a directory that is thrown away. Asking the server which commits it knows would be cheaper and is wrong: it also knows the ones of a branch
 * that was deleted, or of a fork. When that fetch fails, or brings
 * more than commits can weigh, the answer is `remote_moved`, for the person to fetch: never a longer list, and never a guess.
 */
export const outgoingOf = async (git: PrivateGit, address: GitAddress, { check, freeBytes }: { check: () => void; freeBytes: () => Promise<number> }): Promise<Outgoing> => {
    const run = git.remote(address);
    const answer = await run(["ls-remote", "--heads", "--tags", "--refs", "--", address.url]);

    if (answer.code !== 0) {
        throw new HandoffRefused("remote_unreachable");
    }

    // One name for each commit is enough.
    const named = new Map(
        answer.stdout.split("\n").flatMap((line): [string, string][] => {
            const { name, oid } = REMOTE_REF.exec(line)?.groups ?? {};

            return name === undefined || oid === undefined ? [] : [[oid, name]];
        }),
    );
    const tips = Array.from(named, ([oid]) => oid);
    const kinds = await kindsOf(run, tips);
    const isMissing = (index: number): boolean => kinds[index]?.endsWith(" missing") === true;
    const known = tips.filter((_tip, index) => !isMissing(index));
    const unknown = tips.filter((_tip, index) => isMissing(index));
    const nearest = await commitsBeyond(run, git.head, known);

    if (nearest.commits.length === 0 || unknown.length === 0) {
        return nearest;
    }

    if ((await freeBytes()) < HANDOFF_LIMITS.historyBytes * HISTORY_SPACE_MULTIPLE) {
        throw new HandoffRefused("no_room");
    }

    try {
        const history = await git.history(
            address,
            HANDOFF_LIMITS.historyBytes,
            [
                "-c",
                "fetch.negotiationAlgorithm=consecutive",
                "fetch",
                "--quiet",
                "--filter=tree:0",
                "--no-tags",
                "--no-recurse-submodules",
                "--no-write-fetch-head",
                `--negotiation-tip=${git.head}`,
                "--stdin",
                "--",
                address.url,
            ],
            { input: `${unknown.map((oid) => named.get(oid) as string).join("\n")}\n`, timeoutMs: HISTORY_TIMEOUT_MS },
        );

        if (history !== undefined) {
            return await commitsBeyond(history, git.head, tips);
        }
    } catch {
        // The call's own end is told as that; anything else is a remote that could not be compared with.
        check();
    }

    throw new HandoffRefused("remote_moved");
};

/**
 * Judges all that is in these commits: every file, and each commit's own message and names. Nothing in them can be left out, so a file with a credential's
 * name, or anything the detector flags, refuses the handoff, and so does a file too large to be judged or kept in large file storage (a push without hooks
 * sends its pointer and not its content).
 */
export const requireSafeCommits = async (run: MoveGit, head: string, { boundary, commits }: Outgoing, isSecret: (relativePath: string) => boolean, check: () => void): Promise<void> => {
    if (commits.length === 0) {
        return;
    }

    // Each commit's own files, a merge's only where it differs from all of its parents; not what a commit deletes. From plumbing, which prints no more than
    // it is asked for whatever the person's config says.
    const names = await need(run, ["diff-tree", "--stdin", "--root", "-r", "--cc", "--name-only", "--no-commit-id", "--diff-filter=d", "--no-renames", "-z"], {
        bytes: true,
        input: `${commits.join("\n")}\n`,
    });

    if (recordsOf(names).some((raw) => isSecret(Buffer.from(raw, "latin1").toString("utf8")))) {
        throw new HandoffRefused("secret_in_commits");
    }

    const reached = await need(run, ["rev-list", "--objects", "--no-object-names", "--stdin"], {
        input: `${[head, ...boundary.map((oid) => `^${oid}`)].join("\n")}\n`,
    });
    const contents = await contentsOf(
        run,
        reached.split("\n").filter((line) => line !== ""),
    );

    if (contents.some(({ size }) => size > HANDOFF_LIMITS.fileBytes)) {
        throw new HandoffRefused("large_in_commits");
    }

    if (contents.length > HANDOFF_LIMITS.files || contents.reduce((sum, { size }) => sum + size, 0) > HANDOFF_LIMITS.totalBytes) {
        throw new HandoffRefused("too_many_changes");
    }

    await readContents(run, contents, async ({ kind }, content) => {
        check();

        if (content.subarray(0, LARGE_FILE_POINTER.length).toString("latin1") === LARGE_FILE_POINTER) {
            throw new HandoffRefused("large_in_commits");
        }

        const { hidden, text } = kind === "commit" ? withoutSignatures(content) : { hidden: "", text: content };

        if (containsKnownSecret(hidden) || (await looksSecret(text, check))) {
            throw new HandoffRefused("secret_in_commits");
        }
    });
};
