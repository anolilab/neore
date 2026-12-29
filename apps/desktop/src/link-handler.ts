/**
 * Who opens `neore://` links on Linux when the app runs as an AppImage. A .deb registers itself as it is installed; nothing installs an AppImage, so
 * a sign-in in the browser had no way back to the app. The app registers itself, for this person alone: a desktop entry in their own data folder
 * that starts the AppImage, made the default with `xdg-mime`. It never takes the links from a .deb or from another program the person chose, unless they
 * ask for it in the menu. Switched off there, it gives them back to the program it took them from.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { writeFileAtomicSync } from "./atomic-file";
import { SCHEME } from "./site";

const LINK_TYPE = `x-scheme-handler/${SCHEME}`;
/** Not the .deb's name (`neore.desktop`): an entry of that name here would hide it. */
const ENTRY = "neore-appimage.desktop";
const DEB_ENTRY = "neore.desktop";

/** The person switched it off, while this file is there. */
export const LINKS_OFF_FILE = "links-off";

/** A path that ends the line, or that has a `%`: GLib does not find such a program, doubled or not. */
const UNUSABLE = /[\p{Cc}%]/u;
const PLAIN = /^[\w./+,@:-]+$/u;

/** In our entry: the program the links were taken from. */
const PREVIOUS = /^X-Neore-Previous=(.+)$/mu;
const DEFAULTS = /^\[Default Applications\]\s*$([^[]*)/mu;
const LINK_DEFAULT = new RegExp(String.raw`^${LINK_TYPE}\s*=\s*([^;\s]+)`, "mu");

/** How `xdg-mime` ends when it finds nothing on KDE Plasma 5 and LXQt. Elsewhere it prints nothing and ends well. */
const NOTHING_FOUND = 4;

export interface LinkHandlerOptions {
    /** The AppImage itself, not the folder it is mounted in, which is another one each time. */
    appImage: string;
    env: NodeJS.ProcessEnv;
    home: string;
    /** Where it says why it changed nothing. */
    log?: (message: string) => void;
    /** Runs a program and answers what it printed. Rejects when it is missing or fails. */
    run: (program: string, args: string[]) => Promise<string>;
    /** Where the person's choice is kept. */
    userData: string;
}

/** `ours`: links open this app. `other`: another program has them. `deb`: the installed app has them. `unusable`: the AppImage's path cannot be in an entry. */
export type LinkState = "deb" | "off" | "other" | "ours" | "unusable";

/** Whether a click on the menu item can change who has the links: not before the first answer, not while a .deb has them, not for a path no entry can hold. */
export const canChooseLinks = (state: LinkState | undefined): boolean => state !== undefined && state !== "deb" && state !== "unusable";

/**
 * What starts `appImage` in an entry. Inside quotes four characters need a backslash, and the value is then a string, in which each backslash is doubled
 * again. A plain path has no quotes: the `xdg-open` of a system without a desktop of its own takes them for a part of the name.
 */
const programOf = (appImage: string): string =>
    PLAIN.test(appImage) ? appImage : `"${appImage.replaceAll(/["$\\`]/gu, String.raw`\$&`).replaceAll("\\", String.raw`\\`)}"`;

/** The desktop entry that starts `appImage` with a link, or undefined for a path no entry can hold. `previous` had the links before. */
export const desktopEntry = (appImage: string, previous?: string): string | undefined => {
    if (UNUSABLE.test(appImage)) {
        return undefined;
    }

    return [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Neore",
        // An entry whose file is gone counts as not there, so a deleted AppImage keeps no links.
        `TryExec=${appImage.replaceAll("\\", String.raw`\\`)}`,
        `Exec=${programOf(appImage)} %u`,
        "NoDisplay=true",
        "Terminal=false",
        `MimeType=${LINK_TYPE};`,
        ...previous === undefined ? [] : [`X-Neore-Previous=${previous}`],
        "",
    ].join("\n");
};

const read = (file: string): string | undefined => {
    try {
        return readFileSync(file, "utf8");
    } catch {
        return undefined;
    }
};

