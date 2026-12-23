/**
 * A scripted model: a loopback server that speaks the OpenAI-compatible Chat Completions protocol (`GET /models`, streaming
 * `POST /chat/completions`) and answers every request from a fixed script, so the first-party agent can be started for real, through
 * the core's own start path, with no model, no key and no network beyond 127.0.0.1.
 *
 * What the script does for a task: list the working folder, run one harmless shell command, then for every file of the task's
 * reference answer read it (the agent's write tool refuses to replace a file it has not read) and write the answer over it, and
 * finally say it is done. The task's own check then decides whether the run succeeded, as for a live agent.
 *
 * When the agent offers `apply_patch` (the `s4a` arm, `arms.ts`) the script uses the arm's tools instead: a file-name search for the look
 * (`find_files`), the command, on a task tagged `plan` the checklist (`plan`), on one tagged `outline` the declarations of the first file it
 * will change that has an outline (`outline`), a text search for a line of a file of the working copy (`search`; the first file the patch
 * changes, else the first file with such a line), then ONE patch that changes every file of the reference answer (a file of the working copy as a whole-text replacement, a new
 * file as its content), with no read first. So the arm's tools are run for real, and the same check decides.
 *
 * When the agent offers `process` (the `s4b` arm) the plain script is used with a background process around the work on a task tagged
 * `long-running`: the process is started after the command, read and stopped at the end; on a task tagged `parallel` the independent calls
 * (the look and the reads, then the writes) are made in one reply each (`withProcess`).
 *
 * A run may have its own responder instead (`ScriptedModelOptions.custom`): the long session of plan 046 S3a (`long-session.ts`) is one.
 *
 * Each run has its own address (`/run/<n>/v1`), which is how one server serves a task per run. The short script is stateless: the step is how many
 * tool results the conversation holds, so a retried request is answered the same way. (A long session is stateless too, but counts differently:
 * a compaction drops results, so it reads the highest call number the conversation still holds.)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
    /** More calls the model makes in the same reply (the `s4b` arm's parallel calls): independent of each other and of this one. */
    alongside?: ScriptedStep[];
    arguments: Record<string, unknown>;
    /** The tool to call; `shell` is whichever command tool the request offers (`bash`, or `powershell` on Windows). */
    tool: "apply_patch" | "find_files" | "list" | "outline" | "plan" | "process" | "read_file" | "search" | "shell" | "write_file";
}

/** What the server saw of one request, for a test to check. */
export interface SeenRequest {
    /** The `Authorization` header as sent; empty when none. */
    authorization: string;
    /** Long sessions only: true when the conversation holds the summary a compaction committed (`SCRIPTED_SUMMARY`): a summary that was asked for and then accepted. */
    carriesSummary?: boolean;
    /** Long sessions only: the request's size as the server counts it (the characters of every message, tool call and tool definition, over three). */
    estimatedTokens?: number;
    model: string;
    path: string;
    /** Long sessions only: true when the server refused the request as over the window. */
    refused?: boolean;
    /** The step this request was answered with: the number of tool results in the conversation (a long session: its cursor, one past the highest call number the conversation holds). */
    step: number;
    /** The content of every tool result in the conversation, in order. */
    toolResults: string[];
    /** The names of the tools the request offered the model. */
    tools: string[];
}

export interface ScriptedRoute {
    /** The base URL the agent is given (`OPENAI_BASE_URL`). */
    baseUrl: string;
    /** The context window the agent is told of (`NEORE_AGENT_CONTEXT`), when the script enforces one: the model's own list cannot say it, the agent starts the route's model as a typed id. */
    contextTokens?: number;
    release: () => void;
}

