import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runTool, toolEnvironment } from "./run-tool.js";
import { findTools, isShared } from "./tools.js";

let folder = "";

beforeEach(() => {
    const made = mkdtempSync(path.join(tmpdir(), "neore-simulator-tools-"));

    folder = realpathSync(made);
});
afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

const place = (file: string): string => {
    const whole = path.join(folder, file);

    mkdirSync(path.dirname(whole), { recursive: true });
    writeFileSync(whole, "");

    return whole;
};

describe(findTools, () => {
    const options = (more: Partial<Parameters<typeof findTools>[0]> = {}) => {
        return { env: {}, home: path.join(folder, "home"), platform: "linux" as const, shared: [], ...more };
    };

    it("finds the SDK where it is installed, or where its own variable says by a whole path", () => {
        const adb = place("home/Android/Sdk/platform-tools/adb");
        const named = place("sdk/emulator/emulator");

        expect(findTools(options())).toMatchObject({ adb });
        const env = { ANDROID_HOME: path.join(folder, "sdk") };

        expect(findTools(options({ env }))).toMatchObject({ adb, emulator: named });
        place("sdk/build-tools/9.0.0/aapt2");
        expect(findTools(options({ env })).aapt).toContain("9.0.0");

        const newer = place("sdk/build-tools/36.0.0/aapt2");

        expect(findTools(options({ env })).aapt).toBe(newer);
        // Relative to whatever folder is the current one.
        expect(findTools(options({ env: { ANDROID_HOME: "sdk" } })).emulator).toBeUndefined();
    });

    it("runs nothing an agent could have replaced", () => {
        place("project/platform-tools/adb");

        const shared = [path.join(folder, "project")];
        const env = { ANDROID_HOME: path.join(folder, "project") };

        expect(findTools(options({ env })).adb).toBeDefined();
        expect(findTools(options({ env, shared })).adb).toBeUndefined();

        // A way there from outside leads to the same file.
        symlinkSync(path.join(folder, "project"), path.join(folder, "link"));
        env.ANDROID_HOME = path.join(folder, "link");
        expect(findTools(options({ env, shared })).adb).toBeUndefined();
    });
});

describe(isShared, () => {
    it("knows a folder whose name begins with two dots from the way out of one", () => {
        for (const [file, is] of [
            ["/shared/..sdk/platform-tools/adb", true],
            ["/shared/...", true],
            ["/shared", true],
            ["/", false],
            ["/other", false],
            ["/shared2/adb", false],
        ] as const) {
            expect(isShared(file, ["/shared"], (given) => given)).toBe(is);
        }
    });
});

describe(runTool, () => {
    it("starts a program by its whole path only, with none of the app's own variables", async () => {
        await expect(runTool({ args: [], file: "adb" })).rejects.toThrow("whole path");
        expect(toolEnvironment({ HOME: "/h", HTTPS_PROXY: "p", NEORE_TOKEN: "t", PATH: "/project/bin" })).not.toMatchObject({ NEORE_TOKEN: "t" });
        expect(Object.keys(toolEnvironment({ HTTPS_PROXY: "p", NEORE_TOKEN: "t" })).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["LANG", "PATH"]);
    });

    it.skipIf(process.platform === "win32")("ends one that is slow, says too much or is stopped, and hands text over its input", async () => {
        const node = process.execPath;
        const loop = ["-e", "setInterval(() => {}, 1000)"];
        const stop = new AbortController();

        await expect(runTool({ args: loop, file: node, timeoutMs: 200 })).resolves.toMatchObject({ code: null });
        await expect(runTool({ args: ["-e", "process.stdout.write('x'.repeat(5000))"], file: node, maxBytes: 1000 })).resolves.toMatchObject({ code: null });

        const stopped = runTool({ args: loop, file: node, signal: stop.signal });

        stop.abort();
        await expect(stopped).resolves.toMatchObject({ code: null });

        const echoed = await runTool({ args: ["-e", "process.stdin.pipe(process.stdout)"], file: node, input: "a; b" });

        expect(echoed.stdout.toString("utf8")).toBe("a; b");
    });
});
