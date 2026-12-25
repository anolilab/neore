/**
 * The browsers on this computer whose cookies one site can be copied from, found by their data folders. Nothing in a folder is read
 * here beyond the names of its profiles.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Where a Chromium browser keeps the password its cookies are encrypted with, by operating system. */
interface SafeStorage {
    /** The `application` of its entry in the Linux secret service. */
    linux: string;
    /** The account and service of its item in the macOS keychain. */
    mac: { account: string; service: string };
}

export type CookieSource = { file: string; id: string; label: string } & ({ kind: "chromium"; storage: SafeStorage } | { kind: "firefox" });

interface ChromiumBrowser {
    folder: { darwin: string; linux: string };
    name: string;
    storage: SafeStorage;
}

const storage = (name: string, linux: string): SafeStorage => {
    return { linux, mac: { account: name, service: `${name} Safe Storage` } };
};

const CHROMIUM: ReadonlyArray<ChromiumBrowser> = [
    { folder: { darwin: "Google/Chrome", linux: "google-chrome" }, name: "Google Chrome", storage: storage("Chrome", "chrome") },
    { folder: { darwin: "Chromium", linux: "chromium" }, name: "Chromium", storage: storage("Chromium", "chromium") },
    { folder: { darwin: "BraveSoftware/Brave-Browser", linux: "BraveSoftware/Brave-Browser" }, name: "Brave", storage: storage("Brave", "brave") },
    { folder: { darwin: "Microsoft Edge", linux: "microsoft-edge" }, name: "Microsoft Edge", storage: storage("Microsoft Edge", "microsoft-edge") },
    { folder: { darwin: "Vivaldi", linux: "vivaldi" }, name: "Vivaldi", storage: storage("Vivaldi", "vivaldi") },
    { folder: { darwin: "Arc/User Data", linux: "arc" }, name: "Arc", storage: storage("Arc", "arc") },
];

const PROFILE_FOLDER = /^(?:Default|Profile \d{1,3})$/u;
const INI_LINE = /^(\w+)=(.*)$/u;

export interface SourceFiles {
    home: string;
    platform: NodeJS.Platform;
}

const chromiumRoot = (browser: ChromiumBrowser, { home, platform }: SourceFiles): string | undefined => {
    if (platform === "darwin") {
        return path.join(home, "Library", "Application Support", browser.folder.darwin);
    }

    // Windows locks a Chromium browser's cookies to that browser's own program, so there is nothing another one could read.
    return platform === "linux" ? path.join(home, ".config", browser.folder.linux) : undefined;
};

const firefoxRoot = ({ home, platform }: SourceFiles): string => {
    switch (platform) {
        case "darwin": {
            return path.join(home, "Library", "Application Support", "Firefox");
        }
        case "win32": {
            return path.join(home, "AppData", "Roaming", "Mozilla", "Firefox");
        }
        default: {
            return path.join(home, ".mozilla", "firefox");
        }
    }
};

const profilesIn = (root: string): string[] => {
    try {
        return readdirSync(root)
            .filter((name) => PROFILE_FOLDER.test(name))
            .toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }));
    } catch {
        return [];
    }
};

const chromiumSources = (browser: ChromiumBrowser, files: SourceFiles): CookieSource[] => {
    const root = chromiumRoot(browser, files);

    return (root === undefined ? [] : profilesIn(root)).flatMap((profile) => {
        // Newer versions keep it in `Network`.
        const file = [path.join(root ?? "", profile, "Network", "Cookies"), path.join(root ?? "", profile, "Cookies")].find((candidate) =>
            existsSync(candidate),
        );

        return file === undefined
            ? []
            : [{ file, id: `${browser.name}/${profile}`, kind: "chromium" as const, label: `${browser.name} (${profile})`, storage: browser.storage }];
    });
};

/** The profiles of `profiles.ini`: a name and a folder, which is absolute only when the file says so. */
const firefoxSources = (files: SourceFiles): CookieSource[] => {
    const root = firefoxRoot(files);
    let ini: string;

    try {
        ini = readFileSync(path.join(root, "profiles.ini"), "utf8");
    } catch {
        return [];
    }

    return ini
        .split("[")
        .filter((section) => section.startsWith("Profile"))
        .flatMap((section) => {
            const values = new Map(
                section.split("\n").flatMap((line) => {
                    const match = INI_LINE.exec(line.trim());

                    return match === null ? [] : [[match[1], match[2]] as const];
                }),
            );
            const [folder, name] = [values.get("Path"), values.get("Name")];

            if (folder === undefined || name === undefined) {
                return [];
            }

            const file = path.join(values.get("IsRelative") === "0" ? folder : path.join(root, folder), "cookies.sqlite");

            return existsSync(file) ? [{ file, id: `Firefox/${name}`, kind: "firefox" as const, label: `Firefox (${name})` }] : [];
        });
};

export const cookieSources = (files: SourceFiles): CookieSource[] => [
    ...CHROMIUM.flatMap((browser) => chromiumSources(browser, files)),
    ...firefoxSources(files),
];