export const createLinkHandler = ({ appImage, env, home, log, run, userData }: LinkHandlerOptions) => {
    const folderOf = (value: string | undefined, usual: string): string => (value !== undefined && path.isAbsolute(value) ? value : path.join(home, usual));
    const configHome = folderOf(env.XDG_CONFIG_HOME, ".config");
    const dataHome = folderOf(env.XDG_DATA_HOME, ".local/share");
    const systemFolders = (env.XDG_DATA_DIRS ?? "/usr/local/share:/usr/share").split(":");
    // Electron names another desktop to itself, and keeps the person's in the first one.
    const desktops = (env.ORIGINAL_XDG_CURRENT_DESKTOP ?? env.XDG_CURRENT_DESKTOP ?? "").toLowerCase().split(":").filter((name) => name !== "");
    const file = path.join(dataHome, "applications", ENTRY);
    const offFile = path.join(userData, LINKS_OFF_FILE);

    const isInstalled = (entry: string, folders: string[]): boolean =>
        entry !== "" && folders.some((folder) => path.isAbsolute(folder) && existsSync(path.join(folder, "applications", entry)));

    /**
     * The program the person's own settings name, or an empty text. The system goes by these. `xdg-mime query` does not say whether that is us: it passes over
     * a program that was moved or whose path needs quotes, and it finds an entry that was never made the default.
     */
    const storedDefault = (): string => {
        const lists = [...desktops.map((name) => `${name}-mimeapps.list`), "mimeapps.list"].map((name) => read(path.join(configHome, name)) ?? "");

        return lists.map((list) => LINK_DEFAULT.exec(DEFAULTS.exec(list)?.[1] ?? "")?.[1] ?? "").find((entry) => entry !== "") ?? "";
    };

    /** The entry the system finds for the links, or an empty text. */
    const findEntry = async (): Promise<string> => {
        try {
            const printed = await run("xdg-mime", ["query", "default", LINK_TYPE]);

            return printed.trim();
        } catch (error) {
            if ((error as { code?: unknown }).code === NOTHING_FOUND) {
                return "";
            }

            throw error;
        }
    };

    /** Whether another program has the links: one that `stored` names, or else one the system finds. */
    const isTaken = async (stored: string): Promise<boolean> => {
        const found = await findEntry();

        return isInstalled(stored, [dataHome, ...systemFolders]) || (found !== "" && found !== ENTRY);
    };

    const recordedPrevious = (): string | undefined => PREVIOUS.exec(read(file) ?? "")?.[1];

    /** `isAsked`: the person asked for it now, which is stronger than what they chose before. */
    const register = async (isAsked: boolean): Promise<LinkState> => {
        const stored = storedDefault();

        if (isInstalled(DEB_ENTRY, systemFolders)) {
            // Installed after this app had the links.
            if (stored === ENTRY) {
                await run("xdg-mime", ["default", DEB_ENTRY, LINK_TYPE]);
            }

            rmSync(file, { force: true });

            return "deb";
        }

        if (isAsked) {
            rmSync(offFile, { force: true });
        } else if (existsSync(offFile)) {
            return "off";
        }

        // Not "other": no click can ever take the links, so the menu item is off.
        if (desktopEntry(appImage) === undefined) {
            log?.(`${LINK_TYPE} links are not registered: the AppImage's path has a % or a control character, which no desktop entry can start`);

            return "unusable";
        }

        // Asked for in any case: without the xdg tools this fails before anything is written.
        const hasOther = stored !== ENTRY && await isTaken(stored);

        if (hasOther && !isAsked) {
            return "other";
        }

        const entry = desktopEntry(appImage, stored === ENTRY ? recordedPrevious() : stored || undefined);

        // Written again when the AppImage was moved or renamed.
        if (entry !== undefined && read(file) !== entry) {
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileAtomicSync(file, entry);
        }

        if (stored !== ENTRY) {
            await run("xdg-mime", ["default", ENTRY, LINK_TYPE]);

            // It ends well also when it could not write.
            if (storedDefault() !== ENTRY) {
                throw new Error("xdg-mime did not keep the new default");
            }
        }

        return "ours";
    };

    return {
        /** The updater gave the AppImage another name, as the app quits: until the next start only the entry can say so. */
        moved: (to: string): void => {
            const entry = desktopEntry(to, recordedPrevious());

            if (entry !== undefined && existsSync(file) && storedDefault() === ENTRY) {
                writeFileAtomicSync(file, entry);
            }
        },
        register,
        /** Gives the links up until the person asks again, to the program that had them. A default that names a missing entry counts for nothing. */
        remove: async (): Promise<LinkState> => {
            const previous = recordedPrevious();

            if (previous !== undefined && storedDefault() === ENTRY) {
                await run("xdg-mime", ["default", previous, LINK_TYPE]);
            }

            writeFileAtomicSync(offFile, "");
            rmSync(file, { force: true });

            return "off";
        },
    };
};
