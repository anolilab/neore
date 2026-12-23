import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { EVALS_ROOT } from "./tasks";
import { scratchFolders } from "./test-support";

const FETCH = path.join(EVALS_ROOT, "polyglot", "fetch.mjs");
const SHA = "a".repeat(40);
const TOP = `polyglot-benchmark-${SHA}`;
const scratch = scratchFolders();

interface Entry {
    content?: string;
    name: string;
    /** The tar type flag: `0` file, `5` folder, `2` symlink, `1` hard link. */
    type?: string;
}

const octal = (value: number, width: number): string => `${value.toString(8).padStart(width - 1, "0")}\0`;

/** One 512-byte ustar header, with a valid checksum, and the content padded to whole blocks. */
const block = ({ content = "", name, type = "0" }: Entry): Buffer => {
    const header = Buffer.alloc(512);
    const body = Buffer.from(content);

    header.write(name, 0, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(octal(type === "0" ? body.length : 0, 12), 124);
    header.write("00000000000\0", 136);
    header.write(' '.repeat(8), 148);
    header.write(type, 156);
    header.write("ustar\0", 257);
    header.write("00", 263);

    const sum = [...header].reduce((total, byte) => total + byte, 0);

    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);

    return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
};

const archive = (entries: Entry[]): Buffer => gzipSync(Buffer.concat([...entries.map((entry) => block(entry)), Buffer.alloc(1024)]));

const GOOD: Entry[] = [
    { name: `${TOP}/`, type: "5" },
    { content: "# readme\n", name: `${TOP}/README.md` },
    { name: `${TOP}/python/`, type: "5" },
    { name: `${TOP}/python/exercises/`, type: "5" },
    { content: "def f():\n    pass\n", name: `${TOP}/python/exercises/f.py` },
];

/** The order the script hashes in: by code unit, not by locale. */
const byCodeUnit = (a: string, b: string): number => {
    if (a === b) {
        return 0;
    }

    return a < b ? -1 : 1;
};

/** The content hash the script means: sha256 over the sorted `path NUL sha256(content) LF` lines. */
const hashOf = (files: Record<string, string>): string => {
    const hash = createHash("sha256");

    const names = Object.keys(files).toSorted(byCodeUnit);

    for (const name of names) {
        hash.update(`${name}\0${createHash("sha256").update(files[name] ?? "").digest("hex")}\n`);
    }

    return hash.digest("hex");
};

const GOOD_HASH = hashOf({ "python/exercises/f.py": "def f():\n    pass\n", "README.md": "# readme\n" });

const fetchWith = (args: string[]) => spawnSync(process.execPath, [FETCH, ...args], { encoding: "utf8" });

const fixtureArchive = (entries: Entry[]): string => {
    const file = path.join(scratch("neore-polyglot-archive-"), "dataset.tar.gz");

    writeFileSync(file, archive(entries));

    return file;
};

describe("the pinned fetch script, against a local fixture archive", () => {
    it("checks the content hash and unpacks the files into a new folder, with the marker the loader reads", () => {
        const out = path.join(scratch("neore-polyglot-fetch-"), "dataset");
        const result = fetchWith(["--out", out, "--archive", fixtureArchive(GOOD), "--expect-hash", GOOD_HASH, "--sha", SHA]);

        expect(result.status, result.stderr).toBe(0);
        const fetched = path.join(out, "python", "exercises", "f.py");
        const marker = JSON.parse(readFileSync(path.join(out, ".polyglot-fetch.json"), "utf8")) as unknown;

        expect(readFileSync(path.join(out, "README.md"), "utf8")).toBe("# readme\n");
        expect(readFileSync(fetched, "utf8")).toBe("def f():\n    pass\n");
        expect(marker).toMatchObject({ files: 2, sha: SHA, treeSha256: GOOD_HASH });
        // Nothing in the dataset is ever executable, whatever the archive said: the mode is 0644.
        expect(statSync(fetched).mode.toString(8).endsWith("644")).toBe(true);
        expect(result.stdout).toContain((JSON.parse(fetchWith(["--print-pin"]).stdout) as { licence: string }).licence);
    });

    it("prints the hash of an archive without writing anything, and the hash is the one it then accepts", () => {
        const printed = fetchWith(["--hash-of", fixtureArchive(GOOD)]);

        expect(printed.status).toBe(0);
        expect(printed.stdout.startsWith(GOOD_HASH)).toBe(true);
    });

    it("writes nothing when the hash is not the expected one", () => {
        const out = path.join(scratch("neore-polyglot-fetch-"), "dataset");
        const result = fetchWith(["--out", out, "--archive", fixtureArchive(GOOD), "--expect-hash", "0".repeat(64), "--sha", SHA]);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("nothing was written");
        expect(existsSync(out)).toBe(false);
    });

    it("refuses an archive that is unpacked outside its folder or holds more than files and folders", () => {
        const cases: [string, Entry[]][] = [
            ["a name that climbs out", [...GOOD, { content: "x", name: `${TOP}/../escape.txt` }]],
            ["a name with a dot part", [...GOOD, { content: "x", name: `${TOP}/a/./b.txt` }]],
            ["an absolute name", [...GOOD, { content: "x", name: "/etc/escape.txt" }]],
            ["a backslash", [...GOOD, { content: "x", name: String.raw`${TOP}/a\b.txt` }]],
            ["a symlink", [...GOOD, { name: `${TOP}/link`, type: "2" }]],
            ["a hard link", [...GOOD, { name: `${TOP}/link`, type: "1" }]],
            ["a second top folder", [...GOOD, { content: "x", name: "other-top/file.txt" }]],
            ["a file beside the top folder", [{ content: "x", name: "stray.txt" }]],
            ["a name used twice", [...GOOD, { content: "y", name: `${TOP}/README.md` }]],
        ];

        for (const [what, entries] of cases) {
            const out = path.join(scratch("neore-polyglot-fetch-"), "dataset");
            const result = fetchWith(["--out", out, "--archive", fixtureArchive(entries), "--expect-hash", GOOD_HASH, "--sha", SHA]);
            const escape = path.join(path.dirname(out), "escape.txt");

            expect(result.status, what).toBe(1);
            expect(existsSync(out), `${what}: nothing is written`).toBe(false);
            expect(existsSync(escape), what).toBe(false);
        }
    });

    it("fetches only into a new or empty folder, and a second run does not overwrite the first", () => {
        const base = scratch("neore-polyglot-fetch-");
        const out = path.join(base, "dataset");
        const args = ["--out", out, "--archive", fixtureArchive(GOOD), "--expect-hash", GOOD_HASH, "--sha", SHA];

        expect(fetchWith(args).status).toBe(0);

        const again = fetchWith(args);

        expect(again.status).toBe(1);
        expect(again.stderr).toContain("not an empty folder");
        expect(readFileSync(path.join(out, "README.md"), "utf8")).toBe("# readme\n");
    });

    it("takes a local archive only with its own hash, and refuses a malformed commit or hash", () => {
        const out = path.join(scratch("neore-polyglot-fetch-"), "dataset");
        const file = fixtureArchive(GOOD);

        expect(fetchWith(["--out", out, "--archive", file]).stderr).toContain("needs its own --expect-hash");
        expect(fetchWith(["--out", out, "--archive", file, "--expect-hash", "zz", "--sha", SHA]).status).toBe(1);
        expect(fetchWith(["--out", out, "--archive", file, "--expect-hash", GOOD_HASH, "--sha", "not-a-commit"]).status).toBe(1);
        expect(fetchWith(["--out"]).status).toBe(1);
        expect(existsSync(out)).toBe(false);
    });
});
