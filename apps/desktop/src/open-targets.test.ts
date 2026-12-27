/**
 * The editor table: which launcher each OS gets, the exact arguments (the folder last, nothing else), what is listed, and what
 * the pick file holds. The finder and the spawner are injected, so none of this starts a program.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { OpenEnvironment, OpenTarget, XdgOpenResult } from "./open-targets.js";
import { FILES_TARGET, isTargetId, launchEditor, listTargets, nodeSpawner, openAddress, openFolderPath, readLastTarget, rememberTarget, revealFolder, xdgOpen } from "./open-targets.js";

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

describe.skipIf(process.platform === "win32")("xdg-open for the person", () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "neore-xdg-"));
    /** A stand-in for `xdg-open`: writes what it was given and the AppImage variable, and exits with `code`. */
    const stub = (name: string, code: number, wait = 0): string => {
        const file = path.join(folder, name);

        writeFileSync(file, `#!/bin/sh\nprintf '%s %s' "$1" "\${APPIMAGE-absent}" > '${file}.out'\nsleep ${wait}\nexit ${code}\n`, { mode: 0o755 });

        return file;
    };

    afterAll(() => rmSync(folder, { force: true, recursive: true }));

    it("answers by the exit code, and leaves APPIMAGE out", async () => {
        const before = process.env.APPIMAGE;

        process.env.APPIMAGE = "/home/me/Neore.AppImage";

        try {
            expect(await xdgOpen("/home/me/work", stub("ok", 0))).toBe("opened");
            expect(readFileSync(path.join(folder, "ok.out"), "utf8")).toBe("/home/me/work absent");
            expect(await xdgOpen("/gone", stub("gone", 2))).toBe("failed");
            expect(await xdgOpen("/x", path.join(folder, "none"))).toBe("missing");
        } finally {
            if (before === undefined) {
                delete process.env.APPIMAGE;
            } else {
                process.env.APPIMAGE = before;
            }
        }
    });

    it("counts a file manager that stays running as opened", async () => {
        expect(await xdgOpen("/home/me/work", stub("stays", 0, 1), 100)).toBe("opened");
    });
});

describe("the file manager and the browser in an AppImage", () => {
    const inImage = { APPIMAGE: "/x.AppImage" };
    const opening = (result: XdgOpenResult) => vi.fn(async (_target: string) => result);

    it("opens a folder through xdg-open, and Electron's own everywhere else", async () => {
        const opener = opening("opened");
        const openPath = vi.fn(async () => "");

        await expect(openFolderPath("/home/me/work", openPath, opener, inImage, "linux")).resolves.toBe("");
        expect(opener).toHaveBeenCalledExactlyOnceWith("/home/me/work");
        expect(openPath).not.toHaveBeenCalled();

        await openFolderPath("/home/me/work", openPath, opener, {}, "linux");
        await openFolderPath("/home/me/work", openPath, opener, inImage, "darwin");

        expect(openPath).toHaveBeenCalledTimes(2);
        expect(opener).toHaveBeenCalledTimes(1);
    });

    it("reports a folder xdg-open could not open, so it is not taken for opened", async () => {
        await expect(openFolderPath("/w", async () => "", opening("failed"), inImage, "linux")).resolves.not.toBe("");
    });

    it("falls back to Electron's own where xdg-open is missing", async () => {
        const openPath = vi.fn(async () => "");
        const show = vi.fn();

        await expect(openFolderPath("/w", openPath, opening("missing"), inImage, "linux")).resolves.toBe("");
        await revealFolder("/w", show, opening("missing"), inImage, "linux");

        expect(openPath).toHaveBeenCalledExactlyOnceWith("/w");
        expect(show).toHaveBeenCalledExactlyOnceWith("/w");
    });

    it("reveals a folder the same way", async () => {
        const opener = opening("opened");
        const show = vi.fn();

        await revealFolder("/home/me/wt", show, opener, inImage, "linux");
        await revealFolder("/home/me/wt", show, opener, {}, "linux");

        expect(opener).toHaveBeenCalledExactlyOnceWith("/home/me/wt");
        expect(show).toHaveBeenCalledExactlyOnceWith("/home/me/wt");
    });

    it("opens an address through xdg-open as one argument, throws when it failed, and falls back where it is missing", async () => {
        const openExternal = vi.fn(async (_url: string) => {});
        const url = "https://example.com/a%20b?x=1&y=$(touch z)";
        const opener = opening("opened");

        await openAddress(url, openExternal, opener, inImage, "linux");
        await openAddress("mailto:me@example.com", openExternal, opener, inImage, "linux");
        expect(opener.mock.calls).toStrictEqual([[new URL(url).href], ["mailto:me@example.com"]]);
        expect(openExternal).not.toHaveBeenCalled();

        await expect(openAddress(url, openExternal, opening("failed"), inImage, "linux")).rejects.toThrow("xdg-open did not open it");
        expect(openExternal).not.toHaveBeenCalled();

        await openAddress(url, openExternal, opening("missing"), inImage, "linux");
        await openAddress(url, openExternal, opener, {}, "linux");
        await openAddress(url, openExternal, opener, inImage, "darwin");

        expect(openExternal).toHaveBeenCalledTimes(3);
        expect(opener).toHaveBeenCalledTimes(2);
    });

    /** `URL.parse` drops tabs and newlines and takes a backslash in a path for a slash; one it keeps is written `%5C`: `xdg-open` reads the parsed address, never the raw text. */
    it.each([
        ["a newline before a file: line", "https://x.com/\nfile:///etc/passwd", "https://x.com/file:///etc/passwd"],
        ["a tab", "https://x.com/\tpath", "https://x.com/path"],
        ["spaces around it", "  https://x.com/a  ", "https://x.com/a"],
        ["a backslash", String.raw`https://x.com\a`, "https://x.com/a"],
        ["a written newline in the query", String.raw`https://x.com/?\nfile:///etc/passwd`, "https://x.com/?%5Cnfile:///etc/passwd"],
        ["a written newline in the fragment", String.raw`https://x.com/#\nfile:///etc/passwd`, "https://x.com/#%5Cnfile:///etc/passwd"],
        ["a written newline in a mail address", String.raw`mailto:a@b.c\nfile:///etc/passwd`, "mailto:a@b.c%5Cnfile:///etc/passwd"],
    ])("hands xdg-open the parsed address of %s, never the raw text", async (_name, raw, parsed) => {
        const opener = opening("opened");

        await openAddress(raw, vi.fn(async () => {}), opener, inImage, "linux");

        expect(opener).toHaveBeenCalledExactlyOnceWith(parsed);
    });

    it.each(["file:///etc/passwd", ["javascript", "alert(1)"].join(":"), "neore://sign-in", "--help", "x.com/a", ""])("never hands xdg-open %j", async (raw) => {
        const openExternal = vi.fn(async (_url: string) => {});
        const opener = opening("opened");

        await openAddress(raw, openExternal, opener, inImage, "linux");

        expect(opener).not.toHaveBeenCalled();
        expect(openExternal).toHaveBeenCalledExactlyOnceWith(raw);
    });
});
