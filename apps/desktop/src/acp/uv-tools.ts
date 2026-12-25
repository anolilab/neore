/**
 * Where `uv` is, and which Python an agent installed with it runs on, as absolute paths. A Python agent is installed by the uv
 * and started with the Python found here and recorded: neither is looked up on `PATH` at launch. A GUI app on macOS and Linux
 * starts with a short `PATH`, so the folders uv installs itself into are searched too.
 */

import os from "node:os";
import path from "node:path";

import type { RunTool } from "./node-tools";
import { isExecutableFile, runTool, USUAL_DIRS } from "./node-tools";

export interface UvTools {
    python: string;
    uv: string;
}

const UV_VERSION = /^uv (\d+)\.(\d+)/u;
/** The oldest uv this install is tested with. */
const MIN_UV: readonly [number, number] = [0, 8];

const uvDirectories = (home: string): string[] => [path.join(home, ".local", "bin"), path.join(home, ".cargo", "bin"), ...USUAL_DIRS];

export const findUv = (
    searchPath: string | undefined = process.env.PATH,
    isFile: (file: string) => boolean = isExecutableFile,
    home: string = os.homedir(),
): string | undefined =>
    [...(searchPath ?? "").split(path.delimiter), ...uvDirectories(home)]
        .filter((directory) => path.isAbsolute(directory))
        .map((directory) => path.join(directory, "uv"))
        .find((file) => isFile(file));

/**
 * A Python for `requiresPython` that is already on this computer: uv is asked to find one and told not to download one, and the
 * binary it names is run once to say which it is, as a version manager's shim is not the Python itself. No project, virtual
 * environment or uv configuration takes part.
 */
export const resolveUvTools = async (
    uv: string,
    requiresPython: string,
    run: RunTool = runTool,
    isFile: (file: string) => boolean = isExecutableFile,
): Promise<UvTools> => {
    let version: RegExpExecArray | null;

    try {
        version = UV_VERSION.exec(await run(uv, ["--version"]));
    } catch {
        throw new Error(`${uv} did not run. Check that uv works in a terminal, then try again.`);
    }

    const [major, minor] = [Number(version?.[1] ?? -1), Number(version?.[2] ?? -1)];

    if (major < MIN_UV[0] || (major === MIN_UV[0] && minor < MIN_UV[1])) {
        throw new Error(`uv is older than ${MIN_UV.join(".")}. Update it (uv self update), then try again.`);
    }

    let found: string;

    try {
        found = await run(uv, ["python", "find", "--no-python-downloads", "--no-project", "--no-config", "--system", requiresPython]);
    } catch {
        throw new Error(`No Python ${requiresPython} was found. Install one (for example: uv python install), then try again.`);
    }

    let python: string;

    try {
        python = await run(found.trim(), ["-I", "-c", "import sys; print(sys.executable)"]);
    } catch {
        throw new Error(`${found.trim()} did not run. Check that Python works in a terminal, then try again.`);
    }

    python = python.trim();

    if (!path.isAbsolute(python) || !isFile(python)) {
        throw new Error(`${found.trim()} did not name the Python it runs. Check that Python works in a terminal, then try again.`);
    }

    return { python, uv };
};
