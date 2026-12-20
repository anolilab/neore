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
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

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
}

/** Add an editor only with a launcher its documentation names; an editor that cannot be justified stays out (see the header). */
const EDITORS: ReadonlyArray<EditorDefinition> = [
    {
        darwinLaunchers: ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"],
        id: "vscode",
        label: "Visual Studio Code",
        linuxLaunchers: ["code"],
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
        const child = spawn(command, [...args], { detached: true, shell: false, stdio: "ignore" });

        child.once("error", () => resolve(false));
        child.once("spawn", () => {
            child.unref();
            resolve(true);
        });
    });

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
        writeFileSync(file, JSON.stringify({ last: id }));
    } catch {
        // The ordering is a convenience.
    }
};

/** The file manager and the editors found here, the last pick first. Ids and labels only. */
export const listTargets = async (env: OpenEnvironment, pickFile: string): Promise<OpenTarget[]> => {
    const targets: OpenTarget[] = [
        { id: FILES_TARGET, label: "File manager" },
        ...EDITORS.filter((editor) => findLauncher(editor, env) !== undefined).map((editor) => {
            return { id: editor.id, label: editor.label };
        }),
    ];
    const last = readLastTarget(pickFile);
    const first = targets.find((target) => target.id === last);

    return first === undefined ? targets : [first, ...targets.filter((target) => target !== first)];
};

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
