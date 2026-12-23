/**
 * The long session of plan 046, S3a ("a 60-turn scripted session fits the window without a provider error"): a script of 60 tool calls over a task's
 * prompts, for the scripted model (`scripted-model.ts`) to answer, and the window it holds the run to.
 *
 * A task tagged `s3a` runs the reference answer's reads and writes among reads of padding files the model itself puts in the working copy
 * (`.eval-pad/`), sized so that, against the small window the route announces (`LONG_SESSION.windowTokens`), the context passes 60% and 80% of the room in
 * it (the window less what a reply may take: that is what the arm measures against, `device-core/src/agent/acp/fold.rs`). The
 * model enforces that window as a provider does: a request over it is refused with `context_length_exceeded`, and the refusal is recorded. With the
 * s3a arm on the agent folds, compacts and caps and is never refused; with it off, the history grows until it is.
 *
 * The step of the script is read from the conversation, not counted: one past the highest `call_<n>` (or `call_<n>_<position>`) it still holds a result of. A compaction
 * replaces the oldest messages (and with them the oldest results), so a count of results would rewind the script; the newest result is always kept.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Answer, ChatMessage, ChatRequest, CustomRoute, ScriptedModelOptions, ScriptedRequest, ScriptedStep } from "./scripted-model";
import { answerFrames, contentText, scriptOf } from "./scripted-model";
import type { EvalTask } from "./tasks";

/** The long session of plan 046, S3a: the numbers the scripted model holds a run to. They are this module's own, sized from a measured first request. */
export const LONG_SESSION = {
    /** Which filler (1-based) is the big one. */
    bigAt: 3,
    /** A padding file the arm's cap must cut: over `CAP_FLOOR_BYTES`. */
    bigBytes: 48_000,
    /** Tool calls in all (the plan says 60 model calls or more; each prompt also ends in an answer, and a compaction is a call of its own). */
    calls: 60,
    /** One ordinary padding file, about 5,300 tokens by the agent's estimate of three bytes to a token. */
    fillerBytes: 16_000,

    /**
     * The window announced to the agent and enforced by the model, in tokens: small, so that the eight results the agent never folds pass 80% of the room in
     * it (the window less what a reply may take, 16,384 tokens: the model counts that too, as a provider does), and a 48,000-byte file is over the size cap.
     */
    windowTokens: 64_000,
} as const;

/** The least a tool result may be capped to (`device-core`'s `SHELL_RESULT_MAX`: the shell tool's own 30,000-byte limit and 2,048 more): a result under it is never cut. */
export const CAP_FLOOR_BYTES = 32_048;

/** The folder the padding files are put in, inside the working copy. */
export const PAD_FOLDER = ".eval-pad";

/** What the summary call (the one request that offers no tools) is answered with. */
export const SCRIPTED_SUMMARY =
    "The person asked for a sequence of changes to the code, one prompt after another, and gave rules for each (quoted in the restated prompts). The files named in those prompts were read and rewritten with the changes asked for; padding files were read to look around and need not be read again. Nothing failed, no command is left running, and the remaining prompts continue from the files as they are now.";

export interface LongScript {
    /** The cursors (the number of tool calls made so far) at which a prompt's turn ends with an answer, so the next prompt of the task begins. */
    boundaries: number[];
    /** The padding files to put in the working copy, relative paths. */
    pads: { content: string; path: string }[];
    steps: ScriptedStep[];
}

/** Lines of about 90 bytes that differ from one file and one line to the next, to total about `bytes`. */
const padText = (name: string, bytes: number): string => {
    const lines: string[] = [];
    let size = 0;
    let line = 1;

    while (size < bytes) {
        const text = `${name} line ${String(line).padStart(4, "0")}: the scripted session reads this line so the context fills, entry ${String((line * 2_654_435_761 + name.length * 97) % 1_000_003)}`;

        lines.push(text);
        size += text.length + 1;
        line += 1;
    }

    return `${lines.join("\n")}\n`;
};

/**
 * The long session of a task: its usual script (a look, a command, then a read and a write for each file of the reference answer) with padding
 * reads spread between its steps up to `LONG_SESSION.calls` tool calls, and the prompt boundaries placed evenly and never between a solution
 * file's read and its write. The reference answer is written by the end, so the task's own check decides whether the run succeeded.
 */
export const longScriptOf = (task: EvalTask): LongScript => {
    const base = scriptOf(task);
    const fillers = Math.max(LONG_SESSION.calls - base.length, 0);
    const pads = Array.from({ length: fillers }, (_, index) => {
        const name = `pad-${String(index + 1).padStart(2, "0")}.txt`;

        return { content: padText(name, index + 1 === LONG_SESSION.bigAt ? LONG_SESSION.bigBytes : LONG_SESSION.fillerBytes), path: `${PAD_FOLDER}/${name}` };
    });
    // The solution's read/write pairs stay together; the fillers go before each unit, as evenly as they divide.
    const units: ScriptedStep[][] = [[base[0]], [base[1]], ...Array.from({ length: (base.length - 2) / 2 }, (_, index) => base.slice(2 + index * 2, 4 + index * 2))];
    const steps: ScriptedStep[] = [];
    let placed = 0;

    for (const [index, unit] of units.entries()) {
        const upTo = Math.round(((index + 1) * fillers) / units.length);

        for (; placed < upTo; placed += 1) {
            steps.push({ arguments: { path: pads[placed].path }, tool: "read_file" });
        }

        steps.push(...unit);
    }

    for (; placed < fillers; placed += 1) {
        steps.push({ arguments: { path: pads[placed].path }, tool: "read_file" });
    }

    const padPaths = new Set(pads.map((pad) => pad.path));
    const splittable = (cursor: number): boolean => {
        const before = steps[cursor - 1];

        return before.tool !== "read_file" || padPaths.has(String(before.arguments.path));
    };
    const boundaries: number[] = [];

    for (let prompt = 1; prompt < task.prompts.length; prompt += 1) {
        let cursor = Math.round((prompt * steps.length) / task.prompts.length);

        while (cursor < steps.length && !splittable(cursor)) {
            cursor += 1;
        }

        boundaries.push(cursor);
    }

    return { boundaries, pads, steps };
};

