// Fetches the polyglot coding-exercise dataset into a folder, at ONE pinned commit, and checks a content hash before anything is written.
//
//   node evals/coding/polyglot/fetch.mjs --out <new or empty folder>
//   node evals/coding/polyglot/fetch.mjs --out <folder> --archive <file.tar.gz> --expect-hash <sha256> [--sha <commit>]   (a local archive, no download: tests and offline use)
//   node evals/coding/polyglot/fetch.mjs --print-pin                                                                     (the pinned values, as JSON)
//
// Never runs at install time: only when a person runs it. The archive is untrusted data: it is unpacked by the reader below (regular files and folders
// only, no link, no `..`, no absolute or odd path, bounded sizes), hashed in memory, and written only when the hash is the pinned one.
//
// Source: Aider-AI/polyglot-benchmark, exercises copyright Exercism under MIT upstream (the repository states no licence of its own): see README.md.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const REPOSITORY = "Aider-AI/polyglot-benchmark";
export const PINNED_SHA = "7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f";
/** sha256 over the sorted `path NUL sha256(content) LF` lines of every file in the archive (see `treeHash`), not over the archive's bytes: GitHub's gzip output is not promised stable. */
export const PINNED_TREE_SHA256 = "fab773a91b3e9d136b075af591ce27b7f2438bea9e694fed57a72318afd74bc8";
export const LICENCE_LINE = "The exercises are copyright Exercism, MIT licence upstream; the dataset repository itself states no licence.";
/** The file the fetch leaves beside the exercises: what was fetched and under which pin. The loader reads it and refuses a folder that does not match. */
export const MARKER = ".polyglot-fetch.json";

export const LIMITS = { archiveBytes: 64 * 1024 * 1024, files: 20_000, pathBytes: 512, totalBytes: 256 * 1024 * 1024 };

const SHA_FORM = /^[0-9a-f]{40}$/u;
const HASH_FORM = /^[0-9a-f]{64}$/u;
const BLOCK = 512;

const fail = (message) => {
    throw new Error(`polyglot fetch: ${message}`);
};

const field = (block, from, length) => {
    const raw = block.subarray(from, from + length);
    const end = raw.indexOf(0);

    return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
};

const octal = (block, from, length) => {
    const text = field(block, from, length).trim();

    if (text === "") {
        return 0;
    }

    if (!/^[0-7]+$/u.test(text)) {
        fail("a tar header holds a number that is not octal");
    }

    return Number.parseInt(text, 8);
};

/** `key=value` records of a pax extended header (`<length> key=value\n`). */
const paxRecords = (data) => {
    const records = {};
    let offset = 0;

    while (offset < data.length) {
        const space = data.indexOf(0x20, offset);
        const length = Number.parseInt(data.subarray(offset, space).toString("utf8"), 10);

        if (space === -1 || !Number.isInteger(length) || length <= 0 || offset + length > data.length) {
            fail("a pax header is malformed");
        }

        const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
        const equals = record.indexOf("=");

        if (equals > 0) {
            records[record.slice(0, equals)] = record.slice(equals + 1);
        }

        offset += length;
    }

    return records;
};

/**
 * What a path inside the archive may be, once its first component (the `<repository>-<sha>` folder GitHub adds) is removed: relative, `/`-separated, no empty,
 * `.` or `..` segment, no backslash, colon or control character, bounded. Returns the cleaned path, or fails.
 */
export const safeRelative = (name) => {
    if (typeof name !== "string" || name === "" || Buffer.byteLength(name) > LIMITS.pathBytes) {
        fail("an entry has an empty or too long name");
    }

    if (name.startsWith("/") || /[\\:\u0000-\u001F\u007F]/u.test(name)) {
        fail(`an entry has a name that is not a plain relative path: ${JSON.stringify(name)}`);
    }

    const segments = name.replace(/\/$/u, "").split("/");

    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
        fail(`an entry has a name with an empty, "." or ".." part: ${JSON.stringify(name)}`);
    }

    return segments.join("/");
};

/**
 * Reads a tar (as bytes, already un-gzipped) into `{ path, data }` files and a list of folders. Only regular files and folders are accepted: a link, a device, a
 * FIFO, or a name that is not a plain relative path stops the whole read (a link too, unless `skipLinks` leaves links out). The single top folder GitHub adds is removed (and must be the same for every entry).
 */
