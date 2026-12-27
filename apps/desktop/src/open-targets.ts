/**
 * What a thread's folder can be opened with: the file manager and a FIXED table of editors. The page sends an id from this table
 * and nothing else; the shell finds the launcher and builds the arguments.
 *
 * Every row below names a launcher the editor's own documentation or repository gives:
 * - VS Code: `code <folder>` (code.visualstudio.com/docs/editor/command-line); on macOS its launcher inside the app bundle,
 *   `Visual Studio Code.app/Contents/Resources/app/bin/code` (code.visualstudio.com/docs/setup/mac).
 * - Zed: `zed <folder>` on Linux (zed.dev/docs/getting-started); on macOS the bundle id `dev.zed.Zed` of the stable build
 *   (`crates/zed/Cargo.toml` in the Zed repository), opened with `open -b`.
 * Not listed, because nothing citable gives a launcher the shell can start without a shell: VS Code on Windows (its documented
 * launcher is the `code.cmd` shim, which Node refuses to spawn, and `Code.exe` is not documented), Zed on Windows, and any
 * other editor. None of these launchers is documented to honour `--`, so none gets it; the resolver refuses a folder whose
 * first character is `-` instead (`open-folder.ts#resolveFolder`).
 *
 * A folder on an SSH server is opened by the editor's own remote mode, and only where its documentation gives the flags:
 * - VS Code: `code --remote ssh-remote+<ssh host> <absolute path on the server>` (code.visualstudio.com/docs/editor/command-line).
 *   Its page does not say whether `--` is honoured and does not document `--folder-uri`, so neither is used.
 * Zed is NOT offered for a server: its documented form is `zed ssh://[<user>@]<host>[:<port>]/<path>` (zed.dev/docs/remote-development),
 * and nothing there says an ssh-config alias works as the host. Add it only after that is tried on a real server.
 * The remote launch has not been run against a real server; it follows the documentation only.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { writeFileAtomicSync } from "./atomic-file";
import { readSshAlias } from "./device/validate.js";

/** The shell's own file manager, opened with `shell.openPath`. */
export const FILES_TARGET = "files";

/** An entry the page may offer: an id and a label, never a command. */
export interface OpenTarget {
    id: string;
    label: string;
}

interface EditorDefinition {
    /** macOS: the app's bundle id, opened with `open -b`, and where its app bundle may be (under the home folder when it starts with `~`). */
    darwinBundle?: { apps: string[]; bundleId: string };
    /** macOS: the editor's own launcher inside its app bundle; the first one that exists is started with the folder. */
    darwinLaunchers?: string[];
    id: string;
    label: string;
    /** Linux: the editor's own launcher binary, looked up in the search folders. */
    linuxLaunchers?: string[];
    /** Whether the editor has a documented way to open a folder on an SSH server (see the header). Only VS Code does. */
    remote?: true;
}

/** Add an editor only with a launcher its documentation names; an editor that cannot be justified stays out (see the header). */
const EDITORS: ReadonlyArray<EditorDefinition> = [
    {
        darwinLaunchers: ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"],
        id: "vscode",
        label: "Visual Studio Code",
        linuxLaunchers: ["code"],
        remote: true,
    },
    {
        darwinBundle: { apps: ["/Applications/Zed.app", "~/Applications/Zed.app"], bundleId: "dev.zed.Zed" },
        id: "zed",
        label: "Zed",
        linuxLaunchers: ["zed"],
    },
];

/** Where the shell looks: the OS, the user's folders and the disk. Injected, so a test needs none of them. */
export interface OpenEnvironment {
    exists: (candidate: string) => boolean;
    home: string;
    /** The folders of `PATH`. */
    pathDirs: ReadonlyArray<string>;
    platform: NodeJS.Platform;
}

export const nodeEnvironment = (home: string): OpenEnvironment => {
    return {
        exists: (candidate) => existsSync(candidate),
        home,
        pathDirs: (process.env.PATH ?? "").split(path.delimiter).filter((entry) => entry !== ""),
        platform: process.platform,
    };
};