/** Puts a long script's padding files into the working copy. */
export const writePads = (workdir: string, pads: LongScript["pads"]): void => {
    mkdirSync(path.join(workdir, PAD_FOLDER), { recursive: true });

    for (const pad of pads) {
        writeFileSync(path.join(workdir, pad.path), pad.content);
    }
};

/** The request's size in tokens as a model with a window would count it: three characters to a token, over every message, tool call and tool definition. */
export const estimateTokens = (body: ChatRequest): number => {
    let characters = JSON.stringify(body.tools ?? []).length;

    const messages = body.messages ?? [];

    for (const message of messages) {
        characters += contentText(message.content).length;

        const calls = message.tool_calls ?? [];

        for (const call of calls) {
            characters += (call.function?.name?.length ?? 0) + (call.function?.arguments?.length ?? 0);
        }
    }

    return Math.ceil(characters / 3);
};

const CALL_ID = /^call_(\d+)(?:_\d+)?$/u;

/** Which tool call a conversation has reached: one past the highest `call_<n>` (or `call_<n>_<position>`) it still holds a result of (a compaction keeps the end whole, so the newest is always there). */
const cursorOf = (messages: ChatMessage[]): number => {
    let cursor = 0;

    for (const message of messages) {
        const match = message.role === "tool" ? CALL_ID.exec(message.tool_call_id ?? "") : null;

        if (match !== null) {
            cursor = Math.max(cursor, Number(match[1]) + 1);
        }
    }

    return cursor;
};

/**
 * One request of a long session. A request over the window is refused as a provider refuses it; the one that offers no tool is the agent asking for a
 * summary; the others are answered from the script at the conversation's cursor, ending a turn at each boundary.
 */
const answerLong = (script: LongScript, request: ScriptedRequest, windowTokens: number): Answer => {
    const cursor = cursorOf(request.messages);
    const estimatedTokens = estimateTokens(request.body);
    // A provider holds the prompt and the reply it may write to the window together.
    const refused = estimatedTokens + (request.body.max_completion_tokens ?? request.body.max_tokens ?? 0) > windowTokens;
    const carriesSummary = request.messages.some((message) => contentText(message.content).includes(SCRIPTED_SUMMARY));
    const extra = { carriesSummary, estimatedTokens, refused };

    if (refused) {
        return {
            extra,
            refusal: {
                error: {
                    code: "context_length_exceeded",
                    message: `This model's maximum context length is ${String(windowTokens)} tokens. However, your messages and the reply you asked for resulted in ${String(estimatedTokens + (request.body.max_completion_tokens ?? request.body.max_tokens ?? 0))} tokens (context_length_exceeded).`,
                },
            },
            step: cursor,
        };
    }

    // The request that offers no tool is the agent asking for a summary of the older part of the session.
    if (request.offered.length === 0) {
        return { extra, frames: answerFrames(undefined, cursor, undefined, SCRIPTED_SUMMARY, estimatedTokens), step: cursor };
    }

    const last = request.messages.at(-1);
    const step = script.steps[cursor];
    // A turn ends with an answer at each boundary, once the result of the call before it is in; a prompt that arrives next goes on from the same cursor.
    const ends = step === undefined || (last?.role === "tool" && script.boundaries.includes(cursor));

    return { extra, frames: answerFrames(ends ? undefined : step, cursor, request.shellTool, step === undefined ? "Done." : "That part is done.", estimatedTokens), step: cursor };
};

/**
 * The long session as a custom route of the scripted model (`ScriptedModelOptions.custom`): for a task tagged `s3a` that is given a working copy, it
 * puts the padding files there and answers from the long script, announcing the window to the agent. `windowTokens` is the window (default
 * `LONG_SESSION.windowTokens`); a large one lets the agent with no arm finish the same script.
 */
export const longSessionRoutes =
    (options: { windowTokens?: number } = {}): NonNullable<ScriptedModelOptions["custom"]> =>
    (task: EvalTask, workdir: string | undefined): CustomRoute | undefined => {
        if (workdir === undefined || !task.tags.includes("s3a")) {
            return undefined;
        }

        const script = longScriptOf(task);
        const windowTokens = options.windowTokens ?? LONG_SESSION.windowTokens;

        writePads(workdir, script.pads);

        return { contextTokens: windowTokens, respond: (request) => answerLong(script, request, windowTokens) };
    };
