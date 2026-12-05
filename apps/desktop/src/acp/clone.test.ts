import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RunGit } from "./clone";
import { CLONE_TIMEOUT_MS, cloneRepo, gitArguments, gitEnvironment, runGit } from "./clone";

const FIXED_PHRASE = /^git could not clone the repository$/u;

let shared = "";

beforeEach(async () => {
    shared = await mkdtemp(path.join(tmpdir(), "neore-clone-"));
});

afterEach(async () => {
    await rm(shared, { force: true, recursive: true });
});

const request = (overrides: Partial<{ directory: string; url: string }> = {}) => {
    return { directory: "neore", expiresAt: Date.now() + 5 * 60_000, folderPath: shared, url: "https://github.com/anolilab/neore.git", ...overrides };
};

describe(cloneRepo, () => {
    it("clones into a new folder named for the repository, inside the shared folder", async () => {
        const seen: { args: ReadonlyArray<string> }[] = [];
        const run: RunGit = async (args) => {
            seen.push({ args });
            await writeFile(path.join(args.at(-1) as string, "README.md"), "x");
        };

        await cloneRepo(request(), run, {});

        const destination = (seen[0] as { args: ReadonlyArray<string> }).args.at(-1);

        expect(path.basename(destination as string)).toBe("neore");
        expect(path.dirname(destination as string)).toBe(await realpath(shared));
        expect(await readdir(path.join(shared, "neore"))).toEqual(["README.md"]);
    });

    it("never writes into a folder, file or link that is already there", async () => {
        await mkdir(path.join(shared, "neore"));
        await writeFile(path.join(shared, "neore", "keep.txt"), "mine");
        await symlink(path.join(shared, "neore"), path.join(shared, "linked"));

        let ran = false;
        const run: RunGit = async () => {
            ran = true;
        };

        await expect(cloneRepo(request(), run, {})).rejects.toThrow("already exists");
        await expect(cloneRepo(request({ directory: "linked" }), run, {})).rejects.toThrow("already exists");
        expect(ran).toBe(false);
        expect(await readdir(path.join(shared, "neore"))).toEqual(["keep.txt"]);
    });

    it("removes the folder it made when git fails, and leaves the rest of the shared folder alone", async () => {
        await mkdir(path.join(shared, "other"));

        const run: RunGit = async (args) => {
            await writeFile(path.join(args.at(-1) as string, "partial"), "x");

            throw new Error("git could not clone the repository: not found");
        };

        await expect(cloneRepo(request(), run, {})).rejects.toThrow("not found");
        expect(await readdir(shared)).toEqual(["other"]);
    });

    it.skipIf(process.platform === "win32")("answers with git's reason when the folder it made cannot be removed", async () => {
        const run: RunGit = async () => {
            // Without write access to the shared folder, removing the new folder inside it fails.
            await chmod(shared, 0o500);

            throw new Error("git could not clone the repository: not found");
        };

        try {
            await expect(cloneRepo(request(), run, {})).rejects.toThrow("git could not clone the repository: not found");
        } finally {
            await chmod(shared, 0o700);
        }
    });

    it("refuses a name that would leave the shared folder, before it makes anything", async () => {
        const run: RunGit = async () => {};

        await expect(cloneRepo(request({ directory: "../escape" }), run, {})).rejects.toThrow("not be inside");
        await expect(cloneRepo(request({ directory: "a/b" }), run, {})).rejects.toThrow("not be inside");
        expect(await readdir(shared)).toEqual([]);
    });

    it("gives git only the time the call has left, less what signing needs, and makes nothing when too little is left", async () => {
        const timeouts: number[] = [];
        const run: RunGit = async (_args, _env, timeoutMs) => {
            timeouts.push(timeoutMs);
        };

        await cloneRepo({ ...request(), expiresAt: 100_000 }, run, {}, () => 40_000);
        await cloneRepo(request({ directory: "other" }), run, {});
        expect(timeouts[0]).toBe(45_000);
        expect(timeouts[1]).toBe(CLONE_TIMEOUT_MS);

        await expect(cloneRepo({ ...request({ directory: "late" }), expiresAt: 100_000 }, run, {}, () => 90_000)).rejects.toThrow("too close");
        expect(await readdir(shared)).not.toContain("late");
    });

    it("gives git what is left after its folder was made, and removes that folder when setup used it all", async () => {
        const times = [0, 99_990];
        const run: RunGit = async () => {
            throw new Error("git must not run");
        };

        await expect(cloneRepo({ ...request(), expiresAt: 100_000 }, run, {}, () => times.shift() ?? 99_990)).rejects.toThrow("too close");
        expect(await readdir(shared)).toEqual([]);
    });

    it("leaves a folder alone that took the place of the one it made", async () => {
        const run: RunGit = async (args) => {
            const destination = args.at(-1) as string;

            await rm(destination, { force: true, recursive: true });
            // The filesystem's clock is coarser than a tick: without this the new folder can share the old one's creation time and inode.
            await new Promise((resolve) => {
                setTimeout(resolve, 50);
            });
            await mkdir(destination);
            await writeFile(path.join(destination, "theirs"), "x");

            throw new Error("git could not clone the repository: not found");
        };

        await expect(cloneRepo(request(), run, {})).rejects.toThrow("not found");
        expect(await readdir(path.join(shared, "neore"))).toEqual(["theirs"]);
    });

    it("refuses when the shared folder is gone", async () => {
        await expect(cloneRepo({ ...request(), folderPath: path.join(shared, "missing") }, async () => {}, {})).rejects.toThrow("not available");
    });
});

