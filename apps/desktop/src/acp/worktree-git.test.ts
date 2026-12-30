import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readWorktreeGit } from "./worktree-git";

const HOOKS_SETTING = /local\0file:[^\0]*\0core\.hookspath\n\.husky\0/u;
const ONE_ENTRY = /^H 100644 [0-9a-f]{40,64} 0\ta\.txt\0$/u;

let folder: string;

/** Without the settings of whoever runs the test, and without what would keep git from being asked. */
const environment = (): NodeJS.ProcessEnv => {
    const kept = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));

    return { ...Object.fromEntries(kept), HOME: folder, USERPROFILE: folder, XDG_CONFIG_HOME: path.join(folder, "xdg") };
};

beforeEach(() => {
    const made = mkdtempSync(path.join(tmpdir(), "worktree-git-"));

    folder = realpathSync.native(made);
    mkdirSync(path.join(folder, "work"));

    const git = (...args: string[]): void => {
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- the git of whoever runs the test, in a folder of its own
        execFileSync("git", args, { cwd: path.join(folder, "work"), env: environment() });
    };

    git("init", "-q");
    writeFileSync(path.join(folder, "work", "a.txt"), "one\n");
    git("add", ".");
    git("config", "core.hooksPath", ".husky");
});

afterEach(() => {
    rmSync(folder, { force: true, maxRetries: 5, recursive: true });
});

describe("what git says of a worktree", () => {
    it("is its settings with who chose them, its folders and its index, as git printed it", async () => {
        const said = await readWorktreeGit(path.join(folder, "work"), undefined, environment());

        expect(said?.config).toMatch(HOOKS_SETTING);
        // Nothing of our own is listed beside them.
        expect(said?.config).not.toContain("command line:");
        expect(said?.folders.trim().split("\n").map((line) => path.normalize(line))).toEqual([path.join(folder, "work"), path.join(folder, "work", ".git")]);
        expect(said?.index).toMatch(ONE_ENTRY);
    });

    it("is nothing where git cannot say all of it, or is told more in its environment than it is asked with here", async () => {
        const git = vi.fn(async () => {
            return { code: 0, stdout: "" };
        });
        const late = async (): Promise<never> => {
            throw new Error("too late");
        };

        await expect(readWorktreeGit(folder, undefined, environment())).resolves.toBeUndefined();
        await expect(readWorktreeGit(folder, late, environment())).resolves.toBeUndefined();
        await expect(readWorktreeGit(folder, git, { ...environment(), GIT_CONFIG_GLOBAL: "/elsewhere" })).resolves.toBeUndefined();
        expect(git).not.toHaveBeenCalled();
    });
});
