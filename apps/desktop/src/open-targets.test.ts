/**
 * The editor table: which launcher each OS gets, the exact arguments (the folder last, nothing else), what is listed, and what
 * the pick file holds. The finder and the spawner are injected, so none of this starts a program.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { OpenEnvironment, OpenTarget } from "./open-targets.js";
import { FILES_TARGET, isTargetId, launchEditor, listTargets, nodeSpawner, openFolderPath, readLastTarget, rememberTarget, revealFolder } from "./open-targets.js";

const environment = (installed: string[], overrides: Partial<OpenEnvironment> = {}): OpenEnvironment => {
    return {
        exists: (candidate) => installed.includes(candidate),
        home: "/home/me",
        pathDirs: ["/usr/bin"],
        platform: "linux",
        ...overrides,
    };
};

const idsOf = (targets: OpenTarget[]): string[] => targets.map((target) => target.id);

const recorder = () => {
    const calls: { args: ReadonlyArray<string>; command: string }[] = [];

    return {
        calls,
        spawner: async (command: string, args: ReadonlyArray<string>) => {
            calls.push({ args, command });

            return true;
        },
    };
};

const scratch = mkdtempSync(path.join(os.tmpdir(), "neore-open-targets-"));

afterAll(() => rmSync(scratch, { force: true, recursive: true }));

describe("launching an editor", () => {
    it("starts the Linux launcher with the folder as its one argument", async () => {
        const { calls, spawner } = recorder();

        expect(await launchEditor({ editorId: "vscode", env: environment(["/usr/bin/code"]), folder: "/home/me/work", spawner })).toBe("ok");
        expect(calls).toStrictEqual([{ args: ["/home/me/work"], command: "/usr/bin/code" }]);
    });

    it("finds a launcher in the user's own bin folder, which a desktop session's PATH may lack", async () => {
        const { calls, spawner } = recorder();

        await launchEditor({ editorId: "zed", env: environment(["/home/me/.local/bin/zed"]), folder: "/home/me/work", spawner });
        expect(calls[0]?.command).toBe("/home/me/.local/bin/zed");
    });

    it("starts VS Code's own launcher inside its macOS app bundle, the folder last", async () => {
        const { calls, spawner } = recorder();
        const launcher = "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code";
        const env = environment([launcher], { platform: "darwin" });

        expect(await launchEditor({ editorId: "vscode", env, folder: "/Users/me/work", spawner })).toBe("ok");
        expect(calls).toStrictEqual([{ args: ["/Users/me/work"], command: launcher }]);
    });

    it("opens Zed on macOS by its bundle id through open, the folder last, and finds the app in the user's own Applications folder", async () => {
        const { calls, spawner } = recorder();
        const env = environment(["/Users/me/Applications/Zed.app"], { home: "/Users/me", platform: "darwin" });

        expect(await launchEditor({ editorId: "zed", env, folder: "/Users/me/work", spawner })).toBe("ok");
        expect(calls).toStrictEqual([{ args: ["-b", "dev.zed.Zed", "/Users/me/work"], command: "/usr/bin/open" }]);
    });

    it("offers no editor on Windows, where no launcher is documented that can start without a shell", async () => {
        const { calls, spawner } = recorder();
        const env = environment([String.raw`C:\Users\me\AppData\Local\Programs\Microsoft VS Code\Code.exe`], { platform: "win32" });

        expect(await launchEditor({ editorId: "vscode", env, folder: String.raw`C:\work`, spawner })).toBe("missing");
        expect(calls).toStrictEqual([]);
        expect(idsOf(await listTargets(env, "/nonexistent/pick.json"))).toStrictEqual(["files"]);
    });

    it("refuses an editor that is not installed, and an id outside the table, without a start", async () => {
        const { calls, spawner } = recorder();

        expect(await launchEditor({ editorId: "vscode", env: environment([]), folder: "/home/me/work", spawner })).toBe("missing");
        expect(await launchEditor({ editorId: "cursor", env: environment(["/usr/bin/cursor"]), folder: "/home/me/work", spawner })).toBe("missing");
        expect(await launchEditor({ editorId: "../../bin/sh", env: environment(["/usr/bin/code"]), folder: "/home/me/work", spawner })).toBe("missing");
        expect(calls).toStrictEqual([]);
    });

    it("does not pass a folder that starts with a dash: no launcher here honours `--`", async () => {
        const { calls, spawner } = recorder();

        expect(await launchEditor({ editorId: "vscode", env: environment(["/usr/bin/code"]), folder: "--user-data-dir=/tmp/x", spawner })).toBe("failed");
        expect(calls).toStrictEqual([]);
    });

    it("reports an editor that does not start", async () => {
        expect(await launchEditor({ editorId: "vscode", env: environment(["/usr/bin/code"]), folder: "/home/me/work", spawner: async () => false })).toBe("failed");
    });
});

describe("listing the targets and the last pick", () => {
    it("lists the file manager, then only the editors found here", async () => {
        const pick = path.join(scratch, "none.json");

        const withZed = await listTargets(environment(["/usr/bin/zed"]), pick);

        expect(idsOf(withZed)).toStrictEqual(["files", "zed"]);
        const bare = await listTargets(environment([]), pick);

        expect(idsOf(bare)).toStrictEqual(["files"]);
    });

    it("puts the last pick first, ignores a pick that is not in the table, and keeps nothing but the id", async () => {
        const pick = path.join(scratch, "pick.json");
        const env = environment(["/usr/bin/code", "/usr/bin/zed"]);

        rememberTarget(pick, "zed");
        expect(JSON.parse(readFileSync(pick, "utf8"))).toStrictEqual({ last: "zed" });
        expect(idsOf(await listTargets(env, pick))).toStrictEqual(["zed", "files", "vscode"]);

        writeFileSync(pick, JSON.stringify({ last: "/bin/sh -c evil" }));
        expect(readLastTarget(pick)).toBeUndefined();
        expect(idsOf(await listTargets(env, pick))).toStrictEqual(["files", "vscode", "zed"]);

        writeFileSync(pick, "not json");
        expect(readLastTarget(pick)).toBeUndefined();
    });

    it("knows the file manager and the table's ids and no others", () => {
        expect(isTargetId(FILES_TARGET)).toBe(true);
        expect(isTargetId("vscode")).toBe(true);
        expect(isTargetId("code")).toBe(false);
        expect(isTargetId("")).toBe(false);
    });
});

describe("a program started for the person", () => {
    /** An editor of the person's own takes the app's AppImage file for its own, and an updater would replace it. */
    it.skipIf(process.platform === "win32")("does not inherit APPIMAGE, and keeps the rest of the environment", async () => {
        const folder = mkdtempSync(path.join(os.tmpdir(), "neore-spawn-"));
        const file = path.join(folder, "seen");
        const before = process.env.APPIMAGE;

        process.env.APPIMAGE = "/home/me/Neore.AppImage";

        try {
            expect(await nodeSpawner("sh", ["-c", `printf '%s %s' "\${APPIMAGE-absent}" "\${HOME:+home}" > '${file}'`])).toBe(true);
            await vi.waitFor(() => expect(readFileSync(file, "utf8")).toBe("absent home"));
        } finally {
            if (before === undefined) {
                delete process.env.APPIMAGE;
            } else {
                process.env.APPIMAGE = before;
            }

            rmSync(folder, { force: true, recursive: true });
        }
    });
});