export const readTar = (bytes, expectedTop, { skipLinks = false } = {}) => {
    const files = new Map();
    const folders = new Set();
    let top;
    let offset = 0;
    let nextName;
    let total = 0;

    while (offset + BLOCK <= bytes.length) {
        const header = bytes.subarray(offset, offset + BLOCK);

        if (header.every((byte) => byte === 0)) {
            break;
        }

        const type = String.fromCodePoint(header[156] === 0 ? 0x30 : header[156]);
        const size = octal(header, 124, 12);
        const dataStart = offset + BLOCK;
        const data = bytes.subarray(dataStart, dataStart + size);

        if (data.length !== size) {
            fail("the archive ends inside an entry");
        }

        offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

        if (type === "g") {
            continue;
        }

        if (type === "x") {
            const records = paxRecords(data);

            if (records.path !== undefined) {
                nextName = records.path;
            }

            continue;
        }

        if (type === "L") {
            nextName = field(data, 0, data.length);

            continue;
        }

        const prefix = field(header, 345, 155);
        const own = field(header, 0, 100);
        const name = nextName ?? (prefix === "" ? own : `${prefix}/${own}`);

        nextName = undefined;

        // A link is never written. The polyglot dataset has none, so it stops the read; a repository of the harder tracks may have some, and with `skipLinks` they are left out
        // (and so out of its hash), never followed.
        if (skipLinks && (type === "1" || type === "2")) {
            continue;
        }

        if (type !== "0" && type !== "5") {
            fail(`an entry is neither a file nor a folder (type ${JSON.stringify(type)}): ${JSON.stringify(name)}`);
        }

        const slash = name.indexOf("/");
        const first = slash === -1 ? name : name.slice(0, slash);

        top ??= first;

        if (first !== top || (expectedTop !== undefined && first !== expectedTop)) {
            fail(`an entry is outside the archive's one top folder: ${JSON.stringify(name)}`);
        }

        if (slash === -1 || slash === name.length - 1) {
            if (type !== "5") {
                fail(`a file sits beside the top folder: ${JSON.stringify(name)}`);
            }

            continue;
        }

        const relative = safeRelative(name.slice(slash + 1));

        if (type === "5") {
            folders.add(relative);

            continue;
        }

        total += size;

        if (files.has(relative) || files.size >= LIMITS.files || total > LIMITS.totalBytes) {
            fail("the archive repeats a name or is larger than the limits");
        }

        files.set(relative, Buffer.from(data));
    }

    return { files, folders, top };
};

/** The content hash: sha256 over the sorted lines `path NUL sha256(content) LF`. Folders and file modes are not part of it. */
export const treeHash = (files) => {
    const hash = createHash("sha256");

    for (const name of [...files.keys()].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        hash.update(`${name}\0${createHash("sha256").update(files.get(name)).digest("hex")}\n`);
    }

    return hash.digest("hex");
};

const requireEmptyTarget = (out) => {
    if (existsSync(out)) {
        if (!statSync(out).isDirectory() || readdirSync(out).length > 0) {
            fail(`${out} exists and is not an empty folder: fetch into a new, empty one`);
        }
    }
};

/** Writes the checked files below `out` (made new; never over a file), then the marker. */
const writeAll = (out, parsed, pin) => {
    mkdirSync(out, { recursive: true });

    const root = path.resolve(out);

    for (const folder of [...parsed.folders].toSorted()) {
        mkdirSync(path.join(root, ...folder.split("/")), { recursive: true });
    }

    for (const [name, data] of parsed.files) {
        const target = path.join(root, ...name.split("/"));

        if (path.relative(root, target).startsWith("..") || path.isAbsolute(path.relative(root, target))) {
            fail(`${name} would land outside the target folder`);
        }

        mkdirSync(path.dirname(target), { recursive: true });
        // `wx`: a name is made once; mode 0644, so nothing in the dataset is ever executable.
        writeFileSync(target, data, { flag: "wx", mode: 0o644 });
    }

    writeFileSync(
        path.join(root, MARKER),
        `${JSON.stringify({ files: parsed.files.size, licence: LICENCE_LINE, repository: REPOSITORY, sha: pin.sha, treeSha256: pin.treeSha256 }, null, 2)}\n`,
        { flag: "wx" },
    );
};

