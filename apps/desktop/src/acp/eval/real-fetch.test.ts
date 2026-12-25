/**
 * `evals/coding/real/fetch.mjs`: the sources of a pinned pull request, from local archives (no download), checked by hash before anything is written. The archives are built here in the
 * tar format GitHub serves, so the reader that reads untrusted archives is the real one.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { EVALS_ROOT } from "./tasks";
import { scratchFolders } from "./test-support";

const FETCH = path.join(EVALS_ROOT, "real", "fetch.mjs");
const PARENT = "a".repeat(40);
const NOT_PLAIN = /not a plain relative path|".." part/u;
const MERGE = "b".repeat(40);
const make = scratchFolders();

interface Entry {
    content?: string;
    name: string;
    type?: string;
}

const octal = (value: number, width: number): string => `${value.toString(8).padStart(width - 1, "0")}\0`;

const block = ({ content = "", name, type = "0" }: Entry): Buffer => {
    const header = Buffer.alloc(512);
    const body = Buffer.from(content);

    header.write(name, 0, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(octal(type === "0" ? body.length : 0, 12), 124);
    header.write("00000000000\0", 136);
    header.write(" ".repeat(8), 148);
    header.write(type, 156);
    header.write("ustar\0", 257);
    header.write("00", 263);

    const sum = [...header].reduce((total, byte) => total + byte, 0);

    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);

    return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
};

const archive = (top: string, files: Record<string, string>, extra: Entry[] = []): Buffer =>
    gzipSync(Buffer.concat([block({ name: `${top}/`, type: "5" }), ...Object.entries(files).map(([name, content]) => block({ content, name: `${top}/${name}` })), ...extra.map((entry) => block({ ...entry, name: `${top}/${entry.name}` })), Buffer.alloc(1024)]));

/** The content hash the script means: sha256 over the sorted `path NUL sha256(content) LF` lines. */
const hashOf = (files: Record<string, string>): string => {
    const hash = createHash("sha256");

    const names = Object.keys(files).toSorted((a, b) => a.localeCompare(b));

    for (const name of names) {
        hash.update(`${name}\0${createHash("sha256").update(files[name] as string).digest("hex")}\n`);
    }

    return hash.digest("hex");
};

const PARENT_FILES = { LICENSE: "BSD\n", "pkg/code.py": "old\n", "tests/test_a.py": "old test\n" };
const MERGE_FILES = { LICENSE: "BSD\n", "pkg/code.py": "new\n", "pkg/other.py": "other\n", "tests/test_a.py": "new test\n", "tests/test_b.py": "added test\n" };

const manifest = (changes: Record<string, unknown> = {}) => {
 return {
    contentHash: hashOf(PARENT_FILES),
    files: { source: ["pkg/code.py", "pkg/other.py"] },
    hidden: ["tests/test_a.py", "tests/test_b.py"],
    id: "a-py-example-fix",
    licence: { copyright: "Copyright 2026 Someone", file: "LICENSE", spdx: "BSD-3-Clause" },
    mergeCommit: MERGE,
    mergeFilesSha256: hashOf({ "pkg/code.py": "new\n", "pkg/other.py": "other\n", "tests/test_a.py": "new test\n", "tests/test_b.py": "added test\n" }),
    parent: PARENT,
    repository: "someone/example",
    track: "a",
    ...changes,
};
};

const run = (folder: string, manifestFile: object, parent: Buffer, merge: Buffer, extra: string[] = []) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifestFile));
    writeFileSync(path.join(folder, "parent.tar.gz"), parent);
    writeFileSync(path.join(folder, "merge.tar.gz"), merge);

    return spawnSync(process.execPath, [FETCH, "--manifest", path.join(folder, "manifest.json"), "--parent-archive", path.join(folder, "parent.tar.gz"), "--merge-archive", path.join(folder, "merge.tar.gz"), ...extra], { encoding: "utf8" });
};

const parentArchive = (extra: Entry[] = []) => archive(`example-${PARENT}`, PARENT_FILES, extra);
const mergeArchive = () => archive(`example-${MERGE}`, MERGE_FILES);

describe("the fetch of a real task", () => {
    it("writes the parent's tree, the merge's test and source files, and a marker, after both hashes agree", () => {
        const folder = make("neore-real-fetch-");
        const out = path.join(folder, "out");
        const result = run(folder, manifest(), parentArchive(), mergeArchive(), ["--out", out]);

        expect(result.status, result.stderr).toBe(0);
        expect(readFileSync(path.join(out, "tree", "pkg", "code.py"), "utf8")).toBe("old\n");
        expect(readFileSync(path.join(out, "merge", "tests", "test_b.py"), "utf8")).toBe("added test\n");
        expect(readFileSync(path.join(out, "merge", "pkg", "code.py"), "utf8")).toBe("new\n");
        expect(existsSync(path.join(out, "merge", "LICENSE"))).toBe(false);
        const record = JSON.parse(readFileSync(path.join(out, ".real-fetch.json"), "utf8"));

        expect(record).toMatchObject({ id: "a-py-example-fix", parent: PARENT, schema: 1 });
    });

    it("writes nothing when the parent's content hash is not the manifest's", () => {
        const folder = make("neore-real-fetch-");
        const out = path.join(folder, "out");
        const result = run(folder, manifest({ contentHash: "0".repeat(64) }), parentArchive(), mergeArchive(), ["--out", out]);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("nothing was written");
        expect(existsSync(out)).toBe(false);
    });

    it("writes nothing when the files taken from the merge are not the ones the manifest pinned", () => {
        const folder = make("neore-real-fetch-");
        const out = path.join(folder, "out");
        const result = run(folder, manifest({ mergeFilesSha256: "0".repeat(64) }), parentArchive(), mergeArchive(), ["--out", out]);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("taken from the merge");
        expect(existsSync(out)).toBe(false);
    });

    it("leaves a link out of the tree and of its hash, never following it", () => {
        const folder = make("neore-real-fetch-");
        const out = path.join(folder, "out");
        const result = run(folder, manifest(), parentArchive([{ content: "", name: ".claude/skills", type: "2" }]), mergeArchive(), ["--out", out]);

        expect(result.status, result.stderr).toBe(0);
        expect(readdirSync(path.join(out, "tree"))).not.toContain(".claude");
    });

    it("refuses an archive with a path that climbs out, and a folder that is not empty", () => {
        const folder = make("neore-real-fetch-");
        const escaping = archive(`example-${PARENT}`, { "../escape.txt": "x" });
        const climbing = run(folder, manifest(), escaping, mergeArchive(), ["--out", path.join(folder, "out")]);

        expect(climbing.status).toBe(1);
        expect(climbing.stderr).toMatch(NOT_PLAIN);
        expect(existsSync(path.join(folder, "escape.txt"))).toBe(false);

        const busy = make("neore-real-fetch-");

        writeFileSync(path.join(busy, "existing.txt"), "x");

        const refused = run(busy, manifest(), parentArchive(), mergeArchive(), ["--out", busy]);

        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain("is not an empty folder");
    });

    it("prints the two hashes a manifest must carry, writing nothing", () => {
        const folder = make("neore-real-fetch-");
        const result = run(folder, manifest({ contentHash: "0".repeat(64), mergeFilesSha256: "0".repeat(64) }), parentArchive(), mergeArchive(), ["--print-hashes"]);

        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ contentHash: hashOf(PARENT_FILES), mergeFilesSha256: manifest().mergeFilesSha256 });
    });
});
