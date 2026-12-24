/**
 * A plan and an apply through the BUILT addon (`packages/device-core-node`), so the real core's confined copy, its credential-name rule and its
 * approvals are what is exercised, and the plain-`fs` stand-in of the other tests cannot hide a difference from them. Skipped, with the reason in the
 * test's name, where the addon is not built. CI builds it: the unit-test job runs `vis affected build`, whose desktop build target depends on `^build`
 * (this package's dependency `@neore/device-core-node`), and installs libdbus for it. So on Linux in CI a missing addon is a failure, never a skip.
 */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { secretRows } from "../testing/move-secret";
import { makeMoveWorld, useMoveHome } from "../testing/move-world";
import { applyMove } from "./apply";
import type { MoveCore } from "./environment";
import { planMove } from "./plan";

interface Addon {
    DeviceCore: new (dataFolder: string, onEvent: (event: string) => void, hostBundle?: string) => MoveCore;
    isSecretPath: (relativePath: string) => boolean;
}

const load = (): Addon | undefined => {
    try {
        return createRequire(import.meta.url)("@neore/device-core-node") as Addon;
    } catch {
        return undefined;
    }
};

const addon = process.platform === "win32" ? undefined : load();
const title = addon === undefined ? "runs a plan and an apply through the built addon (SKIPPED: the device-core-node addon is not built here; run `pnpm --filter @neore/device-core-node run build`)" : "runs a plan and an apply through the built addon";

useMoveHome();

const cleanups: string[] = [];

afterAll(() => {
    for (const folder of cleanups) {
        rmSync(folder, { force: true, recursive: true });
    }
});

// eslint-disable-next-line no-bitwise -- permission bits are masked out of the mode
const permissions = (target: string): number => Number(lstatSync(target).mode) & 0o777;

const mustBeBuilt = process.env.CI !== undefined && process.env.CI !== "" && process.platform === "linux";

describe("the built addon", () => {
    it.runIf(mustBeBuilt)("is built where CI runs this test", () => {
        expect(addon, "run `pnpm --filter @neore/device-core-node run build` before the desktop tests").toBeDefined();
    });

    it.skipIf(addon === undefined)("judges a credential name as the shared table says", () => {
        for (const row of secretRows) {
            expect(addon?.isSecretPath(row.path), row.path).toBe(row.secret);
        }
    });

    it.skipIf(addon === undefined)(title, async () => {
        const world = makeMoveWorld();
        const data = mkdtempSync(path.join(tmpdir(), "move-core-"));

        cleanups.push(data);
        writeFileSync(
            path.join(data, "device.json"),
            JSON.stringify({
                acpConsents: [{ agentKey: "agent", folderId: "folder-1", folderLabel: "repo", folderPath: world.folder }],
                folderFeatures: { "folder-1": { checkpoints: false, files: false, worktrees: true } },
            }),
        );

        const { DeviceCore } = (addon as Addon);
        const core = new DeviceCore(data, () => undefined);

        // What the folder holds: changed, new, a link, a private folder, a credential, and a folder that goes.
        world.write("a.txt", "one changed\n");
        world.write("run.sh", "#!/bin/sh\necho changed\n", 0o755);
        world.write("priv/inner/n.txt", "new\n");
        chmodSync(path.join(world.folder, "priv"), 0o700);
        chmodSync(path.join(world.folder, "priv/inner"), 0o750);
        symlinkSync("a.txt", path.join(world.folder, "link-to-a"));
        world.write(".env", "TOKEN=1\n");
        world.remove("gone.txt");
        mkdirSync(path.join(world.folder, "empty-dir"));

        const env = { ...world.env, core, isSecret: (addon as Addon).isSecretPath };
        const plan = await planMove(world.request("plan"), env, Date.now() + 600_000);

        expect(plan.rows.find((row) => row.path === ".env")).toEqual({ change: "new", fate: "stays", path: ".env", why: "secret" });
        expect(plan.rows.find((row) => row.path === "gone.txt")).toEqual({ change: "deleted", fate: "copied", path: "gone.txt" });

        const ready = await applyMove(world.request("apply", { token: plan.token, worktree: { id: "0a1b2c3d" } }), env, Date.now() + 600_000);
        const tree = world.worktreeAt();

        expect(ready.phrase).toBe("ready");
        expect(readFileSync(path.join(tree, "a.txt"), "utf8")).toBe("one changed\n");
        expect(permissions(path.join(tree, "run.sh"))).toBe(0o755);
        expect(readFileSync(path.join(tree, "priv/inner/n.txt"), "utf8")).toBe("new\n");
        // A folder the copy makes keeps its source's bits.
        expect(permissions(path.join(tree, "priv"))).toBe(0o700);
        expect(permissions(path.join(tree, "priv/inner"))).toBe(0o750);
        expect(readlinkSync(path.join(tree, "link-to-a"))).toBe("a.txt");
        expect(readdirSync(tree)).not.toContain(".env");
        expect(readdirSync(tree)).not.toContain("gone.txt");
        // The project folder keeps its own copy.
        expect(readFileSync(path.join(world.folder, "a.txt"), "utf8")).toBe("one changed\n");
    });
});