const download = async (sha) => {
    // The address is built from a checked 40-hex string alone: nothing else of the caller's reaches it.
    const response = await fetch(`https://codeload.github.com/${REPOSITORY}/tar.gz/${sha}`, {
        redirect: "follow",
        // Covers the body too: the archive is capped at 64 MB, so two minutes is generous and a stalled download fails instead of hanging the run.
        signal: AbortSignal.timeout(120_000),
    });

    if (!response.ok) {
        fail(`the download answered ${String(response.status)}`);
    }

    const bytes = Buffer.from(await response.arrayBuffer());

    if (bytes.length > LIMITS.archiveBytes) {
        fail("the archive is larger than the limit");
    }

    return bytes;
};

/**
 * Fetches (or reads `archive`) and checks the dataset, then writes it into `out`. `sha` and `expectHash` default to the pinned values; passing others
 * is for a test archive and says so in the marker. Returns what was written.
 */
export const fetchPolyglot = async ({ archive, expectHash = PINNED_TREE_SHA256, out, sha = PINNED_SHA }) => {
    if (!SHA_FORM.test(sha) || !HASH_FORM.test(expectHash)) {
        fail("the commit must be 40 hex digits and the hash 64");
    }

    requireEmptyTarget(out);

    const compressed = archive === undefined ? await download(sha) : readFileSync(archive);

    if (compressed.length > LIMITS.archiveBytes) {
        fail("the archive is larger than the limit");
    }

    const parsed = readTar(
        gunzipSync(compressed, { maxOutputLength: LIMITS.totalBytes + 64 * 1024 * 1024 }),
        archive === undefined ? `polyglot-benchmark-${sha}` : undefined,
    );
    const actual = treeHash(parsed.files);

    if (actual !== expectHash) {
        fail(`the content hash is ${actual}, not the pinned ${expectHash}: nothing was written`);
    }

    writeAll(out, parsed, { sha, treeSha256: actual });

    return { files: parsed.files.size, sha, treeSha256: actual };
};

const argumentsOf = (list) => {
    const named = {};

    for (let index = 0; index < list.length; index += 1) {
        const key = list[index];

        if (!key.startsWith("--")) {
            fail(`unexpected argument ${JSON.stringify(key)}`);
        }

        if (key === "--print-pin") {
            named.printPin = true;
        } else {
            const value = list[index + 1];

            if (value === undefined || value.startsWith("--")) {
                fail(`${key} needs a value`);
            }

            named[key.slice(2)] = value;
            index += 1;
        }
    }

    return named;
};

const main = async () => {
    const named = argumentsOf(process.argv.slice(2));

    if (named.printPin === true) {
        process.stdout.write(`${JSON.stringify({ licence: LICENCE_LINE, repository: REPOSITORY, sha: PINNED_SHA, treeSha256: PINNED_TREE_SHA256 })}\n`);

        return;
    }

    // Reads an archive and prints its content hash, writing nothing: how a new pin is made (and then checked by a person against the source).
    if (named["hash-of"] !== undefined) {
        const parsed = readTar(gunzipSync(readFileSync(named["hash-of"]), { maxOutputLength: LIMITS.totalBytes + 64 * 1024 * 1024 }));

        process.stdout.write(`${treeHash(parsed.files)}  ${String(parsed.files.size)} files\n`);

        return;
    }

    if (named.out === undefined) {
        fail("usage: fetch.mjs --out <new or empty folder> [--archive <file> --expect-hash <sha256> [--sha <commit>]]");
    }

    if (named.archive !== undefined && named["expect-hash"] === undefined) {
        fail("a local --archive needs its own --expect-hash: the pinned hash is for the pinned download");
    }

    const done = await fetchPolyglot({
        ...(named.archive !== undefined && { archive: named.archive }),
        ...(named["expect-hash"] !== undefined && { expectHash: named["expect-hash"] }),
        out: named.out,
        ...(named.sha !== undefined && { sha: named.sha }),
    });

    process.stdout.write(`fetched ${String(done.files)} files at ${done.sha} into ${named.out}\ncontent hash ${done.treeSha256}\n${LICENCE_LINE}\n`);
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    });
}
