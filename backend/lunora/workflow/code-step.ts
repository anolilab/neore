/**
 * The code step: a person's own code, run in a fresh isolated sandbox and never in the Worker.
 *
 * The sandbox is the one the chat's code tool and coding agents use (`coding-agents/sandbox-provider.ts`), made for this one
 * step and killed after it. The step's input goes in as a JSON file, its result comes back as JSON. It draws on the same hourly
 * `sandbox/execute` allowance as the chat's code tool, and an organization that does not let work run unattended refuses it.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { internalAction, internalMutation } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { organizationAllowsUnattendedRuns } from "../auth/lib/permission-cap-read";
import type { SandboxHandle, SandboxProvider } from "../coding-agents/runner";
import { createE2BSandboxProvider } from "../coding-agents/sandbox-provider";
import { E2B_API_KEY } from "../env";
import { toolsLogger } from "../lib/logger";
import { applyLimit } from "../lib/rate-limiter-mutations";
import { MAX_LENGTH } from "../lib/validators";
import { loadTaskAccount } from "../tasks/account";
import { type ExecutionContext, getLastOutput, type NodeExecutionResult, type WorkflowNode } from "./core";
import { checkValue, parseValueSchema } from "./value-schema";

export const CODE_STEP_MESSAGES = {
    anonymous: "Create an account to run code in a workflow.",
    failed: "The code could not be run. Try again.",
    notConfigured: "Code steps are not available here: no code sandbox is configured.",
    notJson: "The code step's result is not valid JSON.",
    organization: "Your organization's tool policy does not allow code to run on its own, so this step cannot run.",
    rateLimited: "You have reached the hourly limit for running code. Try again later.",
    timedOut: "The code took longer than 2 minutes and was stopped.",
    tooLarge: "The code step's result is too large. Return less data.",
} as const;

const STEP_TIMEOUT_MS = 2 * 60_000;
/** The sandbox outlives the step a little, so a step the Worker lost still ends by itself. */
const SANDBOX_LIFETIME_MS = STEP_TIMEOUT_MS + 60_000;
const MAX_RESULT_BYTES = 256 * 1024;
const ERROR_CHARS = 1000;

const DIRECTORY = "/home/user/step";

/** What runs per language. The person's code is written to a file and called by a fixed runner; it is never part of a command. */
const LANGUAGES = {
    javascript: {
        command: `node ${DIRECTORY}/run.mjs`,
        files: (code: string): Record<string, string> => {
            return {
                "code.mjs": `export default async function (input, context, nodeOutputs, variables) {\n${code}\n}\n`,
                "run.mjs": `import { readFileSync, writeFileSync } from "node:fs";
import step from "./code.mjs";
const data = JSON.parse(readFileSync("${DIRECTORY}/input.json", "utf8"));
const result = await step(data.input, {}, data.nodeOutputs, data.variables);
writeFileSync("${DIRECTORY}/output.json", JSON.stringify(result === undefined ? null : result));
process.exit(0);
`,
            };
        },
    },
    python: {
        command: `python3 ${DIRECTORY}/run.py`,
        files: (code: string): Record<string, string> => {
            return {
                "code.py": code,
                "run.py": `import json
with open("${DIRECTORY}/input.json", encoding="utf-8") as file:
    data = json.load(file)
scope = {"__name__": "__main__", "input": data["input"], "node_outputs": data["nodeOutputs"], "output": None, "variables": data["variables"]}
with open("${DIRECTORY}/code.py", encoding="utf-8") as file:
    exec(compile(file.read(), "code.py", "exec"), scope)
with open("${DIRECTORY}/output.json", "w", encoding="utf-8") as file:
    json.dump(scope["output"], file, allow_nan=False)
`,
            };
        },
    },
} as const;

type CodeLanguage = keyof typeof LANGUAGES;

/** A step saved as `typescript` always ran as JavaScript, so it still does. */
const languageOf = (language: string | undefined): CodeLanguage => (language === "python" ? "python" : "javascript");

export interface CodeStepInput {
    code: string;
    data: { input: unknown; nodeOutputs: Record<string, unknown>; variables: Record<string, string> };
    language: CodeLanguage;
}

export type CodeStepResult = { error: string } | { output: unknown };

