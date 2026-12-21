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
