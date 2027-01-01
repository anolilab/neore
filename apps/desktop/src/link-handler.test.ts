import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canChooseLinks, createLinkHandler, desktopEntry } from "./link-handler";

const TYPE = "x-scheme-handler/neore";
const OURS = "neore-appimage.desktop";
const CHOSEN = /\[Default Applications\][^[]*\nx-scheme-handler\/neore=(.*)$/mu;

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
    /** What `xdg-mime query default` prints. It passes over a default whose program it cannot start, and may then name another. */
    let found: () => string;

    const settings = (): string => path.join(home, ".config/mimeapps.list");
    const chosen = (): string | undefined => CHOSEN.exec(readFileSync(settings(), "utf8"))?.[1];
    const choose = (name: string): void => {
        writeFileSync(settings(), `[Added Associations]\n${TYPE}=added.desktop;\n\n[Default Applications]\ntext/html=web.desktop\n${TYPE}=${name}\n`);
    };
    /** `xdg-mime`, which keeps the default in the person's `mimeapps.list`. */
    const run = vi.fn(async (_program: string, [verb, name = ""]: string[]) => {
        if (verb === "default") {
            choose(name);
        }

        return verb === "query" ? `${found()}\n` : "";
    });
    const entryFile = (): string => path.join(home, ".local/share/applications", OURS);
    const handler = (appImage = "/home/me/Neore.AppImage") => createLinkHandler({ appImage, env: { XDG_DATA_DIRS: system }, home, run, userData: home });
    const install = (name: string): void => {
        writeFileSync(path.join(system, "applications", name), "");
    };

    beforeEach(() => {
        home = mkdtempSync(path.join(tmpdir(), "neore-links-"));
        system = path.join(home, "usr-share");
        mkdirSync(path.join(system, "applications"), { recursive: true });
        mkdirSync(path.join(home, ".config"));
        found = () => "";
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
        expect(run).not.toHaveBeenCalled();
    });

    it("registers where xdg-mime fails because nothing opens the links, as on KDE Plasma 5", async () => {
        found = () => {
            throw Object.assign(new Error("Command failed: xdg-mime"), { code: 4 });
        };

        await expect(handler().register(false)).resolves.toBe("ours");
        expect(chosen()).toBe(OURS);
    });

    it("finishes a registration that stopped before the default was set", async () => {
        run.mockImplementationOnce(async () => "").mockRejectedValueOnce(new Error("timed out"));
        await expect(handler().register(false)).rejects.toThrow("timed out");

        // `xdg-mime` finds the entry by itself, which does not make it the default.
        found = () => OURS;
        await expect(handler().register(false)).resolves.toBe("ours");
        expect(chosen()).toBe(OURS);
    });

    it("does not say it has the links when the default was not kept", async () => {
        run.mockImplementationOnce(async () => "").mockImplementationOnce(async () => "");

        await expect(handler().register(false)).rejects.toThrow("did not keep");
    });

    it("follows an AppImage that was moved, though xdg-mime then names another program", async () => {
        await handler().register(false);
        found = () => "other.desktop";

        await expect(handler("/opt/Neore.AppImage").register(false)).resolves.toBe("ours");
        expect(readFileSync(entryFile(), "utf8")).toBe(desktopEntry("/opt/Neore.AppImage"));
    });

    it("follows the updater's new name for the file, but only while it has the links", async () => {
        await handler().register(false);
        handler().moved("/home/me/Neore-2.0.0.AppImage");
        expect(readFileSync(entryFile(), "utf8")).toBe(desktopEntry("/home/me/Neore-2.0.0.AppImage"));

        await handler().remove();
        handler().moved("/home/me/Neore-3.0.0.AppImage");
        expect(existsSync(entryFile())).toBe(false);
    });

    it("leaves the links with a program the person chose until they ask for them, and gives them back", async () => {
        choose("other.desktop;");
        install("other.desktop");

        await expect(handler().register(false)).resolves.toBe("other");
        expect(existsSync(entryFile())).toBe(false);
        expect(chosen()).toBe("other.desktop;");

        await expect(handler().register(true)).resolves.toBe("ours");
        expect(chosen()).toBe(OURS);

        // Also after a start from another place.
        await handler("/opt/Neore.AppImage").register(false);
        await expect(handler().remove()).resolves.toBe("off");
        expect(chosen()).toBe("other.desktop");
    });

    it("leaves the links with a program only the system names", async () => {
        found = () => "other.desktop";

        await expect(handler().register(false)).resolves.toBe("other");
        expect(existsSync(settings())).toBe(false);
    });

    it("goes by the settings of the desktop the person uses", async () => {
        writeFileSync(path.join(home, ".config/gnome-mimeapps.list"), `[Default Applications]\n${TYPE}=other.desktop\n`);
        install("other.desktop");

        const env = { ORIGINAL_XDG_CURRENT_DESKTOP: "ubuntu:GNOME", XDG_CURRENT_DESKTOP: "Unity", XDG_DATA_DIRS: system };
        const onGnome = createLinkHandler({ appImage: "/home/me/Neore.AppImage", env, home, run, userData: home });

        await expect(onGnome.register(false)).resolves.toBe("other");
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
        install("neore.desktop");

        await expect(handler().register(true)).resolves.toBe("deb");
        expect(existsSync(entryFile())).toBe(false);
        expect(chosen()).toBe("neore.desktop");
    });

    it("stays off once switched off, until the person asks", async () => {
        await handler().register(false);

        await expect(handler().remove()).resolves.toBe("off");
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
