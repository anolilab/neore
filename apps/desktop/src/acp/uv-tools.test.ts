import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { findUv, resolveUvTools } from "./uv-tools";

const HOME = path.resolve("/home/ada");
const UV = path.join(HOME, ".local", "bin", "uv");
const PYTHON = "/opt/python/bin/python3.13";

describe("findUv", () => {
    it("searches PATH first, then the folders uv installs itself into, and never a relative folder", () => {
        const onPath = path.join(path.resolve("/tools"), "uv");

        const present = new Set([onPath, path.join("bin", "uv"), UV]);

        expect(findUv(["bin", path.dirname(onPath)].join(path.delimiter), (file) => present.has(file), HOME)).toBe(onPath);
        expect(findUv("", (file) => file === UV, HOME)).toBe(UV);
        expect(findUv("", () => false, HOME)).toBeUndefined();
    });
});

describe(resolveUvTools, () => {
    const answers = (over: Record<string, string | Error> = {}) =>
        vi.fn(async (_program: string, args: string[]) => {
            const known: Record<string, string | Error> = { "--version": "uv 0.11.18 (abc 2026-06-01)\n", "-I": `${PYTHON}\n`, python: "/shims/python3\n", ...over };
            const answer = known[args[0]];

            if (typeof answer === "string") {
                return answer;
            }

            throw answer ?? new Error("unexpected call");
        });

    it("asks uv for a Python that is here already, and records the one that answers, not its shim", async () => {
        const run = answers();

        await expect(resolveUvTools(UV, ">=3.12", run, () => true)).resolves.toEqual({ python: PYTHON, uv: UV });

        const find = run.mock.calls.find(([, args]) => args[0] === "python")?.[1];

        expect(find).toEqual(["python", "find", "--no-python-downloads", "--no-project", "--no-config", "--system", ">=3.12"]);
        expect(run.mock.calls.at(-1)?.[0]).toBe("/shims/python3");
    });

    it.each([
        ["an old uv", { "--version": "uv 0.7.9" }, "older than 0.8"],
        ["a version it cannot read", { "--version": "something else" }, "older than 0.8"],
        ["a uv that does not run", { "--version": new Error("no") }, "did not run"],
        ["no fitting Python", { python: new Error("none") }, "No Python >=3.12 was found"],
        ["a Python that does not run", { "-I": new Error("no") }, "did not run"],
        ["a Python that names no file", { "-I": "\n" }, "did not name the Python it runs"],
    ])("refuses %s", async (_name, over, message) => {
        await expect(resolveUvTools(UV, ">=3.12", answers(over), () => true)).rejects.toThrow(message);
    });
});
