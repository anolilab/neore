/**
 * A scripted model: a loopback server that speaks the OpenAI-compatible Chat Completions protocol (`GET /models`, streaming
 * `POST /chat/completions`) and answers every request from a fixed script, so the first-party agent can be started for real, through
 * the core's own start path, with no model, no key and no network beyond 127.0.0.1.
 *
 * What the script does for a task: list the working folder, run one harmless shell command, then for every file of the task's
 * reference answer read it (the agent's write tool refuses to replace a file it has not read) and write the answer over it, and
 * finally say it is done. The task's own check then decides whether the run succeeded, as for a live agent.
 *
 * When the agent offers `apply_patch` (the `s4a` arm, `arms.ts`) the script uses it instead: after the look and the command, ONE patch that
 * changes every file of the reference answer (a file of the working copy as a whole-text replacement, a new file as its content), with no
 * read first. So the arm's tool is run for real, and the same check decides.
 *
 * The loop fixtures (tasks tagged `loop`, the S6 set) are different: after the look and the command, the script takes a failing step over and over (a
 * read of a file that is not there: the same failure on every platform, nothing changed), `LOOP_REPEATS` times, and for the `alternating` tasks one
 * edit that fails two ways in turn, as the file it names is changed and changed back; only then does it write the reference answer. A model that has been
 * told to change approach does (`WARNING_MARK` in a tool result: the loop is left and the answer written), as a real one may; `ignoreWarnings` makes it
 * a model that does not, and `loop: "fix"` one whose failing edit fails with a new message each time because the file changed (a retry after a fix).
 * With the loop guard off the loop runs its length; on, it ends at the warning (the model heeds it), or at the stop (it does not).
 *
 * Each run has its own address (`/run/<n>/v1`), which is how one server serves a task per run. The script is stateless: the step is how many
 * tool results the conversation holds, so a retried request is answered the same way.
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

/** What the loop guard's warning says to do, in either of its two forms (`device-core/src/agent/loop_guard.rs`): the scripted model acts on it. */
export const WARNING_MARK = "change approach";

/** Failing steps in a loop fixture's script. More than the guard's fifth, so a stop is the guard's and not the script's end. */
export const LOOP_REPEATS = 8;

export interface ScriptedStep {
    arguments: Record<string, unknown>;
    /** A step of a failing loop that fails (as against the edit that changes the file it fails on). */
    fails?: true;
    /** A step of a loop fixture's loop: the steps the model leaves when it is told to change approach. */
    loop?: true;
    /** The tool to call; `shell` is whichever command tool the request offers (`bash`, or `powershell` on Windows). */
    tool: "apply_patch" | "edit_file" | "list" | "read_file" | "shell" | "write_file";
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
    /** The names of the tools the request offered the model. */
    tools: string[];
}