export interface ScriptedModel {
    close: () => Promise<void>;
    requests: () => SeenRequest[];
    /** The address for one run of `task`. `workdir` is the run's working copy: with it, a request that offers `apply_patch` is answered with a patch against what is there. */
    route: (task: EvalTask, workdir?: string) => ScriptedRoute;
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

/** The tool and the command of the background step: it prints a line and then waits, so the stop at the end is what ends it. */
export const PROCESS_TOOL = "process";
export const SCRIPTED_BACKGROUND = "echo neore-eval-background; sleep 60";

/** The id the agent gives the first process of a session. */
const FIRST_PROCESS = "p1";

/**
 * The plain script regrouped as a model that makes several calls in one reply would: the look and the reads of every file of the answer
 * in one reply, then the command, then every write in one reply (a file must be read before it is replaced, so the reads come first). The
 * same calls, so the check decides as before. What this measures is replies, not overlap: the reads run at the same time, but the agent
 * asks about each write and runs the writes one after the other, so a task with many files saves model replies and little else.
 */
const togetherOf = (plain: ScriptedStep[]): ScriptedStep[] => {
    const named = (tool: ScriptedStep["tool"]): ScriptedStep[] => plain.filter((step) => step.tool === tool);
    const [look] = named("list");
    const [command] = named("shell");
    const [firstWrite, ...otherWrites] = named("write_file");

    return [
        { ...look, alongside: named("read_file") },
        command,
        ...(firstWrite === undefined ? [] : [{ ...firstWrite, alongside: otherWrites }]),
    ];
};

/**
 * The plain script of a task for an agent that offers the `s4b` arm. A task tagged `parallel` makes its independent calls in the same
 * reply (`togetherOf`); one tagged `long-running` starts a process after the command and works while it runs, then reads its output and
 * stops it; any other task is the plain script, as the arm changes nothing there.
 */
export const withProcess = (task: EvalTask, plain: ScriptedStep[]): ScriptedStep[] => {
    const script = task.tags.includes("parallel") ? togetherOf(plain) : plain;

    if (!task.tags.includes("long-running")) {
        return script;
    }

    const afterCommand = script.findIndex((step) => step.tool === "shell") + 1;

    return [
        ...script.slice(0, afterCommand),
        { arguments: { action: "start", command: SCRIPTED_BACKGROUND }, tool: PROCESS_TOOL },
        ...script.slice(afterCommand),
        { arguments: { action: "read", id: FIRST_PROCESS }, tool: PROCESS_TOOL },
        { arguments: { action: "stop", id: FIRST_PROCESS }, tool: PROCESS_TOOL },
    ];
};

/** Every call of a script, the ones made in one reply included, in the order the model makes them. */
export const callsOf = (script: ReadonlyArray<ScriptedStep>): ScriptedStep[] => script.flatMap((step) => [step, ...(step.alongside ?? [])]);

/** The reply a conversation with `done` tool results is at: the step whose calls start there (none once the script is over). */
const replyAt = (script: ReadonlyArray<ScriptedStep>, done: number): ScriptedStep | undefined => {
    let consumed = 0;

    for (const step of script) {
        if (consumed === done) {
            return step;
        }

        consumed += 1 + (step.alongside?.length ?? 0);
    }

    return undefined;
};

type PatchChange = { content: string; path: string } | { edits: { new_string: string; old_string: string }[]; path: string };

/** The names of the tools the `s4a` arm adds, as the agent offers them (`arms.ts` declares the same list). */
export const PATCH_TOOL = "apply_patch";
export const SEARCH_TOOL = "search";
export const FIND_TOOL = "find_files";
export const OUTLINE_TOOL = "outline";
export const PLAN_TOOL = "plan";

/** The files the agent's `outline` has rules for (`device-core/src/agent/toolkit/outline.rs`). */
const OUTLINABLE = /\.(?:rs|pyi?|[cm]?[jt]sx?|md|markdown)$/iu;

/** A line of `text` the search can look for: the first one with something in it, not too short to be the only hit and not too long to quote. */
const searchableLine = (text: string): string | undefined => text.split("\n").map((line) => line.trim()).find((line) => line.length >= 6 && line.length <= 80);

/**
 * The script of a task for an agent that offers the `s4a` arm's tools: the look, the command, the checklist and the outline on the tasks
 * tagged for them, a search for a line of a file the patch changes, and one patch with a change for each file of the reference answer that differs from the working copy. A file the copy has is
 * replaced by naming its whole text; one it lacks is created.
 */
export const patchScriptOf = (task: EvalTask, workdir: string): ScriptedStep[] => {
    const solution = path.join(task.dir, "solution");
    const changes = filesUnder(solution).flatMap((file): PatchChange[] => {
        const wanted = readFileSync(path.join(solution, file), "utf8");
        const present = path.join(workdir, file);

        if (!existsSync(present)) {
            return [{ content: wanted, path: file }];
        }

        const current = readFileSync(present, "utf8");

        return current === wanted ? [] : [{ edits: [{ new_string: wanted, old_string: current }], path: file }];
    });

    const changed = changes.filter((change): change is Extract<PatchChange, { edits: unknown }> => "edits" in change).map((change) => change.path);
    const line = [...changed, ...filesUnder(workdir).filter((file) => !file.startsWith("."))].map((file) => searchableLine(readFileSync(path.join(workdir, file), "utf8"))).find((found) => found !== undefined);

    const outlined = task.tags.includes("outline") ? changed.find((file) => OUTLINABLE.test(file)) : undefined;
    const checklist = changes.map((change, index) => {
        return { content: `Change ${change.path}`, priority: "high", status: index === 0 ? "in_progress" : "pending" };
    });

    return [
        { arguments: { pattern: "*" }, tool: FIND_TOOL },
        { arguments: { command: SCRIPTED_COMMAND }, tool: "shell" },
        ...(task.tags.includes("plan") && checklist.length > 0 ? [{ arguments: { entries: [...checklist, { content: "Run the checks", status: "pending" }] }, tool: PLAN_TOOL } as const] : []),
        ...(outlined === undefined ? [] : [{ arguments: { path: outlined }, tool: OUTLINE_TOOL } as const]),
        { arguments: { pattern: line ?? "" }, tool: SEARCH_TOOL },
        ...(changes.length === 0 ? [] : [{ arguments: { changes }, tool: PATCH_TOOL } as const]),
    ];
};

export interface ChatMessage {
    content?: unknown;
    role?: string;
    tool_call_id?: string;
    tool_calls?: { function?: { arguments?: string; name?: string } }[];
}

export interface ChatRequest {
    max_completion_tokens?: number;
    max_tokens?: number;
    messages?: ChatMessage[];
    model?: string;
    tools?: { function?: { name?: string } }[];
}

export const contentText = (content: unknown): string => {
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

/** A request of a run, parsed once for whoever answers it. */
export interface ScriptedRequest {
    body: ChatRequest;
    messages: ChatMessage[];
    /** The names of the tools the request offered the model. */
    offered: string[];
    /** The command tool the request offers (`bash`, or `powershell` on Windows). */
    shellTool: string | undefined;
    /** The content of every tool result in the conversation, in order. */
    toolResults: string[];
}

/** What a run's responder says to one request: frames to stream, or (a refusal body, sent with HTTP 400) a provider's error. `extra` is added to what the model records of the request. */
export interface Answer {
    extra?: Partial<SeenRequest>;
    frames?: unknown[];
    refusal?: unknown;
    step: number;
}

/** The one function a run holds: it answers every request of that run. */
export type Responder = (request: ScriptedRequest) => Answer;

/** A responder of a run's own, in place of the task's usual script, and the context window the agent is told of when the responder holds it to one. */
export interface CustomRoute {
    contextTokens?: number;
    respond: Responder;
}

/** The frames of an answer: one tool call, or the closing text when the script is over, then the usage. */
export const answerFrames = (step: ScriptedStep | undefined, index: number, shellTool: string | undefined, text = "Done.", promptTokens?: number): unknown[] => {
    const usage = { choices: [], usage: { completion_tokens: COMPLETION_TOKENS, prompt_tokens: promptTokens ?? PROMPT_TOKENS_BASE + PROMPT_TOKENS_STEP * index } };

    if (step === undefined) {
        return [{ choices: [{ delta: { content: text, role: "assistant" }, finish_reason: null, index: 0 }] }, { choices: [{ delta: {}, finish_reason: "stop", index: 0 }] }, usage];
    }

    // One call, or several when the step has calls alongside it: they share one reply, each with its own id and position.
    const calls = [step, ...(step.alongside ?? [])].map((entry, position) => {
        const name = entry.tool === "shell" ? (shellTool ?? "bash") : entry.tool;

        return { function: { arguments: JSON.stringify(entry.arguments), name }, id: `call_${String(index)}_${String(position)}`, index: position, type: "function" };
    });

    return [
        { choices: [{ delta: { role: "assistant", tool_calls: calls }, finish_reason: null, index: 0 }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
        usage,
    ];
};

const SHELL_TOOLS = new Set(["bash", "powershell"]);

/** The script of a run for the tools its agent offers: the patch script when it offers `apply_patch`, the plain one around a background process when it offers `process`. */
const scriptFor = (offered: string[], scripted: { patch: ScriptedStep[] | undefined; plain: ScriptedStep[]; task: EvalTask }): ScriptedStep[] => {
    if (offered.includes(PATCH_TOOL) && scripted.patch !== undefined) {
        return scripted.patch;
    }

    return offered.includes(PROCESS_TOOL) ? withProcess(scripted.task, scripted.plain) : scripted.plain;
};

const ROUTE = /^\/run\/(\d+)\/v1\/(models|chat\/completions)$/u;

/** One model of the list `GET /models` answers; `pricing` is US dollars per token, as an OpenAI-compatible gateway lists it. */
export interface ListedModel {
    id: string;
    pricing?: { completion: number | string; prompt: number | string };
}

/** Other models first, the route's own among them and unpriced: the agent must still ask for the route's model, and price it from the route. */
export const DEFAULT_MODELS: ReadonlyArray<ListedModel> = [{ id: "scripted-other-small" }, { id: "scripted" }, { id: "scripted-other-large" }];

export interface ScriptedModelOptions {
    /** A responder for some runs, in place of the usual script (`undefined`: the task is answered as usual). It may write into the working copy the run is given. */
    custom?: (task: EvalTask, workdir: string | undefined) => CustomRoute | undefined;
    models?: ReadonlyArray<ListedModel>;
}

/** The usual script of a task: the look, the command, the reads and writes of the reference answer; for an agent that offers `apply_patch`, one patch; for one that offers `process`, the plain script around a background process. */
const usualResponder =
    (task: EvalTask, plain: ScriptedStep[], patch: ScriptedStep[] | undefined): Responder =>
    (request) => {
        const index = request.toolResults.length;
        // The tools are fixed for the life of an agent, so one run is answered from one script throughout.
        const script = scriptFor(request.offered, { patch, plain, task });

        return { frames: answerFrames(replyAt(script, index), index, request.shellTool), step: index };
    };

/** Starts the server on a free loopback port. */
export const startScriptedModel = async (options: ScriptedModelOptions = {}): Promise<ScriptedModel> => {
    const responders = new Map<string, Responder>();
    const seen: SeenRequest[] = [];
    let runs = 0;

    const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
        const match = ROUTE.exec(pathname);
        const respond = match === null ? undefined : responders.get(match[1]);

        if (match === null || respond === undefined) {
            response.writeHead(404).end();

            return;
        }

        if (match[2] === "models") {
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: options.models ?? DEFAULT_MODELS }));

            return;
        }

        const body = JSON.parse(await readBody(request)) as ChatRequest;
        const messages = body.messages ?? [];
        const toolResults = messages.filter((message) => message.role === "tool").map((message) => contentText(message.content));
        const offered = body.tools?.map((tool) => tool.function?.name ?? "") ?? [];
        const answer = respond({ body, messages, offered, shellTool: offered.find((name) => SHELL_TOOLS.has(name)), toolResults });

        seen.push({ authorization: request.headers.authorization ?? "", model: body.model ?? "", path: pathname, step: answer.step, toolResults, tools: offered, ...answer.extra });

        if (answer.refusal === undefined) {
            sendStream(response, answer.frames ?? []);
        } else {
            response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify(answer.refusal));
        }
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
        route: (task, workdir) => {
            runs += 1;

            const id = String(runs);

            const custom = options.custom?.(task, workdir);

            responders.set(id, custom?.respond ?? usualResponder(task, scriptOf(task), workdir === undefined ? undefined : patchScriptOf(task, workdir)));

            return {
                baseUrl: `http://127.0.0.1:${String(port)}/run/${id}/v1`,
                ...(custom?.contextTokens !== undefined && { contextTokens: custom.contextTokens }),
                release: () => {
                    responders.delete(id);
                },
            };
        },
    };
};
