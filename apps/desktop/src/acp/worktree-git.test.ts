import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readWorktreeGit } from "./worktree-git";

const HOOKS_SETTING = /local\0file:[^\0]*\0core\.hookspath\n\.husky\0/u;
const ONE_ENTRY = /^H 100644 [0-9a-f]{40,64} 0\ta\.txt\0$/u;

const PATH = process.env.PATH ?? "";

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
        const said = await readWorktreeGit(path.join(folder, "work"), PATH, { base: environment() });

        expect(said?.config).toMatch(HOOKS_SETTING);
        // Nothing of our own is listed beside them.
        expect(said?.config).not.toContain("command line:");
        expect(said?.folders.trim().split("\n").map((line) => path.normalize(line))).toEqual([path.join(folder, "work"), path.join(folder, "work", ".git")]);
        expect(said?.index).toMatch(ONE_ENTRY);
    });

    it("comes from the git of the person's terminal, and no other is left to be found", async () => {
        const asked: NodeJS.ProcessEnv[] = [];

        await readWorktreeGit(folder, path.resolve("/person/bin"), {
            base: { PATH: path.resolve("/app/bin"), Path: path.resolve("/app/bin") },
            git: async (_args, { env }) => {
                asked.push(env);

                return { code: 0, stdout: "" };
            },
        });

        expect(asked).toHaveLength(3);
        expect(asked.map(({ PATH: own, Path }) => [own, Path])).toEqual(asked.map(() => [path.resolve("/person/bin"), undefined]));
    });

    it("is nothing where git cannot say all of it", async () => {
        const late = async (): Promise<never> => {
            throw new Error("too late");
        };

        await expect(readWorktreeGit(folder, PATH, { base: environment() })).resolves.toBeUndefined();
        await expect(readWorktreeGit(folder, PATH, { base: environment(), git: late })).resolves.toBeUndefined();
    });
});
