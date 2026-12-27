import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";

const appDirectory = fileURLToPath(new URL("..", import.meta.url));

/** Makes a worktree, puts an installed `.asar` file in it and removes it, by the app's own code in Electron's Node, whose `fs` shows such a file as a folder. */
const SCRIPT = `
const { createWorktree, removeWorktree } = require("./worktree.cjs");
const { mkdirSync, writeFileSync } = process.getBuiltinModule("original-fs");
const folderPath = process.argv[2];
(async () => {
    const made = await createWorktree({ folderPath, id: "0a1b2c3d", live: 0 }, { limits: { minFreeBytes: 0 } });
    mkdirSync(made.path + "/node_modules/electron", { recursive: true });
    writeFileSync(made.path + "/node_modules/electron/default_app.asar", "an archive");
    console.log((await removeWorktree({ container: made.container, folderPath, id: "0a1b2c3d" })).status);
})();
`;

test("a worktree that holds an .asar file, tracked and installed, is removed in the real runtime", () => {
    const made = mkdtempSync(path.join(tmpdir(), "worktree-asar-"));
    const parent = realpathSync(made);

    try {
        const folder = path.join(parent, "repo");
        const git = (...args: string[]): Buffer =>
            // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
            execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: folder });

        mkdirSync(folder);
        writeFileSync(path.join(folder, ".gitignore"), "node_modules\n");
        writeFileSync(path.join(folder, "app.asar"), "an archive");
        git("init", "-q", "-b", "main");
        git("add", "-A");
        git("commit", "-q", "-m", "first");

        buildSync({ bundle: true, entryPoints: [path.join(appDirectory, "src/acp/worktree.ts")], external: ["electron"], format: "cjs", outfile: path.join(parent, "worktree.cjs"), platform: "node" });
        writeFileSync(path.join(parent, "run.cjs"), SCRIPT);

        // The path of the program, when it is not Electron itself that asks.
        const program = createRequire(import.meta.url)("electron") as unknown as string;
        const said = execFileSync(program, [path.join(parent, "run.cjs"), folder], { encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });

        expect(said.trim()).toBe("removed");
        expect(existsSync(path.join(parent, "repo.neore-worktrees", "0a1b2c3d"))).toBe(false);
    } finally {
        rmSync(parent, { force: true, recursive: true });
    }
});
