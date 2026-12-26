/**
 * What running as an AppImage does to the app's environment. The AppImage runtime names its file, its mount folder and the folder it was started in,
 * and the launcher inside it puts the mount folder in front of four search lists. All of that is for the app alone: a program that inherits it
 * loads the app's libraries, finds the app's files first, or takes the app's file for its own (an updater then replaces it).
 */
import { realpathSync } from "node:fs";

/** The lists the launcher puts its folder in front of. */
const LISTS = ["GSETTINGS_SCHEMA_DIR", "LD_LIBRARY_PATH", "PATH", "XDG_DATA_DIRS"] as const;
/** What the runtime sets, but for `APPIMAGE`. */
const OWN = ["APPDIR", "ARGV0", "OWD"] as const;
/** The launcher also ends `XDG_DATA_DIRS` with this, whatever the person had. */
const ADDED_DATA_DIRS = ":/usr/share/gnome:/usr/local/share/:/usr/share/";

/** Whether the app runs from the AppImage `env` names. It can also name another one, in whose terminal the app was started. */
const runsFrom = (mount: string, execPath: string): boolean => {
    try {
        return execPath.startsWith(`${realpathSync(mount)}/`);
    } catch {
        return false;
    }
};

/**
 * Gives `env` back what the person had, when the app runs as an AppImage, and answers the AppImage's file. Done once, on the process's own environment,
 * so everything the app starts later is covered; the app itself has loaded its libraries by then. `APPIMAGE` alone stays, because the
 * updater finds the file to replace by it: what starts a program for the person leaves that out itself.
 */
export const leaveAppImage = (env: NodeJS.ProcessEnv, execPath: string): string | undefined => {
    const { APPDIR: mount, APPIMAGE: file } = env;

    if (mount === undefined || file === undefined || !runsFrom(mount, execPath)) {
        return undefined;
    }

    for (const name of LISTS) {
        const entries = (env[name] ?? "").split(":");
        const kept = entries.filter((entry) => entry !== mount && !entry.startsWith(`${mount}/`));
        let list = kept.join(":");

        if (name === "XDG_DATA_DIRS" && kept.length < entries.length && `:${list}`.endsWith(ADDED_DATA_DIRS)) {
            list = `:${list}`.slice(1, -ADDED_DATA_DIRS.length);
        }

        if (list === "") {
            Reflect.deleteProperty(env, name);
        } else {
            Object.assign(env, { [name]: list });
        }
    }

    for (const name of OWN) {
        Reflect.deleteProperty(env, name);
    }

    return file;
};
