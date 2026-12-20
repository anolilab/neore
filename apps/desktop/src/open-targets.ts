/**
 * What a thread's folder can be opened with: the file manager and a FIXED table of editors. The page sends an id from this table
 * and nothing else; the shell finds the launcher and builds the arguments. Every launcher below is a documented one
 * (`code <folder>`, `zed <folder>`); none is documented to honour `--`, so none gets it, and the resolver refuses a folder whose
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
    darwin?: { apps: string[]; bundleId: string };
    id: string;
    label: string;
    /** Linux: the editor's own launcher binary, looked up in the search folders. */
    linux?: { launchers: string[] };
    /** Windows: the editor's `.exe` under `%LOCALAPPDATA%` or `%ProgramFiles%`; a `.cmd` shim cannot be started without a shell. */
    win32?: { executables: string[] };
}

/** Add an editor only with a launcher its documentation names; an editor that cannot be justified stays out. */
const EDITORS: ReadonlyArray<EditorDefinition> = [
    {
        darwin: { apps: ["/Applications/Visual Studio Code.app", "~/Applications/Visual Studio Code.app"], bundleId: "com.microsoft.VSCode" },
        id: "vscode",
        label: "Visual Studio Code",
        linux: { launchers: ["code"] },
        win32: { executables: ["%LOCALAPPDATA%/Programs/Microsoft VS Code/Code.exe", "%ProgramFiles%/Microsoft VS Code/Code.exe"] },
    },
    {
        darwin: { apps: ["/Applications/Zed.app", "~/Applications/Zed.app"], bundleId: "dev.zed.Zed" },
        id: "zed",
        label: "Zed",
        linux: { launchers: ["zed"] },
    },
];

/** Where the shell looks: the OS, the user's folders and the disk. Injected, so a test needs none of them. */
export interface OpenEnvironment {
    exists: (candidate: string) => boolean;
    home: string;
    localAppData: string | undefined;
    /** The folders of `PATH`. */
    pathDirs: ReadonlyArray<string>;
    platform: NodeJS.Platform;
    programFiles: string | undefined;
}

export const nodeEnvironment = (home: string): OpenEnvironment => {
    return {
        exists: (candidate) => existsSync(candidate),
        home,
        localAppData: process.env.LOCALAPPDATA,
        pathDirs: (process.env.PATH ?? "").split(path.delimiter).filter((entry) => entry !== ""),
        platform: process.platform,
        programFiles: process.env.ProgramFiles,
    };
};

/** A program and the arguments that come before the folder. The folder is always the last argument. */
interface Launcher {
    command: string;
    leading: string[];
}

const OPEN_COMMAND = "/usr/bin/open";

const expand = (entry: string, env: OpenEnvironment): string | undefined => {
    if (entry.startsWith("~/")) {
        return path.join(env.home, entry.slice(2));
    }

    if (entry.startsWith("%LOCALAPPDATA%/")) {
        return env.localAppData === undefined ? undefined : path.win32.join(env.localAppData, entry.slice("%LOCALAPPDATA%/".length));
    }

    if (entry.startsWith("%ProgramFiles%/")) {
        return env.programFiles === undefined ? undefined : path.win32.join(env.programFiles, entry.slice("%ProgramFiles%/".length));
    }

    return entry;
};

const linuxFolders = (env: OpenEnvironment): string[] => [
    ...env.pathDirs,
    path.join(env.home, ".local", "bin"),
    "/usr/local/bin",
    "/usr/bin",
    "/snap/bin",
];

const existingPath = (entries: ReadonlyArray<string>, env: OpenEnvironment): string | undefined => {
    for (const entry of entries) {
        const candidate = expand(entry, env);

        if (candidate !== undefined && env.exists(candidate)) {
            return candidate;
        }
    }

    return undefined;
};

const findOnDarwin = (editor: EditorDefinition, env: OpenEnvironment): Launcher | undefined =>
    editor.darwin !== undefined && existingPath(editor.darwin.apps, env) !== undefined
        ? { command: OPEN_COMMAND, leading: ["-b", editor.darwin.bundleId] }
        : undefined;

const findOnLinux = (editor: EditorDefinition, env: OpenEnvironment): Launcher | undefined => {
    const candidates = linuxFolders(env).flatMap((folder) => (editor.linux?.launchers ?? []).map((name) => path.join(folder, name)));
    const command = existingPath(candidates, env);

    return command === undefined ? undefined : { command, leading: [] };
};

const findOnWindows = (editor: EditorDefinition, env: OpenEnvironment): Launcher | undefined => {
    const command = existingPath(editor.win32?.executables ?? [], env);

    return command === undefined ? undefined : { command, leading: [] };
};

/** The launcher of an editor on this computer, or `undefined` when it is not installed here. */
const findLauncher = (editor: EditorDefinition, env: OpenEnvironment): Launcher | undefined => {
    switch (env.platform) {
        case "darwin": {
            return findOnDarwin(editor, env);
        }
        case "linux": {
            return findOnLinux(editor, env);
        }
        case "win32": {
            return findOnWindows(editor, env);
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
