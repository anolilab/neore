import { describe, expect, it } from "vitest";

import { folderKey, worktreeKey, WorktreeLocks } from "./worktree-locks";

/** Lets everything that is ready to run run, so a step that is held back has had its chance: no time passes. */
const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
        setImmediate(resolve);
    });
};

describe("the lock of a worktree", () => {
    it("lets one holder of a key work at a time, in the order they asked, and leaves another key alone", async () => {
        const locks = new WorktreeLocks();
        const running: string[] = [];
        const slow = async (name: string) => {
            running.push(`${name} in`);
            await flush();
            running.push(`${name} out`);
        };

        await Promise.all([
            locks.run("a", async () => await slow("a1")),
            locks.run("a", async () => await slow("a2")),
            locks.run("b", async () => await slow("b")),
        ]);

        expect(running.indexOf("a1 out")).toBeLessThan(running.indexOf("a2 in"));
        expect(running.indexOf("b in")).toBeLessThan(running.indexOf("a1 out"));
    });

    it("gives the lock up when the work throws, so the next holder is not stuck behind it", async () => {
        const locks = new WorktreeLocks();
        const failing = async (): Promise<string> => {
            throw new Error("boom");
        };

        await expect(locks.run("a", failing)).rejects.toThrow("boom");
        await expect(locks.run("a", async () => "next")).resolves.toBe("next");
    });

    it("names a worktree and a repository's folder apart, so one never takes the other's turn", () => {
        expect(worktreeKey("0123456789abcdef", "0a1b2c3d")).toBe("0123456789abcdef/0a1b2c3d");
        expect(folderKey("0123456789abcdef")).not.toBe(worktreeKey("0123456789abcdef", "0a1b2c3d"));
    });
});
