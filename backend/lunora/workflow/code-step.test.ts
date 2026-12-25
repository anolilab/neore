/** A code step runs in a sandbox of its own: never in the Worker, killed whatever happens, admitted before one is made. */
import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import type { SandboxProvider } from "../coding-agents/runner";
import { CODE_STEP_MESSAGES, type CodeStepInput, executeCodeNode, runInSandbox } from "./code-step";

const EVALUATES_TEXT = /\bnew\s+(?:Async)?Function\b|\beval\s*\(/;

const step: CodeStepInput = { code: "return input.a", data: { input: { a: 1 }, nodeOutputs: {}, variables: {} }, language: "javascript" };

/** A sandbox that ends the code with `outcome` and holds `output` as its result file. */
const sandboxWith = (options: { exitCode?: number; output?: string; stderr?: string; throws?: Error }) => {
    const files: Record<string, string> = {};
    const kill = vi.fn(async () => {});
    const run = vi.fn(async (command: string) => {
        if (options.throws) {
            throw options.throws;
        }

        return command.startsWith("head")
            ? { exitCode: 0, stderr: "", stdout: options.output ?? "" }
            : { exitCode: options.exitCode ?? 0, stderr: options.stderr ?? "", stdout: "" };
    });
    const provider = {
        connect: vi.fn(),
        create: vi.fn(async () => {
            return {
                id: "sandbox",
                kill,
                readFile: vi.fn(),
                run,
                startDetached: vi.fn(),
                writeFile: async (path: string, content: string) => {
                    files[path.split("/").at(-1)!] = content;
                },
            };
        }),
    } as unknown as SandboxProvider;

    return { files, kill, provider, run };
};

describe(runInSandbox, () => {
    it("passes the input as a file, never in the command, and answers the parsed result", async () => {
        const sandbox = sandboxWith({ output: '{"total":3}' });

        await expect(runInSandbox(sandbox.provider, step)).resolves.toStrictEqual({ output: { total: 3 } });
        expect(JSON.parse(sandbox.files["input.json"]!)).toStrictEqual(step.data);
        expect(sandbox.run.mock.calls.every(([command]) => !command.includes(step.code))).toBe(true);
        expect(sandbox.kill).toHaveBeenCalledOnce();
    });

    it.each([
        ["code that ends with an error", { exitCode: 1, stderr: "TypeError: x is undefined" }, "TypeError: x is undefined"],
        ["a result that is not JSON", { output: "not json" }, CODE_STEP_MESSAGES.notJson],
        ["a result over the size limit", { output: `"${"a".repeat(300_000)}"` }, CODE_STEP_MESSAGES.tooLarge],
        ["code that runs too long", { throws: new DOMException("deadline", "TimeoutError") }, CODE_STEP_MESSAGES.timedOut],
        ["a sandbox that breaks, without its raw error", { throws: new Error("https://internal.example refused") }, CODE_STEP_MESSAGES.failed],
    ])("reports %s, and ends the sandbox", async (_case, options, error) => {
        const sandbox = sandboxWith(options);

        await expect(runInSandbox(sandbox.provider, step)).resolves.toStrictEqual({ error });
        expect(sandbox.kill).toHaveBeenCalledOnce();
    });
});

describe(executeCodeNode, () => {
    const schema = { properties: { total: { type: "number" } }, required: ["total"], type: "object" };
    const run = async (output: unknown, outputSchema?: unknown) =>
        await executeCodeNode(
            { data: { code: "return 1", label: "Sum", outputSchema }, id: "sum", position: { x: 0, y: 0 }, type: "code" },
            { data: {}, nodeOutputs: {}, runId: "run-1", variables: {} } as never,
            {
                runAction: async () => {
                    return { output };
                },
            } as never,
            "user-a",
        );

    it("hands on the result as its declared type, and fails one that does not fit it", async () => {
        await expect(run({ extra: 1, total: 3 })).resolves.toStrictEqual({ output: { extra: 1, total: 3 }, success: true });
        await expect(run({ extra: 1, total: 3 }, schema)).resolves.toStrictEqual({ output: { total: 3 }, success: true });
        await expect(run({ total: "3" }, schema)).resolves.toMatchObject({ error: expect.stringContaining("total: must be a number"), success: false });
    });
});

it("evaluates no text as code anywhere in the workflow module", () => {
    const directory = import.meta.dirname;
    const sources = readdirSync(directory).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));

    for (const name of sources) {
        expect(readFileSync(`${directory}/${name}`, "utf8"), name).not.toMatch(EVALUATES_TEXT);
    }
});