/** Runs one step in a sandbox of its own, which is killed whatever happens. Failures the person can act on come back as an error text. */
export const runInSandbox = async (provider: SandboxProvider, { code, data, language }: CodeStepInput): Promise<CodeStepResult> => {
    const { command, files } = LANGUAGES[language];
    let sandbox: SandboxHandle | undefined;

    try {
        sandbox = await provider.create({ metadata: { purpose: "workflow-code-step" }, timeoutMs: SANDBOX_LIFETIME_MS });

        const stepFiles = { ...files(code), "input.json": JSON.stringify(data) };

        for (const [name, content] of Object.entries(stepFiles)) {
            await sandbox.writeFile(`${DIRECTORY}/${name}`, content);
        }

        const run = await sandbox.run(command, { cwd: DIRECTORY, timeoutMs: STEP_TIMEOUT_MS });

        if (run.exitCode !== 0) {
            return { error: run.stderr.trim().slice(-ERROR_CHARS) || `The code ended with exit code ${String(run.exitCode)}.` };
        }

        // Cut in the sandbox, so a huge file never reaches the Worker.
        const result = await sandbox.run(`head -c ${String(MAX_RESULT_BYTES + 1)} ${DIRECTORY}/output.json`, { timeoutMs: 30_000 });

        if (new TextEncoder().encode(result.stdout).byteLength > MAX_RESULT_BYTES) {
            return { error: CODE_STEP_MESSAGES.tooLarge };
        }

        try {
            return { output: JSON.parse(result.stdout) as unknown };
        } catch {
            return { error: CODE_STEP_MESSAGES.notJson };
        }
    } catch (error) {
        toolsLogger.error("[workflow] code step failed", { error });

        return { error: error instanceof Error && error.name === "TimeoutError" ? CODE_STEP_MESSAGES.timedOut : CODE_STEP_MESSAGES.failed };
    } finally {
        await sandbox?.kill().catch(() => undefined);
    }
};

/** Whether the person may run a code step now, and the unit of their hourly allowance it takes. `null` admits it. */
export const admitCodeStep = internalMutation
    .input({ organizationId: v.optional(v.string().max(MAX_LENGTH.id)), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.string(), v.null()))
    .mutation(async ({ args: { organizationId, userId }, ctx }) => {
        const account = await loadTaskAccount(ctx, userId);

        if (!account || account.isAnonymous) {
            return CODE_STEP_MESSAGES.anonymous;
        }

        if (organizationId) {
            if (!(await getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary"))) {
                return LEFT_ORGANIZATION_MESSAGE;
            }

            if (!(await organizationAllowsUnattendedRuns(ctx, organizationId))) {
                return CODE_STEP_MESSAGES.organization;
            }
        }

        const { ok } = await applyLimit(ctx, { identifier: userId, key: `sandbox/execute:${account.tier}` });

        return ok ? null : CODE_STEP_MESSAGES.rateLimited;
    });

export const runCodeStep = internalAction
    .input({
        code: v.string().max(MAX_LENGTH.document),
        data: v.any(),
        language: v.union(v.literal("javascript"), v.literal("python")),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ error: v.optional(v.string()), output: v.optional(v.any()) }))
    .action(async ({ args: { code, data, language, organizationId, userId }, ctx }) => {
        if (!E2B_API_KEY) {
            return { error: CODE_STEP_MESSAGES.notConfigured };
        }

        const refusal = await ctx.runMutation(internal.workflow.code_step.admitCodeStep, { organizationId, userId });

        if (refusal !== null) {
            return { error: refusal };
        }

        return await runInSandbox(createE2BSandboxProvider(E2B_API_KEY), { code, data: data as CodeStepInput["data"], language });
    });

/** A code node of a run. */
export const executeCodeNode = async (
    node: WorkflowNode,
    context: ExecutionContext,
    actionContext: Pick<ActionCtx, "runAction">,
    userId: string,
): Promise<NodeExecutionResult> => {
    const data = node.data as { code?: string; language?: string; outputSchema?: unknown };
    const { error, output } = await actionContext.runAction(internal.workflow.code_step.runCodeStep, {
        code: data.code ?? "",
        data: { input: getLastOutput(context), nodeOutputs: context.nodeOutputs, variables: context.variables },
        language: languageOf(data.language),
        organizationId: context.orgId,
        userId,
    });

    if (error !== undefined) {
        return { error, success: false };
    }

    if (data.outputSchema === undefined) {
        return { output, success: true };
    }

    const schema = parseValueSchema(data.outputSchema);
    const checked = schema.ok ? checkValue(schema.value, output, { extraFields: "drop" }) : schema;

    return checked.ok ? { output: checked.value, success: true } : { error: `The code's result does not fit its type: ${checked.error}`, success: false };
};
