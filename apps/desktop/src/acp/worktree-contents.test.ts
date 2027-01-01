import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { lookThrough } from "./worktree-contents";

/** The folder that a disk is mounted on: a test can bring that about only at the file call. */
const disk = vi.hoisted(() => {
    return { at: "" };
});

vi.mock("node:fs/promises", async (original) => {
    const real = await original<typeof import("node:fs/promises")>();

    return {
        ...real,
        lstat: async (target: Buffer | string) => {
            const found = await real.lstat(target);

            return disk.at !== "" && String(target).endsWith(disk.at) ? Object.assign(found, { dev: found.dev + 1 }) : found;
        },
    };
});

let root = "";
const options = { ignored: ["node_modules/"], isRuledOut: async () => true, maxEntries: 100, platform: process.platform };

afterEach(() => {
    disk.at = "";
    rmSync(root, { force: true, recursive: true });
});

it.each(["node_modules", "node_modules/data", "src/disk"])("ends at a disk that is mounted at %s, which git would empty", async (at) => {
    const made = mkdtempSync(path.join(tmpdir(), "worktree-contents-"));

    root = realpathSync(made);
    mkdirSync(path.join(root, at), { recursive: true });
    mkdirSync(path.join(root, "node_modules", "a"), { recursive: true });
    writeFileSync(path.join(root, "node_modules", "a", "index.js"), "x\n");

    await expect(lookThrough(root, options)).resolves.toEqual({ bytes: 0, files: 0, hasNewer: false, repositories: 0 });

    disk.at = path.join(path.sep, at);

    await expect(lookThrough(root, options)).rejects.toMatchObject({ reason: "mounted" });
});

it("says whether a file in a folder that a tool makes again is newer than a time, and only when it is asked", async () => {
    const made = mkdtempSync(path.join(tmpdir(), "worktree-contents-"));
    const report = path.join("node_modules", "a", "report.txt");

    root = realpathSync(made);
    mkdirSync(path.join(root, "node_modules", "a"), { recursive: true });
    writeFileSync(path.join(root, report), "found it\n");
    // As a package manager sets it. When the file came here is still known.
    utimesSync(path.join(root, report), new Date(0), new Date(0));

    const now = Date.now();
    const hasNewer = async (since?: number): Promise<boolean> => {
        const contents = await lookThrough(root, { ...options, ...(since !== undefined && { since }) });

        expect(contents.files).toBe(0);

        return contents.hasNewer;
    };

    await expect(hasNewer()).resolves.toBe(false);
    await expect(hasNewer(now - 60_000)).resolves.toBe(true);
    await expect(hasNewer(now + 60_000)).resolves.toBe(false);
});
