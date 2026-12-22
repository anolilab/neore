/**
 * A scripted model: a loopback server that speaks the OpenAI-compatible Chat Completions protocol (`GET /models`, streaming
 * `POST /chat/completions`) and answers every request from a fixed script, so the first-party agent can be started for real, through
 * the core's own start path, with no model, no key and no network beyond 127.0.0.1.
 *
 * What the script does for a task: list the working folder, run one harmless shell command, then for every file of the task's
 * reference answer read it (the agent's write tool refuses to replace a file it has not read) and write the answer over it, and
 * finally say it is done. The task's own check then decides whether the run succeeded, as for a live agent.
 *
 * Each run has its own address (`/run/<n>/v1`), which is how one server serves a task per run. The script is stateless: the step is how many
 * tool results the conversation holds, so a retried request is answered the same way.
 */
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import type { EvalTask } from "./tasks";

/** Tokens the scripted model reports per call: the first call reads `PROMPT_TOKENS_BASE`, each later one `PROMPT_TOKENS_STEP` more. A test works the cost out from these. */
export const PROMPT_TOKENS_BASE = 200;
export const PROMPT_TOKENS_STEP = 50;
export const COMPLETION_TOKENS = 20;

/** The command the script runs once, in whichever shell tool the agent offers: it prints one word and touches nothing. */
export const SCRIPTED_COMMAND = "echo neore-eval-scripted";

export interface ScriptedStep {
    arguments: Record<string, unknown>;
    /** The tool to call; `shell` is whichever command tool the request offers (`bash`, or `powershell` on Windows). */
    tool: "list" | "read_file" | "shell" | "write_file";
}

/** What the server saw of one request, for a test to check. */
export interface SeenRequest {
    /** The `Authorization` header as sent; empty when none. */
    authorization: string;
    model: string;
    path: string;
    /** The step this request was answered with (the number of tool results in the conversation). */
    step: number;
    /** The content of every tool result in the conversation, in order. */
    toolResults: string[];
}

export interface ScriptedRoute {
    /** The base URL the agent is given (`OPENAI_BASE_URL`). */
    baseUrl: string;
    release: () => void;
}

export interface ScriptedModel {
    close: () => Promise<void>;
    requests: () => SeenRequest[];
    /** The address for one run of `task`. */
    route: (task: EvalTask) => ScriptedRoute;
}

/** Every file under `folder`, relative with `/`, in a stable order. */
const filesUnder = (folder: string, prefix = ""): string[] =>
    readdirSync(path.join(folder, prefix), { withFileTypes: true })
        .flatMap((entry) => (entry.isDirectory() ? filesUnder(folder, `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]))
        .toSorted((a, b) => a.localeCompare(b));

/** The script of a task: what the reference answer writes, preceded by a look and a command. */
export const scriptOf = (task: EvalTask): ScriptedStep[] => {
    const solution = path.join(task.dir, "solution");

    return [
        { arguments: {}, tool: "list" },
        { arguments: { command: SCRIPTED_COMMAND }, tool: "shell" },
        ...filesUnder(solution).flatMap((file): ScriptedStep[] => [
            { arguments: { path: file }, tool: "read_file" },
            { arguments: { content: readFileSync(path.join(solution, file), "utf8"), path: file }, tool: "write_file" },
        ]),
    ];
};

interface ChatMessage {
    content?: unknown;
    role?: string;
}

interface ChatRequest {
    messages?: ChatMessage[];
    model?: string;
    tools?: { function?: { name?: string } }[];
}

const contentText = (content: unknown): string => {
    if (typeof content === "string") {
        return content;
    }

    return Array.isArray(content) ? content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("") : "";
};

const readBody = async (request: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
        chunks.push(chunk as Buffer);
    }

    return Buffer.concat(chunks).toString("utf8");
};

const frame = (data: unknown): string => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

const sendStream = (response: ServerResponse, frames: unknown[]): void => {
    response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
    response.end([...frames.map((entry) => frame(entry)), frame("[DONE]")].join(""));
};

/** The frames of an answer: one tool call, or the closing text when the script is over, then the usage. */
const answerFrames = (step: ScriptedStep | undefined, index: number, shellTool: string | undefined): unknown[] => {
    const usage = { choices: [], usage: { completion_tokens: COMPLETION_TOKENS, prompt_tokens: PROMPT_TOKENS_BASE + PROMPT_TOKENS_STEP * index } };

    if (step === undefined) {
        return [{ choices: [{ delta: { content: "Done.", role: "assistant" }, finish_reason: null, index: 0 }] }, { choices: [{ delta: {}, finish_reason: "stop", index: 0 }] }, usage];
    }

    const name = step.tool === "shell" ? (shellTool ?? "bash") : step.tool;
    const call = { function: { arguments: JSON.stringify(step.arguments), name }, id: `call_${String(index)}`, index: 0, type: "function" };

    return [
        { choices: [{ delta: { role: "assistant", tool_calls: [call] }, finish_reason: null, index: 0 }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
        usage,
    ];
};

const SHELL_TOOLS = new Set(["bash", "powershell"]);

const ROUTE = /^\/run\/(\d+)\/v1\/(models|chat\/completions)$/u;

/** One model of the list `GET /models` answers; `pricing` is US dollars per token, as an OpenAI-compatible gateway lists it. */
export interface ListedModel {
    id: string;
    pricing?: { completion: number | string; prompt: number | string };
}

/** Other models first, the route's own among them and unpriced: the agent must still ask for the route's model, and price it from the route. */
export const DEFAULT_MODELS: ReadonlyArray<ListedModel> = [{ id: "scripted-other-small" }, { id: "scripted" }, { id: "scripted-other-large" }];

export interface ScriptedModelOptions {
    models?: ReadonlyArray<ListedModel>;
}

/** Starts the server on a free loopback port. */
export const startScriptedModel = async (options: ScriptedModelOptions = {}): Promise<ScriptedModel> => {
    const scripts = new Map<string, ScriptedStep[]>();
    const seen: SeenRequest[] = [];
    let runs = 0;

    const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
        const match = ROUTE.exec(pathname);
        const script = match === null ? undefined : scripts.get(match[1]);

        if (match === null || script === undefined) {
            response.writeHead(404).end();

            return;
        }

        if (match[2] === "models") {
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: options.models ?? DEFAULT_MODELS }));

            return;
        }

        const body = JSON.parse(await readBody(request)) as ChatRequest;
        const toolResults = (body.messages ?? []).filter((message) => message.role === "tool").map((message) => contentText(message.content));
        const index = toolResults.length;
        const shellTool = body.tools?.map((tool) => tool.function?.name ?? "").find((name) => SHELL_TOOLS.has(name));

        seen.push({ authorization: request.headers.authorization ?? "", model: body.model ?? "", path: pathname, step: index, toolResults });
        sendStream(response, answerFrames(script[index], index, shellTool));
    };

    const server: Server = createServer(async (request, response) => {
        try {
            await handle(request, response);
        } catch {
            response.destroy();
        }
    });

    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });

    const { port } = server.address() as AddressInfo;

    return {
        close: async () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => {
                    resolve();
                });
            }),
        requests: () => [...seen],
        route: (task) => {
            runs += 1;

            const id = String(runs);

            scripts.set(id, scriptOf(task));

            return {
                baseUrl: `http://127.0.0.1:${String(port)}/run/${id}/v1`,
                release: () => {
                    scripts.delete(id);
                },
            };
        },
    };
};