describe("the file manager in an AppImage", () => {
    const spawner = () => {
        const calls: string[][] = [];

        return {
            calls,
            spawn: async (command: string, args: ReadonlyArray<string>) => {
                calls.push([command, ...args]);

                return true;
            },
        };
    };

    it("opens a folder through xdg-open, which leaves APPIMAGE out, and Electron's own everywhere else", async () => {
        const { calls, spawn } = spawner();
        const openPath = vi.fn(async () => "");

        await expect(openFolderPath("/home/me/work", openPath, spawn, { APPIMAGE: "/x.AppImage" }, "linux")).resolves.toBe("");
        expect(calls).toStrictEqual([["xdg-open", "/home/me/work"]]);
        expect(openPath).not.toHaveBeenCalled();

        await openFolderPath("/home/me/work", openPath, spawn, {}, "linux");
        await openFolderPath("/home/me/work", openPath, spawn, { APPIMAGE: "/x.AppImage" }, "darwin");

        expect(openPath).toHaveBeenCalledTimes(2);
        expect(calls).toHaveLength(1);
    });

    it("says when xdg-open did not start", async () => {
        await expect(openFolderPath("/w", async () => "", async () => false, { APPIMAGE: "/x" }, "linux")).resolves.not.toBe("");
    });

    it("reveals a folder the same way", () => {
        const { calls, spawn } = spawner();
        const show = vi.fn();

        revealFolder("/home/me/wt", show, spawn, { APPIMAGE: "/x.AppImage" }, "linux");
        revealFolder("/home/me/wt", show, spawn, {}, "linux");

        expect(calls).toStrictEqual([["xdg-open", "/home/me/wt"]]);
        expect(show).toHaveBeenCalledExactlyOnceWith("/home/me/wt");
    });
});
