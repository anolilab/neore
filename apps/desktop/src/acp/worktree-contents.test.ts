import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

    await expect(lookThrough(root, options)).resolves.toEqual({ bytes: 0, files: 0, repositories: 0 });

    disk.at = path.join(path.sep, at);

    await expect(lookThrough(root, options)).rejects.toMatchObject({ reason: "mounted" });
});
