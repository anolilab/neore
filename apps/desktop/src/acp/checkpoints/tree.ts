import { createHash, randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";

import type { RunGit } from "./git";
import type { CheckpointStore } from "./store";
import type { RecordedSides } from "./types";

export type EntryMode = "100644" | "100755" | "120000";

/** What a recorded path is: its mode and the blob that holds its bytes (or, for a link, its target text). */
export interface Entry {
    mode: EntryMode;
    oid: string;
}

/** Text in code-unit order: the same order everywhere a list of paths is made, so a plan's rows and a tree's entries agree. */
export const compareText = (left: string, right: string): number => {
    if (left === right) {
        return 0;
    }

    return left < right ? -1 : 1;
};

/** The id git gives a blob, worked out here so a file is read once and only written when the store lacks it. */
export const blobOid = (content: Uint8Array): string =>
    // eslint-disable-next-line sonarjs/hashing -- git names a blob by the SHA-1 of its content; this is that id, not a security use
    createHash("sha1").update(`blob ${String(content.length)}\0`).update(content).digest("hex");

const isEntryMode = (mode: string): mode is EntryMode => ["100644", "100755", "120000"].includes(mode);

const OID = /^[\da-f]{40}$/u;

export const isOid = (text: string): boolean => OID.test(text);

/** Every path of a tree with its mode and blob. No path is quoted: `-z` and `core.quotepath=off`. */
export const listTree = async (run: RunGit, tree: string, timeoutMs?: number): Promise<Map<string, Entry>> => {
    if (!isOid(tree)) {
        throw new Error("not a tree id");
    }

    const out = await run(["ls-tree", "-r", "-z", "--full-tree", tree], { timeoutMs });
    const entries = new Map<string, Entry>();

    for (const record of out.toString("utf8").split("\0")) {
        if (record === "") {
            continue;
        }

        const tab = record.indexOf("\t");
        const [mode = "", type = "", oid = ""] = record.slice(0, tab).split(" ", 3);

        if (type === "blob" && isEntryMode(mode) && isOid(oid)) {
            entries.set(record.slice(tab + 1), { mode, oid });
        }
    }

    return entries;
};

/** The columns of `ls-tree -l`: the size is padded with spaces. */
const COLUMNS = / +/u;

/** What a tree holds at exactly these paths, with each blob's size. A path it lacks has no entry. Only these paths are looked up. */
export const statPaths = async (run: RunGit, tree: string, files: ReadonlyArray<string>, timeoutMs?: number): Promise<Map<string, { mode: string; oid: string; size: number }>> => {
    if (!isOid(tree)) {
        throw new Error("not a tree id");
    }

    const found = new Map<string, { mode: string; oid: string; size: number }>();

    // With no path after `--`, ls-tree lists the whole tree.
    if (files.length === 0) {
        return found;
    }

    const out = await run(["--literal-pathspecs", "ls-tree", "-l", "-z", "--full-tree", tree, "--", ...files], { timeoutMs });

    for (const record of out.toString("utf8").split("\0")) {
        const tab = record.indexOf("\t");

        if (tab === -1) {
            continue;
        }

        const [mode = "", , oid = "", size = ""] = record.slice(0, tab).split(COLUMNS, 4);

        found.set(record.slice(tab + 1), { mode, oid, size: Number(size) });
    }

    return found;
};

/**
 * The bytes of some blobs, read from the store without checking anything out. A blob the store lacks throws. A `timeoutMs` that is a function
 * is asked before each group, for one deadline over all of them.
 */
export const readBlobs = async (run: RunGit, oids: ReadonlyArray<string>, timeoutMs?: number | (() => number)): Promise<Map<string, Buffer>> => {
    const found = new Map<string, Buffer>();
    const wanted = [...new Set(oids)];

    for (let start = 0; start < wanted.length; start += 16) {
        const group = wanted.slice(start, start + 16);

        if (group.some((oid) => !isOid(oid))) {
            throw new Error("not a blob id");
        }

        // eslint-disable-next-line no-await-in-loop -- sixteen blobs at a time keeps one answer small
        const out = await run(["cat-file", "--batch"], {
            input: `${group.join("\n")}\n`,
            maxBytes: 96 * 1024 * 1024,
            timeoutMs: typeof timeoutMs === "function" ? timeoutMs() : timeoutMs,
        });
        let at = 0;

        for (const oid of group) {
            const end = out.indexOf(0x0a, at);
            const [, type, size] = out.subarray(at, end).toString("utf8").split(" ", 3);

            if (type !== "blob" || size === undefined) {
                throw new Error("a recorded file is missing from the store");
            }

            const length = Number(size);

            found.set(oid, Buffer.from(out.subarray(end + 1, end + 1 + length)));
            at = end + 1 + length + 1;
        }
    }

    return found;
};

/** Whether a mode is a regular file's: a link, a folder and a submodule have no bytes of their own to read. */
export const isRegularMode = (mode: string): boolean => mode === "100644" || mode === "100755";

/** One file of a turn as its two states list it: a side is absent when the state holds no such file. */
export interface StatSides {
    after?: { mode: string; oid: string; size: number };
    before?: { mode: string; oid: string; size: number };
    file: string;
}

/**
 * The files of `paths` whose recorded sides can be read, from the two trees alone: each side is absent or a regular file of at most
 * `maxFileBytes`, and the sides together fit what is left of `maxBytes`, in the order of `paths`. `left` is asked for the time a read may
 * take (it throws when there is none).
 */
export const statSides = async (
    run: RunGit,
    [beforeTree, afterTree]: readonly [string, string],
    paths: ReadonlyArray<string>,
    limits: { maxBytes: number; maxFileBytes: number },
    left: () => number,
): Promise<StatSides[]> => {
    const before = await statPaths(run, beforeTree, paths, left());
    const after = await statPaths(run, afterTree, paths, left());
    const isReadable = (entry: { mode: string; size: number } | undefined): boolean => entry === undefined || (isRegularMode(entry.mode) && entry.size <= limits.maxFileBytes);
    const taken: StatSides[] = [];
    let room = limits.maxBytes;

    for (const file of paths) {
        const sides = [before.get(file), after.get(file)];
        const size = (sides[0]?.size ?? 0) + (sides[1]?.size ?? 0);

        if (sides.every((side) => isReadable(side)) && size <= room) {
            room -= size;
            taken.push({ ...(sides[1] !== undefined && { after: sides[1] }), ...(sides[0] !== undefined && { before: sides[0] }), file });
        }
    }

    return taken;
};

/** The bytes of both sides of these files, read from the store; `null` for a side the state holds no such file on. */
export const readSides = async (run: RunGit, files: ReadonlyArray<StatSides>, left: () => number): Promise<Map<string, RecordedSides>> => {
    const blobs = await readBlobs(
        run,
        files.flatMap(({ after, before }) => [before?.oid, after?.oid].filter((oid) => oid !== undefined)),
        left,
    );
    const bytesOf = (oid: string | undefined): Buffer | null => (oid === undefined ? null : (blobs.get(oid) ?? null));

    return new Map(files.map(({ after, before, file }) => [file, { after: bytesOf(after?.oid), before: bytesOf(before?.oid) }]));
};

/** Which of these blobs the store already holds. */
export const presentBlobs = async (run: RunGit, oids: ReadonlyArray<string>, timeoutMs?: number): Promise<Set<string>> => {
    if (oids.length === 0) {
        return new Set();
    }

    const out = await run(["cat-file", "--batch-check"], { input: `${oids.join("\n")}\n`, timeoutMs });
    const present = new Set<string>();

    for (const line of out.toString("utf8").split("\n")) {
        const [oid, type] = line.split(" ", 2);

        if (oid !== undefined && type === "blob") {
            present.add(oid);
        }
    }

    return present;
};

/** Makes a tree object of these entries through a private index file, which is removed again. */
export const writeTree = async (store: CheckpointStore, entries: ReadonlyMap<string, Entry>, timeoutMs?: number): Promise<string> => {
    const indexFile = path.join(store.directory, `index-${randomBytes(6).toString("hex")}`);
    const run = store.gitFor(store.directory, { indexFile });
    const lines = [...entries]
        .toSorted(([left], [right]) => compareText(left, right))
        .map(([file, entry]) => `${entry.mode} ${entry.oid}\t${file}\0`)
        .join("");

    try {
        if (lines !== "") {
            await run(["update-index", "-z", "--add", "--index-info"], { input: lines, timeoutMs });
        }

        const written = await run(["write-tree"], { timeoutMs });

        return written.toString("utf8").trim();
    } finally {
        await rm(indexFile, { force: true });
    }
};

/**
 * Writes a blob to the store as a loose object, from the bytes in hand: git reads it like any other. Made under a temporary name and renamed,
 * so a reader never sees half an object, and an object that is there already is replaced by the same bytes.
 */
export const writeBlob = async (gitDirectory: string, oid: string, content: Uint8Array): Promise<void> => {
    const folder = path.join(gitDirectory, "objects", oid.slice(0, 2));
    const temporary = path.join(folder, `tmp_obj_${randomBytes(6).toString("hex")}`);
    const framed = Buffer.concat([Buffer.from(`blob ${String(content.length)}\0`), content]);
    const packed = deflateSync(framed);

    await mkdir(folder, { recursive: true });
    await writeFile(temporary, packed, { mode: 0o444 });
    await rename(temporary, path.join(folder, oid.slice(2)));
};
