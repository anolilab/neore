/**
 * Where the developer tools are. Only at the places their installers put them or the person's own SDK variable names, never by a search
 * of `PATH` or the current folder, and never inside a folder an agent may write in: its commands run in a sandbox, and these tools do
 * not, so a tool it could replace would be its way out.
 */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

export interface ToolPlaces {
    /** Tells which app is in an `.apk`. */
    aapt?: string;
    adb?: string;
    /** AXe, a helper some people have, which can touch an iOS simulator. Neore never installs it. */
    axe?: string;
    emulator?: string;
    /** The developer folder of an Xcode with the simulator platform. */
    xcode?: string;
}

export interface PlaceOptions {
    env: NodeJS.ProcessEnv;
    exists?: (file: string) => boolean;
    home: string;
    platform: NodeJS.Platform;
    realpath?: (file: string) => string;
    /** The folders an agent may write in. */
    shared: string[];
}

/** Apple's own copy. The `simctl` inside Xcode is a script that starts an installer, with a password prompt, when Xcode was updated and not opened yet. */
export const SIMCTL = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/bin/simctl";

const XCODE_LINK = "/var/db/xcode_select_link";

const sdkFolders = ({ env, home, platform }: PlaceOptions): string[] => {
    const named = [env["ANDROID_HOME"], env["ANDROID_SDK_ROOT"]].filter((folder) => folder !== undefined && path.isAbsolute(folder)) as string[];

    if (platform === "darwin") {
        return [
            ...named,
            path.join(home, "Library/Android/sdk"),
            "/opt/homebrew/share/android-commandlinetools",
            "/usr/local/share/android-commandlinetools",
        ];
    }

    if (platform === "win32") {
        const local = env["LOCALAPPDATA"];

        return [...named, ...local !== undefined && path.isAbsolute(local) ? [path.join(local, "Android", "Sdk")] : []];
    }

    return [...named, path.join(home, "Android/Sdk"), "/usr/lib/android-sdk", "/opt/android-sdk"];
};

const xcodeFolders = ({ env }: PlaceOptions): string[] => {
    const named = env["DEVELOPER_DIR"];

    return [...named !== undefined && path.isAbsolute(named) ? [named] : [], XCODE_LINK, "/Applications/Xcode.app/Contents/Developer"];
};

/** Whether a file, or the place a link leads it to, is inside one of the folders. */
export const isShared = (file: string, folders: string[], realpath: (file: string) => string = realpathSync.native): boolean => {
    const resolved = (given: string): string => {
        try {
            return realpath(given);
        } catch {
            return given;
        }
    };

    return folders.some((folder) => isInside(folder, file) || isInside(resolved(folder), resolved(file)));
};

const isInside = (folder: string, file: string): boolean => {
    const relative = path.relative(folder, file);

    // A folder may be called `..sdk`: only `..` itself leads out.
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** The `aapt2` of each version of the build tools in an SDK, newest first. */
const aaptsOf = (sdk: string, suffix: string): string[] => {
    const folder = path.join(sdk, "build-tools");

    try {
        return readdirSync(folder)
            .toSorted((left, right) => right.localeCompare(left, "en", { numeric: true }))
            .map((version) => path.join(folder, version, `aapt2${suffix}`));
    } catch {
        return [];
    }
};

export const findTools = (options: PlaceOptions): ToolPlaces => {
    const exists = options.exists ?? existsSync;
    const realpath = options.realpath ?? realpathSync.native;
    const resolved = (file: string): string | undefined => {
        try {
            return realpath(file);
        } catch {
            return undefined;
        }
    };
    /** The first that is there, by its real path. */
    const first = (files: string[]): string | undefined => {
        for (const file of files) {
            const real = exists(file) ? resolved(file) : undefined;

            // Neither the way there nor the end of it: a link in a shared folder could be turned to another program.
            if (real !== undefined && !isShared(file, options.shared, realpath)) {
                return real;
            }
        }

        return undefined;
    };
    const suffix = options.platform === "win32" ? ".exe" : "";
    const sdks = sdkFolders(options);
    const adb = first(sdks.map((sdk) => path.join(sdk, "platform-tools", `adb${suffix}`)));
    const emulator = first(sdks.map((sdk) => path.join(sdk, "emulator", `emulator${suffix}`)));
    const aapt = first(sdks.flatMap((sdk) => aaptsOf(sdk, suffix)));

    if (options.platform !== "darwin") {
        return { aapt, adb, emulator };
    }

    const platforms = xcodeFolders(options).map((folder) => path.join(folder, "Platforms/iPhoneSimulator.platform"));
    const platform = first(platforms);

    return {
        aapt,
        adb,
        axe: first(["/opt/homebrew/bin/axe", "/usr/local/bin/axe"]),
        emulator,
        xcode: platform === undefined ? undefined : path.dirname(path.dirname(platform)),
    };
};
