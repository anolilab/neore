// Fetches the sources of one real task (Track A) into a new, empty folder, from a manifest: the repository's tree at the pinned PARENT commit (checked against the manifest's
// content hash), and, from the merge commit, only the files the task needs: the pull request's test files (they become the hidden tests) and the source files it changed
// (they become the reference answer). Nothing upstream is ever committed here; this script runs when a person runs it.
//
//   node evals/coding/real/fetch.mjs --manifest <file> --out <new or empty folder>
//   node evals/coding/real/fetch.mjs --manifest <file> --out <folder> --parent-archive <file.tar.gz> --merge-archive <file.tar.gz>   (local archives, no download: tests and offline use)
//   node evals/coding/real/fetch.mjs --manifest <file> --print-hashes                                                                (what the manifest's two hashes must say)
//
// The archives are untrusted data: they are unpacked by the reader of `polyglot/fetch.mjs` (regular files and folders only, no link, no `..`, no absolute or odd path, bounded
// sizes), hashed in memory, and written only when the hash is the manifest's. The address is built from a checked repository name and a checked 40-digit commit alone.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { LIMITS, readTar, treeHash } from "../polyglot/fetch.mjs";
import { plainRelative } from "./check-lib.mjs";

/** The file the fetch leaves beside the sources: what was fetched under which pin. */
export const MARKER = ".real-fetch.json";

const SHA = /^[0-9a-f]{40}$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
/** The longest one archive may take to arrive. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

const fail = (message) => {
    throw new Error(`real fetch: ${message}`);
};

const download = async (repository, sha) => {
    if (!REPOSITORY.test(repository) || !SHA.test(sha)) {
        fail("the repository must be owner/name and the commit 40 hex digits");
    }

    // `connection: close`: a task built after minutes of checks (`build.mjs --verify`) would otherwise reuse a pooled connection the server has closed and fail with EPIPE.
    const response = await fetch(`https://codeload.github.com/${repository}/tar.gz/${sha}`, {
        headers: { connection: "close" },
        redirect: "follow",
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });

    if (!response.ok) {
        fail(`the download of ${repository} at ${sha} answered ${String(response.status)}`);
    }

    const bytes = Buffer.from(await response.arrayBuffer());

    if (bytes.length > LIMITS.archiveBytes) {
        fail("the archive is larger than the limit");
    }

    return bytes;
};

// A repository may hold links (an assistant's skills folder, a docs shortcut): they are left out, never followed, and not part of the hash.
const treeOf = (compressed) => readTar(gunzipSync(compressed, { maxOutputLength: LIMITS.totalBytes + 64 * 1024 * 1024 }), undefined, { skipLinks: true }).files;

/** The files of the merge commit a task takes: its hidden test files and its source files (those that exist there), keyed by path. */
export const mergeFilesOf = (manifest, mergeTree) => {
    const wanted = new Set((manifest.track === "a" ? [...manifest.hidden, ...manifest.files.source] : []).map((name) => plainRelative(name)));
    const taken = new Map();

    for (const name of wanted) {
        const data = mergeTree.get(name);

        if (data !== undefined) {
            taken.set(name, data);
        }
    }

    return taken;
};

const requireEmpty = (out) => {
    if (existsSync(out) && (!statSync(out).isDirectory() || readdirSync(out).length > 0)) {
        fail(`${out} exists and is not an empty folder: fetch into a new, empty one`);
    }
};

const writeTree = (root, files) => {
    for (const [name, data] of files) {
        const target = path.join(root, ...plainRelative(name).split("/"));

        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, data, { flag: "wx", mode: 0o644 });
    }
};

/** What a manifest's two hashes must say, read from the archives (not written anywhere). */
export const hashesOf = async (manifest, { mergeArchive, parentArchive } = {}) => {
    const parent = treeOf(parentArchive === undefined ? await download(manifest.repository, manifest.parent) : readFileSync(parentArchive));
    const merge = treeOf(mergeArchive === undefined ? await download(manifest.repository, manifest.mergeCommit) : readFileSync(mergeArchive));

    return { contentHash: treeHash(parent), mergeFilesSha256: treeHash(mergeFilesOf(manifest, merge)) };
};

/** Fetches, checks both hashes, and writes `tree/` (the parent), `merge/` (the files taken from the merge) and the marker. */
export const fetchReal = async (manifest, out, { mergeArchive, parentArchive } = {}) => {
    requireEmpty(out);

    const parent = treeOf(parentArchive === undefined ? await download(manifest.repository, manifest.parent) : readFileSync(parentArchive));
    const merge = treeOf(mergeArchive === undefined ? await download(manifest.repository, manifest.mergeCommit) : readFileSync(mergeArchive));
    const contentHash = treeHash(parent);
    const taken = mergeFilesOf(manifest, merge);
    const mergeFilesSha256 = treeHash(taken);

    if (contentHash !== manifest.contentHash) {
        fail(`${manifest.id}: the parent's content hash is ${contentHash}, not the manifest's ${manifest.contentHash}: nothing was written`);
    }

    if (mergeFilesSha256 !== manifest.mergeFilesSha256) {
        fail(
            `${manifest.id}: the files taken from the merge hash to ${mergeFilesSha256}, not the manifest's ${manifest.mergeFilesSha256}: nothing was written`,
        );
    }

    const licence = parent.get(manifest.licence.file);

    if (licence === undefined) {
        fail(`${manifest.id}: the licence file ${manifest.licence.file} is not in the parent's tree`);
    }

    mkdirSync(out, { recursive: true });
    writeTree(path.join(out, "tree"), parent);
    writeTree(path.join(out, "merge"), taken);
    writeFileSync(
        path.join(out, MARKER),
        `${JSON.stringify({ contentHash, id: manifest.id, mergeFilesSha256, parent: manifest.parent, repository: manifest.repository, schema: 1 }, null, 2)}\n`,
        { flag: "wx" },
    );

    return { contentHash, files: parent.size, mergeFiles: taken.size, mergeFilesSha256 };
};

const main = async () => {
    const named = {};
    const list = process.argv.slice(2);

    for (let index = 0; index < list.length; index += 1) {
        if (list[index] === "--print-hashes") {
            named.printHashes = true;
        } else if (list[index]?.startsWith("--") && list[index + 1] !== undefined) {
            named[list[index].slice(2)] = list[index + 1];
            index += 1;
        } else {
            fail(`unexpected argument ${String(list[index])}`);
        }
    }

    if (named.manifest === undefined) {
        fail("usage: fetch.mjs --manifest <file> --out <new or empty folder> | --print-hashes");
    }

    const manifest = JSON.parse(readFileSync(named.manifest, "utf8"));
    const archives = {
        ...(named["merge-archive"] !== undefined && { mergeArchive: named["merge-archive"] }),
        ...(named["parent-archive"] !== undefined && { parentArchive: named["parent-archive"] }),
    };

    if (named.printHashes === true) {
        const hashes = await hashesOf(manifest, archives);

        process.stdout.write(`${JSON.stringify(hashes)}\n`);

        return;
    }

    if (named.out === undefined) {
        fail("--out names a new, empty folder");
    }

    const done = await fetchReal(manifest, named.out, archives);

    process.stdout.write(
        `fetched ${String(done.files)} files of ${manifest.repository} at ${manifest.parent} and ${String(done.mergeFiles)} of the merge into ${named.out}\ncontent hash ${done.contentHash}\n`,
    );
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    });
}