/** A program and the arguments that come before the folder. The folder is always the last argument. */
interface Launcher {
    command: string;
    leading: string[];
}

const OPEN_COMMAND = "/usr/bin/open";

// The macOS and Linux rows only run for those platforms, so their paths join the POSIX way whatever OS runs the code (a test on Windows included).
const withHome = (entry: string, env: OpenEnvironment): string => (entry.startsWith("~/") ? path.posix.join(env.home, entry.slice(2)) : entry);

const firstExisting = (candidates: ReadonlyArray<string>, env: OpenEnvironment): string | undefined => candidates.find((candidate) => env.exists(candidate));

const linuxFolders = (env: OpenEnvironment): string[] => [...env.pathDirs, path.posix.join(env.home, ".local", "bin"), "/usr/local/bin", "/usr/bin", "/snap/bin"];

const findOnDarwin = (editor: EditorDefinition, env: OpenEnvironment): Launcher | undefined => {
    const launcher = firstExisting(editor.darwinLaunchers ?? [], env);

    if (launcher !== undefined) {
        return { command: launcher, leading: [] };
    }

    const bundle = editor.darwinBundle;

    return bundle !== undefined && firstExisting(bundle.apps.map((app) => withHome(app, env)), env) !== undefined
        ? { command: OPEN_COMMAND, leading: ["-b", bundle.bundleId] }
        : undefined;
};

const findOnLinux = (editor: EditorDefinition, env: OpenEnvironment): Launcher | undefined => {
    const candidates = linuxFolders(env).flatMap((folder) => (editor.linuxLaunchers ?? []).map((name) => path.posix.join(folder, name)));
    const command = firstExisting(candidates, env);

    return command === undefined ? undefined : { command, leading: [] };
};

/** The launcher of an editor on this computer, or `undefined` when it is not installed here (or this OS has no row for it). */
const findLauncher = (editor: EditorDefinition, env: OpenEnvironment): Launcher | undefined => {
    switch (env.platform) {
        case "darwin": {
            return findOnDarwin(editor, env);
        }
        case "linux": {
            return findOnLinux(editor, env);
        }
        default: {
            return undefined;
        }
    }
};

export const isTargetId = (id: string): boolean => id === FILES_TARGET || EDITORS.some((editor) => editor.id === id);

/** Starts a program with an args array and no shell; answers whether it started. */
export type OpenSpawner = (command: string, args: ReadonlyArray<string>) => Promise<boolean>;

/** Detached, no shell, no inherited streams: the editor outlives Neore and never reads its terminal. */
export const nodeSpawner: OpenSpawner = (command, args) =>
    new Promise((resolve) => {
        // An editor that finds an `APPIMAGE` takes it for its own.
        const child = spawn(command, [...args], { detached: true, env: { ...process.env, APPIMAGE: undefined }, shell: false, stdio: "ignore" });

        child.once("error", () => resolve(false));
        child.once("spawn", () => {
            child.unref();
            resolve(true);
        });
    });

/** How long `xdg-open` is waited for: some file managers keep it running while they stay open, which counts as opened. */
const XDG_OPEN_PATIENCE_MS = 3000;

/** `opened`: it exited with 0, or was still running after the wait. `failed`: it exited with another code. `missing`: it could not be started. */
export type XdgOpenResult = "failed" | "missing" | "opened";

/** Opens a path or address with `xdg-open` and answers how it went. */
export type XdgOpener = (target: string) => Promise<XdgOpenResult>;

/**
 * Starts `xdg-open` for the person, without `APPIMAGE` (see `nodeSpawner`) and detached from the app's lifetime, and waits for its exit: 2 is a path that is not there,
 * 3 a missing tool, 4 an action that failed, which `shell.openPath` and `shell.openExternal` report and a plain spawn does not. `command` and `patience` are for tests.
 */
