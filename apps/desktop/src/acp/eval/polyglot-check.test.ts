/**
 * The polyglot check's environment and verdict (`evals/coding/polyglot/check-lib.mjs`), fed output and environments shaped like Windows's, so the
 * Windows-only failures are caught on every platform: Go needs a build cache that the check's environment does not name there, and cargo prints
 * backslashes in the name of the test binary it runs.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { EVALS_ROOT } from "./tasks";

interface Spec {
    language: "go" | "python" | "rust";
    rustTests?: string[];
}

interface CheckLibrary {
    environment: (spec: Spec, source: Record<string, string | undefined>, platform: string, temporaryRoot: string, scratch: string) => Record<string, string>;
    problemOf: (spec: Spec, result: { code: number; output: string; timedOut: boolean }) => string | undefined;
    rustSection: (output: string, stem: string) => string | undefined;
}

const library = (await import(pathToFileURL(path.join(EVALS_ROOT, "polyglot", "check-lib.mjs")).href)) as CheckLibrary;

// What the check's process holds on a Windows runner that does not define LOCALAPPDATA (and so has no default Go build cache).
const WINDOWS_SOURCE = { PATH: String.raw`C:\Go\bin`, SystemRoot: String.raw`C:\Windows`, TEMP: String.raw`C:\Temp`, TMP: String.raw`C:\Temp`, USERPROFILE: String.raw`C:\Users\runner` };
const RUN_FOLDER = String.raw`C:\Temp\neore-polyglot-AbC123`;

const windowsCargo = [
    String.raw`   Compiling shout v1.0.0 (D:\a\work\tests-run)`,
    "    Finished `test` profile [unoptimized + debuginfo] target(s) in 1.20s",
    String.raw`     Running unittests src\lib.rs (target\debug\deps\shout-0a1b2c3d4e5f.exe)`,
    "",
    "running 0 tests",
    "",
    "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
    "",
    String.raw`     Running tests\shout.rs (target\debug\deps\shout-9f8e7d6c5b4a.exe)`,
    "",
    "running 2 tests",
    "test shouts ... ok",
    "test shouts_again ... ok",
    "",
    "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
    "",
].join("\n");

describe("the Go environment", () => {
    it("gives a Windows run a build cache and a module path under the temp folder when there is no LOCALAPPDATA", () => {
        const env = library.environment({ language: "go" }, WINDOWS_SOURCE, "win32", String.raw`C:\Temp`, RUN_FOLDER);

        expect(env.GOCACHE).toBe(String.raw`C:\Temp\neore-polyglot-go-cache`);
        expect(env.GOPATH).toBe(String.raw`${RUN_FOLDER}\gopath`);
        expect(env).not.toHaveProperty("LOCALAPPDATA");
        expect(env).toMatchObject({ GOFLAGS: "-mod=readonly", GOPROXY: "off", GOTOOLCHAIN: "local" });
    });

    it("keeps a cache or module path the caller names, on Windows", () => {
        const env = library.environment({ language: "go" }, { ...WINDOWS_SOURCE, GOCACHE: String.raw`D:\gocache`, GOPATH: String.raw`D:\gopath` }, "win32", String.raw`C:\Temp`, RUN_FOLDER);

        expect(env).toMatchObject({ GOCACHE: String.raw`D:\gocache`, GOPATH: String.raw`D:\gopath` });
    });

    it.each(["linux", "darwin"])("is the same as before on %s: nothing is added for the cache", (platform) => {
        const env = library.environment({ language: "go" }, { HOME: "/home/runner", PATH: "/usr/bin" }, platform, "/var/scratch", "/var/scratch/neore-polyglot-AbC123");

        expect(env).toEqual({ GOFLAGS: "-mod=readonly", GOPROXY: "off", GOTOOLCHAIN: "local", HOME: "/home/runner", PATH: "/usr/bin" });
    });

    it("adds no Go cache for the other languages, on Windows", () => {
        expect(library.environment({ language: "rust" }, WINDOWS_SOURCE, "win32", String.raw`C:\Temp`, RUN_FOLDER)).not.toHaveProperty("GOCACHE");
        expect(library.environment({ language: "python" }, WINDOWS_SOURCE, "win32", String.raw`C:\Temp`, RUN_FOLDER)).not.toHaveProperty("GOCACHE");
    });
});

describe("the Rust verdict", () => {
    const spec: Spec = { language: "rust", rustTests: ["shout"] };

    it("finds the hidden tests in output that names the binary with backslashes, as cargo does on Windows", () => {
        expect(library.rustSection(windowsCargo, "shout")?.startsWith(String.raw`tests\shout.rs `)).toBe(true);
        expect(library.problemOf(spec, { code: 0, output: windowsCargo, timedOut: false })).toBeUndefined();
    });

    it("finds them in the same output with forward slashes, as on Linux and macOS", () => {
        const output = windowsCargo.replaceAll("\\", "/");

        expect(library.problemOf(spec, { code: 0, output, timedOut: false })).toBeUndefined();
    });

    it("still refuses output with no binary for the hidden tests, a failing one, and one that only ran the library's own tests", () => {
        const noBinary = windowsCargo.split("\n").slice(0, 7).join("\n");
        const failing = windowsCargo.replace("test result: ok. 2 passed; 0 failed", "test result: FAILED. 1 passed; 1 failed");
        const zero = windowsCargo.replace("test result: ok. 2 passed", "test result: ok. 0 passed");
        const other = windowsCargo.replace(String.raw`tests\shout.rs`, String.raw`tests\whisper.rs`);

        for (const output of [noBinary, failing, zero, other]) {
            expect(library.problemOf(spec, { code: 0, output, timedOut: false })).toBe("the hidden tests of tests/shout.rs did not report passing");
        }
    });

    it("never reads a path that merely ends the same way as a pass", () => {
        const output = windowsCargo.replace(String.raw`tests\shout.rs`, String.raw`other\tests\shout.rs`);

        expect(library.problemOf(spec, { code: 0, output, timedOut: false })).toBe("the hidden tests of tests/shout.rs did not report passing");
    });

    it("is still decided by the exit code and the time limit first", () => {
        expect(library.problemOf(spec, { code: 101, output: windowsCargo, timedOut: false })).toBe("the test command exited 101");
        expect(library.problemOf(spec, { code: 0, output: windowsCargo, timedOut: true })).toBe("the tests timed out");
    });
});