export interface ScriptedRoute {
    /** The base URL the agent is given (`OPENAI_BASE_URL`). */
    baseUrl: string;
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

/**
 * How a loop fixture's loop goes on: the same failing read over and over (`repeat`); or, for the `alternating` fixtures, one failing edit that fails two
 * ways in turn because the file it names is toggled between two texts (`repeat` too); or the same failing edit whose file changes each time to a
 * new text, so every failure reads differently (`fix`).
 */
export type LoopKind = "fix" | "repeat";

const LOOP_FILE = "neore-eval-loop-a.txt";

/** The texts the loop's file holds. The failing edit asks for `gamma tree`: against the first there is no close line, against the others it quotes the line it finds. */
const FIX_LINES = ["alpha one", "gamma three", "gamma threes", "gamma threess", "gamma threesss", "gamma threessss"];

const loopStep = (tool: ScriptedStep["tool"], args: Record<string, unknown>, fails = false): ScriptedStep => {
    return { arguments: args, ...(fails && { fails: true as const }), loop: true, tool };
};

const failingEdit = (): ScriptedStep => loopStep("edit_file", { new_string: "x", old_string: "gamma tree", path: LOOP_FILE }, true);

/**
 * The steps of a loop fixture's loop; none for any other task. All of them fail alike on every platform and change nothing, but the edits that
 * set the file: a file that is not there is read, or an edit is asked for text the file does not hold.
 */
export const loopStepsOf = (task: EvalTask, kind: LoopKind = "repeat"): ScriptedStep[] => {
    if (!task.tags.includes("loop")) {
        return [];
    }

    if (kind === "fix") {
        return [
            loopStep("write_file", { content: `${FIX_LINES[0]}\n`, path: LOOP_FILE }),
            ...FIX_LINES.slice(1).flatMap((line, index): ScriptedStep[] => [failingEdit(), loopStep("edit_file", { new_string: line, old_string: FIX_LINES[index], path: LOOP_FILE })]),
        ];
    }

    if (task.tags.includes("alternating")) {
        const [first, second] = FIX_LINES;

        return [
            loopStep("write_file", { content: `${first}\n`, path: LOOP_FILE }),
            ...Array.from({ length: LOOP_REPEATS }, (_, index): ScriptedStep[] => [
                failingEdit(),
                loopStep("edit_file", index % 2 === 0 ? { new_string: second, old_string: first, path: LOOP_FILE } : { new_string: first, old_string: second, path: LOOP_FILE }),
            ]).flat(),
        ];
    }

    return Array.from({ length: LOOP_REPEATS }, () => loopStep("read_file", { path: LOOP_FILE }, true));
};

/** The script of a task: what the reference answer writes, preceded by a look and a command, and for a loop fixture its loop. */
export const scriptOf = (task: EvalTask, loop: LoopKind = "repeat"): ScriptedStep[] => {
    const solution = path.join(task.dir, "solution");

    return [
        { arguments: {}, tool: "list" },
        { arguments: { command: SCRIPTED_COMMAND }, tool: "shell" },
        ...loopStepsOf(task, loop),
        ...filesUnder(solution).flatMap((file): ScriptedStep[] => [
            { arguments: { path: file }, tool: "read_file" },
            { arguments: { content: readFileSync(path.join(solution, file), "utf8"), path: file }, tool: "write_file" },
        ]),
    ];
};

type PatchChange = { content: string; path: string } | { edits: { new_string: string; old_string: string }[]; path: string };

/** The patch tool's name, as the agent offers it. */
export const PATCH_TOOL = "apply_patch";

/**
 * The script of a task for an agent that offers `apply_patch`: the look, the command, and one patch with a change for each file of the
 * reference answer that differs from the working copy. A file the copy has is replaced by naming its whole text; one it lacks is created.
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

    return [{ arguments: {}, tool: "list" }, { arguments: { command: SCRIPTED_COMMAND }, tool: "shell" }, ...(changes.length === 0 ? [] : [{ arguments: { changes }, tool: PATCH_TOOL } as const])];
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
    /** A model that does not change approach when a tool result tells it to: the loop is taken to its end, or to the guard's stop. */
    ignoreWarnings?: boolean;
    /** How a loop fixture's loop goes on; `repeat` by default. */
    loop?: LoopKind;
    models?: ReadonlyArray<ListedModel>;
}

/**
 * The step a model answers with, given how many tool results it has seen and where (if anywhere) one carried the guard's warning: from a warning
 * in the loop the model leaves it and goes on with the answer, so the steps it skipped are the loop's remaining ones.
 */
export const stepAfter = (script: ScriptedStep[], index: number, warnedAt: number): ScriptedStep | undefined => {
    const start = script.findIndex((step) => step.loop === true);
    const end = start + script.filter((step) => step.loop === true).length;

    return start !== -1 && warnedAt >= start && warnedAt < end && index > warnedAt ? script[end + (index - warnedAt - 1)] : script[index];
};

/** Starts the server on a free loopback port. */
export const startScriptedModel = async (options: ScriptedModelOptions = {}): Promise<ScriptedModel> => {
    const scripts = new Map<string, { patch: ScriptedStep[] | undefined; plain: ScriptedStep[] }>();
    const seen: SeenRequest[] = [];
    let runs = 0;

    const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
        const match = ROUTE.exec(pathname);
        const scripted = match === null ? undefined : scripts.get(match[1]);

        if (match === null || scripted === undefined) {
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
        const offered = body.tools?.map((tool) => tool.function?.name ?? "") ?? [];
        const shellTool = offered.find((name) => SHELL_TOOLS.has(name));
        // The tools are fixed for the life of an agent, so one run is answered from one script throughout.
        const script = offered.includes(PATCH_TOOL) && scripted.patch !== undefined ? scripted.patch : scripted.plain;

        seen.push({ authorization: request.headers.authorization ?? "", model: body.model ?? "", path: pathname, step: index, toolResults, tools: offered });
        const warnedAt = options.ignoreWarnings === true ? -1 : toolResults.findIndex((text) => text.includes(WARNING_MARK));

        sendStream(response, answerFrames(stepAfter(script, index, warnedAt), index, shellTool));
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

            scripts.set(id, { patch: workdir === undefined ? undefined : patchScriptOf(task, workdir), plain: scriptOf(task, options.loop) });

            return {
                baseUrl: `http://127.0.0.1:${String(port)}/run/${id}/v1`,
                release: () => {
                    scripts.delete(id);
                },
            };
        },
    };
};