export const xdgOpen = (target: string, command = "xdg-open", patience = XDG_OPEN_PATIENCE_MS): Promise<XdgOpenResult> =>
    new Promise((resolve) => {
        // The person's own `xdg-open`, found on their PATH like the editors are.
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        const child = spawn(command, [target], { detached: true, env: { ...process.env, APPIMAGE: undefined }, shell: false, stdio: "ignore" });
        const timer = setTimeout(() => {
            child.unref();
            resolve("opened");
        }, patience);

        child.once("error", () => {
            clearTimeout(timer);
            resolve("missing");
        });
        child.once("exit", (code) => {
            clearTimeout(timer);
            resolve(code === 0 ? "opened" : "failed");
        });
    });

/** Whether Electron's own start of the file manager or browser would pass on the AppImage's file: on Linux, in an AppImage. */
const viaXdgOpen = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean => platform === "linux" && env.APPIMAGE !== undefined;

/**
 * Opens `folder` in the file manager the way `shell.openPath` does, and answers its error text or an empty string. In an AppImage on Linux that is `xdg-open`,
 * which leaves `APPIMAGE` out: the file manager or browser it finds would take the app's file for its own.
 */
export const openFolderPath = async (
    folder: string,
    openPath: (folder: string) => Promise<string>,
    opener: XdgOpener = xdgOpen,
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): Promise<string> => {
    if (!viaXdgOpen(env, platform)) {
        return await openPath(folder);
    }

    const result = await opener(folder);

    if (result === "missing") {
        return await openPath(folder);
    }

    return result === "opened" ? "" : "xdg-open did not open it";
};

/** Shows `folder` in the file manager, as `showItemInFolder` does; see [`openFolderPath`]. */
export const revealFolder = async (
    folder: string,
    showItemInFolder: (folder: string) => void,
    opener: XdgOpener = xdgOpen,
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): Promise<void> => {
    if (!viaXdgOpen(env, platform) || (await opener(folder)) === "missing") {
        showItemInFolder(folder);
    }
};

/** The schemes handed to `xdg-open`: what the callers open in a browser or a mail app. */
const XDG_OPEN_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/**
 * Opens an address in the system's browser or mail app the way `shell.openExternal` does, and throws when it did not open. In an AppImage on Linux an
 * `http:`, `https:` or `mailto:` address goes to `xdg-open`, which leaves `APPIMAGE` out, as the parsed address in one argument and never through a shell:
 * the text the caller checked can differ from what `xdg-open` reads (it takes a line that starts with `file:` for a path). A backslash left in a query,
 * a fragment or a `mailto:` is written `%5C`, since the `echo` of some shells turns `\n` into a line. Anything else, and a missing `xdg-open`, is
 * Electron's own.
 */
export const openAddress = async (
    url: string,
    openExternal: (url: string) => Promise<void>,
    opener: XdgOpener = xdgOpen,
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
): Promise<void> => {
    const parsed = viaXdgOpen(env, platform) ? URL.parse(url) : null;
    const result = parsed !== null && XDG_OPEN_SCHEMES.has(parsed.protocol) ? await opener(parsed.href.replaceAll("\\", "%5C")) : "missing";

    if (result === "missing") {
        await openExternal(url);
    } else if (result === "failed") {
        throw new Error("xdg-open did not open it");
    }
};

/** The last pick: an id from the table, or `undefined`. */
export const readLastTarget = (file: string): string | undefined => {
    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as { last?: unknown };

        return typeof parsed.last === "string" && isTargetId(parsed.last) ? parsed.last : undefined;
    } catch {
        return undefined;
    }
};

/** Keeps the pick as an id and nothing else. A failed write only loses the ordering. */
export const rememberTarget = (file: string, id: string): void => {
    try {
        writeFileAtomicSync(file, JSON.stringify({ last: id }));
    } catch {
        // The ordering is a convenience.
    }
};

/** Moves the last pick to the front, when it is one of the targets. */
const lastPickFirst = (targets: OpenTarget[], pickFile: string): OpenTarget[] => {
    const last = readLastTarget(pickFile);
    const first = targets.find((target) => target.id === last);

    return first === undefined ? targets : [first, ...targets.filter((target) => target !== first)];
};

