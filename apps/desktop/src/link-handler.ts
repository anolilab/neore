/**
 * Who opens `neore://` links on Linux when the app runs as an AppImage. A .deb registers itself as it is installed; nothing installs an AppImage, so
 * a sign-in in the browser had no way back to the app. The app registers itself, for this person alone: a desktop entry in their own data folder
 * that starts the AppImage, made the default with `xdg-mime`. It never takes the links from a .deb or from another program the person chose, unless they
 * ask for it in the menu, and it can be switched off there.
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

/** The desktop entry that starts `appImage` with a link, or undefined for a path no entry can hold. */
export const desktopEntry = (appImage: string): string | undefined => {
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
    const dataHome = env.XDG_DATA_HOME !== undefined && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, ".local", "share");
    const file = path.join(dataHome, "applications", ENTRY);
    const offFile = path.join(userData, LINKS_OFF_FILE);

    const isDebInstalled = (): boolean =>
        (env.XDG_DATA_DIRS ?? "/usr/local/share:/usr/share").split(":").some((folder) => path.isAbsolute(folder) && existsSync(path.join(folder, "applications", DEB_ENTRY)));

    /** The entry the system opens the links with, or an empty text. */
    const chosenEntry = async (): Promise<string> => {
        const printed = await run("xdg-mime", ["query", "default", LINK_TYPE]);

        return printed.trim();
    };

    /** `isAsked`: the person asked for it now, which is stronger than what they chose before. */
    const register = async (isAsked: boolean): Promise<LinkState> => {
        if (isDebInstalled()) {
            rmSync(file, { force: true });

            // Installed after this app had the links.
            if (await chosenEntry() === ENTRY) {
                await run("xdg-mime", ["default", DEB_ENTRY, LINK_TYPE]);
            }

            return "deb";
        }

        if (isAsked) {
            rmSync(offFile, { force: true });
        } else if (existsSync(offFile)) {
            return "off";
        }

        const entry = desktopEntry(appImage);

        // Not "other": no click can ever take the links, so the menu item is off.
        if (entry === undefined) {
            log?.(`${LINK_TYPE} links are not registered: the AppImage's path has a % or a control character, which no desktop entry can start`);

            return "unusable";
        }

        const chosen = await chosenEntry();

        if (chosen !== "" && chosen !== ENTRY && !isAsked) {
            return "other";
        }

        // Written again when the AppImage was moved or renamed.
        if (read(file) !== entry) {
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileAtomicSync(file, entry);
        }

        if (chosen !== ENTRY) {
            await run("xdg-mime", ["default", ENTRY, LINK_TYPE]);
        }

        return "ours";
    };

    return {
        register,
        /** Gives the links up until the person asks again. A default that names a missing entry counts for nothing. */
        remove: (): LinkState => {
            writeFileAtomicSync(offFile, "");
            rmSync(file, { force: true });

            return "off";
        },
    };
};
