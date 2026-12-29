import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { WorktreeKeeps } from "./worktree-keeps";
import { worktreeKey } from "./worktree-locks";

const folders: string[] = [];

afterEach(async () => {
    const made = [...folders];

    folders.length = 0;
    await Promise.all(made.map(async (folder) => await rm(folder, { force: true, recursive: true })));
});

const fileIn = async (): Promise<string> => {
    const folder = await mkdtemp(path.join(tmpdir(), "keeps-"));

    folders.push(folder);

    return path.join(folder, "worktree-keeps.json");
};

describe("the worktrees the person chose to keep", () => {
    it("remembers a keep across a restart, and nothing else", async () => {
        const file = await fileIn();

        await new WorktreeKeeps(file).add("f1", "0a1b2c3d");

        const later = new WorktreeKeeps(file);

        expect(await later.has("f1", "0a1b2c3d")).toBe(true);
        expect(await later.has("f1", "ffeeddcc")).toBe(false);
        expect(await later.has("f2", "0a1b2c3d")).toBe(false);
    });

    it("forgets the keys of worktrees that are no longer registered, and writes that down", async () => {
        const file = await fileIn();
        const keeps = new WorktreeKeeps(file);

        await keeps.add("f1", "0a1b2c3d");
        await keeps.add("f1", "ffeeddcc");
        await keeps.prune(new Set([worktreeKey("f1", "ffeeddcc")]));

        expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ keeps: ["f1/ffeeddcc"] });
    });

    it.each([['{"keeps":"f1/0a1b2c3d"}'], ['{"keeps":[1,null,{}]}'], [`{"keeps":["${"x".repeat(200)}"]}`]])(
        "keeps nothing from a file that is not ours (%s)",
        async (content) => {
            const file = await fileIn();

            await writeFile(file, content);

            expect(await new WorktreeKeeps(file).has("f1", "0a1b2c3d")).toBe(false);
        },
    );

    it("never writes the file torn when a keep and a prune overlap, and sees a file that is still loading", async () => {
        const file = await fileIn();
        const first = new WorktreeKeeps(file);

        await first.add("f1", "0a1b2c3d");
        await first.add("f1", "ffeeddcc");

        const keeps = new WorktreeKeeps(file);

        // Overlapping calls on a fresh instance: the one that reads must not be skipped by the others, and the writes go one after the other.
        const wanted = worktreeKey("f1", "0a1b2c3d");
        const added = worktreeKey("f2", "11223344");
        const [early] = await Promise.all([keeps.has("f1", "0a1b2c3d"), keeps.prune(new Set([wanted])), keeps.add("f2", "11223344"), keeps.prune(new Set([added, wanted]))]);

        expect(early).toBe(true);
        expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ keeps: ["f1/0a1b2c3d", "f2/11223344"] });
    });

    it("holds a keep that could not be written until the app quits, and says so", async () => {
        const log = vi.fn();
        const file = await fileIn();
        const keeps = new WorktreeKeeps(file, log);

        await keeps.has("f1", "0a1b2c3d");
        // Something in its place that no file replaces, once it was read.
        await mkdir(path.join(file, "x"), { recursive: true });
        await keeps.add("f1", "0a1b2c3d");

        expect(await keeps.has("f1", "0a1b2c3d")).toBe(true);
        expect(log).toHaveBeenCalledOnce();
    });
});