describe("what git is run with", () => {
    it("allows https alone, leaves the computer's own credential setup alone, and passes the address after --", () => {
        const args = gitArguments("https://github.com/a/b.git", "/x/b");

        expect(args).toContain("protocol.allow=never");
        expect(args).toContain("protocol.https.allow=always");
        expect(args.some((argument) => argument.startsWith("credential."))).toBe(false);
        expect(args).toContain("--no-recurse-submodules");
        expect(args).toContain("core.hooksPath=");
        expect(args).toContain("--template=");
        expect(args).toContain("http.followRedirects=false");
        expect(args.slice(-3)).toEqual(["--", "https://github.com/a/b.git", "/x/b"]);
    });

    it("turns every prompt for a secret off and drops variables that redirect git's config or transport", () => {
        const env = gitEnvironment({
            GIT_ASKPASS: "/bin/ask",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_GLOBAL: "/elsewhere/evil",
            GIT_DIR: "/elsewhere/.git",
            GIT_EXEC_PATH: "/elsewhere/evil",
            GIT_SSH_COMMAND: "evil",
            GIT_WORK_TREE: "/elsewhere",
            HOME: "/home/me",
            PATH: "/usr/bin",
        });

        expect(env.GIT_LFS_SKIP_SMUDGE).toBe("1");
        expect(env.GIT_TERMINAL_PROMPT).toBe("0");
        expect(env.GIT_ASKPASS).toBe("");
        expect(env.GIT_DIR).toBeUndefined();
        expect(env.GIT_WORK_TREE).toBeUndefined();
        expect(env.GIT_CONFIG_COUNT).toBeUndefined();
        expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
        expect(env.GIT_EXEC_PATH).toBeUndefined();
        expect(env.GIT_SSH_COMMAND).toBeUndefined();
        expect(env.HOME).toBe("/home/me");
        expect(env.PATH).toBe("/usr/bin");
    });
});

describe(runGit, () => {
    it("says so when git was cut off by the time limit", async () => {
        // Reading standard input that nobody writes: git waits on its own, with no child process holding the pipes open after the kill.
        await expect(runGit(["hash-object", "--stdin"], process.env, 200)).rejects.toThrow("git did not finish the clone in time");
    });

    it("rejects with a fixed phrase that quotes none of git's own output", async () => {
        await expect(runGit(["-C", "/elsewhere/no-such-folder", "status"], process.env, 30_000)).rejects.toThrow(FIXED_PHRASE);
    });
});
