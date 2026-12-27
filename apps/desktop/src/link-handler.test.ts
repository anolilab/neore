import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canChooseLinks, createLinkHandler, desktopEntry } from "./link-handler";

const TYPE = "x-scheme-handler/neore";
const OURS = "neore-appimage.desktop";

describe("desktopEntry", () => {
    it("quotes an odd path for the program line, and gives it as it is to the check that the file is there", () => {
        const entry = desktopEntry(String.raw`/home/me/"off" $HOME \ n`);

        expect(entry).toContain(String.raw`Exec="/home/me/\\"off\\" \\$HOME \\\\ n" %u`);
        expect(entry).toContain(String.raw`TryExec=/home/me/"off" $HOME \\ n`);
    });

    it("leaves a plain path without quotes", () => {
        expect(desktopEntry("/home/me/Neore-1.0.0-arm64.AppImage")).toContain("Exec=/home/me/Neore-1.0.0-arm64.AppImage %u");
    });

    it.each(["/home/me/a\nExec=evil", "/home/me/50%/n"])("refuses %j, which no entry can hold", (file) => {
        expect(desktopEntry(file)).toBeUndefined();
    });
});

describe("canChooseLinks", () => {
    it("is off before the first answer, with a .deb, and for a path no entry can hold", () => {
        expect([undefined, "deb", "unusable"].map((state) => canChooseLinks(state as never))).toStrictEqual([false, false, false]);
        expect((["off", "other", "ours"] as const).map((state) => canChooseLinks(state))).toStrictEqual([true, true, true]);
    });
});

// Only an AppImage uses this, on Linux; its paths are POSIX ones.
describe.skipIf(process.platform === "win32")("the handler of neore:// links", () => {
    let home: string;
    let system: string;
    /** What `xdg-mime` has as the default. */
    let chosen: string;

    const run = vi.fn(async (_program: string, [verb, name = ""]: string[]) => {
        if (verb === "default") {
            chosen = name;
        }

        return verb === "query" ? `${chosen}\n` : "";
    });
    const entryFile = (): string => path.join(home, ".local/share/applications", OURS);
    const handler = (appImage = "/home/me/Neore.AppImage") => createLinkHandler({ appImage, env: { XDG_DATA_DIRS: system }, home, run, userData: home });
    const installDeb = (): void => {
        mkdirSync(path.join(system, "applications"));
        writeFileSync(path.join(system, "applications", "neore.desktop"), "");
    };

    beforeEach(() => {
        home = mkdtempSync(path.join(tmpdir(), "neore-links-"));
        system = path.join(home, "usr-share");
        mkdirSync(system);
        chosen = "";
        run.mockClear();
    });

    afterEach(() => {
        rmSync(home, { force: true, recursive: true });
    });

    it("registers the AppImage where nothing has the links, and only once", async () => {
        await expect(handler().register(false)).resolves.toBe("ours");
        expect(readFileSync(entryFile(), "utf8")).toBe(desktopEntry("/home/me/Neore.AppImage"));
        expect(run).toHaveBeenLastCalledWith("xdg-mime", ["default", OURS, TYPE]);

        run.mockClear();
        await handler().register(false);
        expect(run.mock.calls).toEqual([["xdg-mime", ["query", "default", TYPE]]]);
    });

    it("follows an AppImage that was moved", async () => {
        await handler().register(false);
        await handler("/opt/Neore.AppImage").register(false);

        expect(readFileSync(entryFile(), "utf8")).toBe(desktopEntry("/opt/Neore.AppImage"));
    });

    it("leaves the links with a program the person chose, until they ask for them", async () => {
        chosen = "other.desktop";

        await expect(handler().register(false)).resolves.toBe("other");
        expect(existsSync(entryFile())).toBe(false);
        expect(chosen).toBe("other.desktop");

        await expect(handler().register(true)).resolves.toBe("ours");
        expect(chosen).toBe(OURS);
    });

    it("says so, and writes nothing, for a path no entry can hold", async () => {
        const log = vi.fn();
        const odd = createLinkHandler({ appImage: "/home/me/50%/Neore.AppImage", env: { XDG_DATA_DIRS: system }, home, log, run, userData: home });

        await expect(odd.register(false)).resolves.toBe("unusable");
        await expect(odd.register(true)).resolves.toBe("unusable");

        expect(log).toHaveBeenCalledTimes(2);
        expect(existsSync(entryFile())).toBe(false);
        expect(run).not.toHaveBeenCalledWith("xdg-mime", expect.arrayContaining(["default"]));
    });

    it("leaves the links with an installed .deb, also one installed later", async () => {
        await handler().register(false);
        installDeb();

        await expect(handler().register(true)).resolves.toBe("deb");
        expect(existsSync(entryFile())).toBe(false);
        expect(chosen).toBe("neore.desktop");
    });

    it("stays off once switched off, until the person asks", async () => {
        await handler().register(false);

        expect(handler().remove()).toBe("off");
        expect(existsSync(entryFile())).toBe(false);
        await expect(handler().register(false)).resolves.toBe("off");
        expect(existsSync(entryFile())).toBe(false);

        await expect(handler().register(true)).resolves.toBe("ours");
        await expect(handler().register(false)).resolves.toBe("ours");
    });

    it("writes nothing on a computer without the xdg tools", async () => {
        run.mockRejectedValueOnce(new Error("spawn xdg-mime ENOENT"));

        await expect(handler().register(false)).rejects.toThrow("ENOENT");
        expect(existsSync(entryFile())).toBe(false);
    });
});