/** The file manager and the editors found here, the last pick first. Ids and labels only. */
export const listTargets = async (env: OpenEnvironment, pickFile: string): Promise<OpenTarget[]> =>
    lastPickFirst(
        [
            { id: FILES_TARGET, label: "File manager" },
            ...EDITORS.filter((editor) => findLauncher(editor, env) !== undefined).map((editor) => {
                return { id: editor.id, label: editor.label };
            }),
        ],
        pickFile,
    );

/** Whether `id` names an editor with a remote row. The file manager and every other editor are not offered for a server. */
export const isRemoteEditor = (id: string): boolean => EDITORS.some((editor) => editor.id === id && editor.remote === true);

/** What a server's folder can be opened with: the installed editors that have a remote row, never the file manager, the last pick first. */
export const listRemoteTargets = (env: OpenEnvironment, pickFile: string): OpenTarget[] =>
    lastPickFirst(
        EDITORS.filter((editor) => editor.remote === true && findLauncher(editor, env) !== undefined).map((editor) => {
            return { id: editor.id, label: editor.label };
        }),
        pickFile,
    );

/** An ssh host the shell may hand an editor: it passes the alias check of the device window and cannot be read as an option. */
export const usableRemoteAlias = (alias: string): boolean => {
    if (alias.startsWith("-")) {
        return false;
    }

    try {
        readSshAlias(alias);

        return true;
    } catch {
        return false;
    }
};

/** A path on the server: absolute POSIX whatever this OS is, no NUL, nothing a launcher could read as an option. */
export const usableServerPath = (serverPath: string): boolean => serverPath.startsWith("/") && !serverPath.includes("\0");

/**
 * The arguments that open `serverPath` on the ssh host `alias` in VS Code's remote mode, or `undefined` for an alias or path that is
 * not usable. The alias sits inside the `ssh-remote+` element, so it is never an argument of its own, and the path is the last element.
 * No trust flag is passed: the editor's own workspace-trust prompt stays on.
 */
export const remoteArguments = (alias: string, serverPath: string): string[] | undefined =>
    usableRemoteAlias(alias) && usableServerPath(serverPath) ? ["--remote", `ssh-remote+${alias}`, serverPath] : undefined;

/** `missing`: the editor is not installed here (found again now, not trusted from an earlier list). `failed`: it did not start. */
export const launchEditor = async (request: {
    editorId: string;
    env: OpenEnvironment;
    folder: string;
    spawner: OpenSpawner;
}): Promise<"failed" | "missing" | "ok"> => {
    const editor = EDITORS.find((candidate) => candidate.id === request.editorId);
    const launcher = editor === undefined ? undefined : findLauncher(editor, request.env);

    if (launcher === undefined) {
        return "missing";
    }

    // No launcher here is documented to honour `--`, so a folder that starts with `-` is never passed.
    if (request.folder.startsWith("-")) {
        return "failed";
    }

    return (await request.spawner(launcher.command, [...launcher.leading, request.folder])) ? "ok" : "failed";
};

/** Starts an editor's remote mode for a folder on an ssh host. `missing`: no such editor with a remote row, or it is not installed here. */
export const launchRemoteEditor = async (request: {
    alias: string;
    editorId: string;
    env: OpenEnvironment;
    serverPath: string;
    spawner: OpenSpawner;
}): Promise<"failed" | "missing" | "ok"> => {
    const editor = EDITORS.find((candidate) => candidate.id === request.editorId && candidate.remote === true);
    const launcher = editor === undefined ? undefined : findLauncher(editor, request.env);

    if (launcher === undefined) {
        return "missing";
    }

    const args = remoteArguments(request.alias, request.serverPath);

    // The launcher's own leading arguments (VS Code has none) come before the remote ones.
    return args !== undefined && (await request.spawner(launcher.command, [...launcher.leading, ...args])) ? "ok" : "failed";
};
