import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

/** The system variables every child of the eval gets: enough to find its tools, its home and its temp folder (on Windows also the system folders). Secrets are never here. */
export const BASE_ENV_NAMES: ReadonlyArray<string> = [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    ...(process.platform === "win32"
        ? ["SystemRoot", "USERPROFILE", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "PATHEXT", "ComSpec", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]
        : []),
];

/** The programs the eval itself starts by name (`workspace.ts`: the checks and their probes) and the ones a task's commands need. The agent's PATH holds the folders of these and the system's own, nothing else. */
const AGENT_TOOLS: ReadonlyArray<string> = ["node", "python3", "python", "cargo", "rustc", "git"];

const POSIX_SYSTEM_PATH: ReadonlyArray<string> = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

const windowsSystemPath = (environment: NodeJS.ProcessEnv): string[] => {
    const root = environment.SystemRoot ?? environment.windir ?? String.raw`C:\Windows`;

    return [path.win32.join(root, "System32"), root, path.win32.join(root, "System32", "Wbem")];
};

const isExecutable = (file: string, platform: NodeJS.Platform): boolean => {
    try {
        accessSync(file, platform === "win32" ? constants.F_OK : constants.X_OK);

        return statSync(file).isFile();
    } catch {
        return false;
    }
};

const programIn = (folder: string, name: string, platform: NodeJS.Platform): boolean =>
    (platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""]).some((extension) => isExecutable(path.join(folder, `${name}${extension}`), platform));

/**
 * The PATH the first-party agent is started with, built here and never copied from the shell that started the eval. That shell may put
 * a stand-in for a system program first (a guard around the delete command, a wrapper around `git`), which the agent's sandbox cannot run,
 * so every command that used it failed. It holds the folder of each program the eval needs, found on the eval's own PATH, then the system's
 * folders. A folder that holds its own delete command (`rm`) is never passed on, whatever else is in it: it would shadow the system's.
 */
export const agentPath = (environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string => {
    const separator = platform === "win32" ? path.win32.delimiter : path.posix.delimiter;
    const system = platform === "win32" ? windowsSystemPath(environment) : [...POSIX_SYSTEM_PATH];
    const shadowing = (folder: string): boolean => programIn(folder, "rm", platform) && !system.includes(folder);
    const pathName = Object.keys(environment).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    const searched = (environment[pathName] ?? "").split(separator).filter((entry) => path.isAbsolute(entry));
    const folders: string[] = [];

    for (const tool of AGENT_TOOLS) {
        const folder = tool === "node" ? path.dirname(process.execPath) : searched.find((entry) => programIn(entry, tool, platform));

        if (folder !== undefined && !shadowing(folder) && !folders.includes(folder) && !system.includes(folder)) {
            folders.push(folder);
        }
    }

    return [...folders, ...system].join(separator);
};

/** `env` with its PATH replaced by `value`, under the name it already has (Windows names are case-insensitive: `Path`). */
export const withPath = (env: Readonly<Record<string, string>>, value: string): Record<string, string> => {
    const name = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

    return { ...env, [name]: value };
};

/**
 * One argument of the core's plan with the PATH the starter reports (`loginPath`, read from the person's login shell, which inherits the
 * shell the eval runs in) replaced by `value`; any other argument is returned as it is. The agent takes that PATH before its own environment's.
 */
export const withLoginPath = (argument: string, value: string): string => {
    if (!argument.includes("loginPath")) {
        return argument;
    }

    try {
        const parsed = JSON.parse(argument) as Record<string, unknown>;

        return typeof parsed === "object" && parsed !== null && typeof parsed.loginPath === "string" ? JSON.stringify({ ...parsed, loginPath: value }) : argument;
    } catch {
        return argument;
    }
};

/** The variables of `source` named in `names` that are set: what a child process is given besides its own. */
export const pickEnv = (names: ReadonlyArray<string>, source: NodeJS.ProcessEnv = process.env): Record<string, string> => {
    const picked: Record<string, string> = {};

    for (const name of names) {
        const value = source[name];

        if (value !== undefined) {
            picked[name] = value;
        }
    }

    return picked;
};
