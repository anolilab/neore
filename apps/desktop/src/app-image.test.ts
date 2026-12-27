import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { leaveAppImage } from "./app-image";

const FILE = "/home/me/Neore 1.0.0.AppImage";

// Only Linux has AppImages, and their paths and lists are POSIX ones.
describe.skipIf(process.platform === "win32")("leaveAppImage", () => {
    const mount = mkdtempSync(path.join(tmpdir(), ".mount_neore-"));
    const execPath = path.join(realpathSync(mount), "neore");

    afterAll(() => {
        rmSync(mount, { force: true, recursive: true });
    });

    /** What the runtime and the launcher (`AppRun`) make of what the person has. */
    const inAppImage = ({ GSETTINGS_SCHEMA_DIR: schemas, LD_LIBRARY_PATH: libraries, PATH: programs, XDG_DATA_DIRS: data, ...rest }: Record<string, string> = {}): NodeJS.ProcessEnv => {
        const after = (list: string | undefined): string => (list === undefined ? "" : `:${list}`);

        return {
            ...rest,
            APPDIR: mount,
            APPIMAGE: FILE,
            ARGV0: "./Neore.AppImage",
            GSETTINGS_SCHEMA_DIR: `${mount}/usr/share/glib-2.0/schemas${after(schemas)}`,
            LD_LIBRARY_PATH: `${mount}/usr/lib${after(libraries)}`,
            OWD: "/home/me",
            PATH: `${mount}:${mount}/usr/sbin${after(programs)}`,
            XDG_DATA_DIRS: `${mount}/usr/share/${after(data)}:/usr/share/gnome:/usr/local/share/:/usr/share/`,
        };
    };

    it("gives the person's own values back and answers the AppImage's file", () => {
        const own = { GSETTINGS_SCHEMA_DIR: "/opt/schemas", HOME: "/home/me", LD_LIBRARY_PATH: "/opt/lib", PATH: "/home/me/bin::/usr/bin", XDG_DATA_DIRS: "/opt/share:/usr/share/" };
        const env = inAppImage(own);

        expect(leaveAppImage(env, execPath)).toBe(FILE);
        // The updater still needs it.
        expect(env).toEqual({ ...own, APPIMAGE: FILE });
    });

    it("leaves nothing where the person had nothing", () => {
        const env = inAppImage({ PATH: "/usr/bin" });

        leaveAppImage(env, execPath);

        expect(env).toEqual({ APPIMAGE: FILE, PATH: "/usr/bin" });
    });

    it("changes nothing in an app that is not this AppImage, though it was started from another one's terminal", () => {
        const env = inAppImage({ PATH: "/usr/bin" });
        const before = { ...env };

        expect(leaveAppImage(env, "/opt/Neore/neore")).toBeUndefined();
        expect(env).toEqual(before);
        expect(leaveAppImage({ ...env, APPDIR: "/run/mount_gone" }, "/opt/Neore/neore")).toBeUndefined();
        expect(leaveAppImage({ PATH: "/usr/bin" }, "/opt/Neore/neore")).toBeUndefined();
    });
});
