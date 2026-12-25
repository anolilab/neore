/**
 * The long session of plan 046, S3a, in the ordinary suite: its script, the scripted model's window and the arm's declaration. Nothing here starts
 * an agent; `long-session.eval.ts` runs the real one against it.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { armEnvironment, ARMS, ARMS_VARIABLE, describeArm, parseArms } from "./arms";
import { CAP_FLOOR_BYTES, estimateTokens, LONG_SESSION, longScriptOf, longSessionRoutes, PAD_FOLDER, SCRIPTED_SUMMARY, writePads } from "./long-session";
import { isApproximateCostFrame, watchApproximateCost } from "./runner";
import type { ScriptedModel } from "./scripted-model";
import { scriptOf, startScriptedModel } from "./scripted-model";
import { loadTasks, tasksOfSet } from "./tasks";
import { required, scratchFolders } from "./test-support";
import { toolProblem } from "./workspace";

const tasks = loadTasks();
const long = tasksOfSet(tasks, "s3a");
const scratch = scratchFolders();

describe("the s3a arm is declared once, off by default, and judged on success", () => {
    it("names the set it is judged on, with at least the four tasks the plan holds", () => {
        expect(tasksOfSet(tasks, ARMS.s3a.set).length).toBeGreaterThanOrEqual(4);
    });

    it("is described by what it is judged on: a success difference on its tasks, and turns and tokens only reported", () => {
        expect(describeArm("s3a")).toContain("the paired success difference is judged on the s3a tasks against a bar of 20 points");
        expect(describeArm("s3a")).toContain("turns and tokens are only reported");
        expect(describeArm("s4a")).toContain("the reduction in turns and tokens is judged on the s4a tasks against a bar of 10%");
    });

    it("is carried to the agent as the starter's variable, and only when named", () => {
        expect(parseArms(["s3a"], "x")).toEqual(["s3a"]);
        expect(parseArms(["s4a", "s3a"], "x")).toEqual(["s4a", "s3a"]);
        expect(armEnvironment(["s3a"])).toEqual({ [ARMS_VARIABLE]: "s3a" });
        expect(armEnvironment([])).toEqual({});
    });
});

describe("the agent's marker of an approximate cost", () => {
    const frame = (update: Record<string, unknown>, method = "session/update") => JSON.stringify({ jsonrpc: "2.0", method, params: { sessionId: "s", update } });

    it("is read from a usage update's _meta, and from nothing else the agent could print", () => {
        const marker = { "neore/costApproximate": "cached tokens are priced at the input rate" };

        expect(isApproximateCostFrame(frame({ _meta: marker, sessionUpdate: "usage_update", size: 1, used: 1 }))).toBe(true);
        // The text of a tool result or a message can contain the words; it is not the marker.
        expect(isApproximateCostFrame(frame({ content: { text: "neore/costApproximate", type: "text" }, sessionUpdate: "agent_message_chunk" }))).toBe(false);
        expect(isApproximateCostFrame(frame({ _meta: marker, sessionUpdate: "agent_message_chunk" }))).toBe(false);
        expect(isApproximateCostFrame(frame({ _meta: marker, sessionUpdate: "usage_update" }, "other/method"))).toBe(false);
        expect(isApproximateCostFrame(frame({ sessionUpdate: "usage_update", size: 1, used: 1 }))).toBe(false);
        expect(isApproximateCostFrame("not json neore/costApproximate")).toBe(false);
    });

    it("is found across chunks of the agent's output, by the watcher beside the session, without taking anything the session needs", async () => {
        const { PassThrough } = await import("node:stream");
        const stdout = new PassThrough();
        const seen: string[] = [];
        let found = 0;

        stdout.on("data", (chunk: Buffer) => {
            seen.push(chunk.toString());
        });
        watchApproximateCost({ stdout }, () => {
            found += 1;
        });

        const line = `${frame({ _meta: { "neore/costApproximate": "x" }, sessionUpdate: "usage_update", size: 1, used: 1 })}\n`;

        stdout.write(line.slice(0, 40));
        stdout.write(`${line.slice(40)}${frame({ sessionUpdate: "usage_update", size: 1, used: 2 })}\n`);
        await new Promise((resolve) => {
            setImmediate(resolve);
        });

        expect(found).toBe(1);
        // The session's own reader got every byte.
        expect(seen.join("")).toContain(line.slice(40));
    });
});

describe("the long script of a long-session task", () => {
    const scripts = long.map((task) => {
        return { script: longScriptOf(task), task };
    });

    it("makes 60 tool calls or more (a task whose answer needs more keeps them), over every prompt of the task", () => {
        for (const { script, task } of scripts) {
            expect(script.steps.length, task.id).toBe(Math.max(LONG_SESSION.calls, scriptOf(task).length));
            expect(script.boundaries, task.id).toHaveLength(task.prompts.length - 1);
            expect(task.prompts.length, task.id).toBeGreaterThanOrEqual(3);
        }
    });

    it("keeps every prompt's share of calls well under the agent's 50 calls per prompt, so a compaction (a call of its own) always has room", () => {
        for (const { script, task } of scripts) {
            const edges = [0, ...script.boundaries, script.steps.length];
            const shares = edges.slice(1).map((edge, index) => edge - edges[index]);

            expect(Math.max(...shares), task.id).toBeLessThanOrEqual(30);
            expect(Math.min(...shares), task.id).toBeGreaterThan(0);
        }
    });

    it("writes the whole reference answer, each file read right before it is written and no turn ended between the two", () => {
        for (const { script, task } of scripts) {
            const usual = scriptOf(task).slice(2);
            const isPad = (step: { arguments: Record<string, unknown>; tool: string }): boolean => step.tool === "read_file" && String(step.arguments.path).startsWith(PAD_FOLDER);
            const mine = script.steps.filter((step) => !isPad(step));

            expect(mine.slice(2), task.id).toEqual(usual);

            for (const boundary of script.boundaries) {
                const before = required(script.steps[boundary - 1], "the step before a boundary");

                expect(before.tool === "read_file" && !isPad(before), `${task.id} at ${String(boundary)}`).toBe(false);
            }
        }
    });

    it("pads with files of its own: one over the cap's floor, the rest under it, all different and all read once, all different and all read once", () => {
        for (const { script, task } of scripts) {
            const reads = script.steps.filter((step) => step.tool === "read_file" && String(step.arguments.path).startsWith(PAD_FOLDER)).map((step) => String(step.arguments.path));
            const byName = (a: string, b: string): number => a.localeCompare(b);

            expect(new Set(reads).size, task.id).toBe(reads.length);
            expect(reads.toSorted(byName), task.id).toEqual(script.pads.map((pad) => pad.path).toSorted(byName));
            expect(script.pads.filter((pad) => pad.content.length > CAP_FLOOR_BYTES).map((pad) => pad.path), task.id).toEqual([`${PAD_FOLDER}/pad-0${String(LONG_SESSION.bigAt)}.txt`]);
            expect(new Set(script.pads.map((pad) => pad.content)).size, task.id).toBe(script.pads.length);
        }
    });

    it("puts its padding files in the working copy, apart from the repository's own files", () => {
        const work = scratch("neore-eval-pad-");
        const { script } = required(scripts[0], "a long script");

        writePads(work, script.pads);

        expect(script.pads.every((pad) => readFileSync(path.join(work, pad.path), "utf8") === pad.content)).toBe(true);
        expect(existsSync(path.join(work, PAD_FOLDER))).toBe(true);
    });
});

describe("the scripted model holds a long session to its window", () => {
    const task = required(long[0], "a long-session task");
    const script = longScriptOf(task);
    const call = (index: number) => {
        return { role: "assistant", tool_calls: [{ function: { arguments: JSON.stringify(script.steps[index].arguments), name: "read_file" }, id: `call_${String(index)}` }] };
    };
    const result = (index: number, text = "ok") => {
        return { content: text, role: "tool", tool_call_id: `call_${String(index)}` };
    };
    const toolList = [{ function: { name: "read_file" } }, { function: { name: "bash" } }];

    const ask = async (baseUrl: string, messages: unknown[], tools: unknown[] = toolList, extra: Record<string, unknown> = {}) => {
        const response = await fetch(`${baseUrl}/chat/completions`, {
            body: JSON.stringify({ ...extra, messages, model: "scripted", stream: true, tools }),
            headers: { "content-type": "application/json" },
            method: "POST",
        });

        return { status: response.status, text: await response.text() };
    };

    const withRoute = async <T>(body: (model: ScriptedModel, baseUrl: string, contextTokens: number | undefined) => Promise<T>, windowTokens?: number): Promise<T> => {
        const model = await startScriptedModel({ custom: longSessionRoutes(windowTokens === undefined ? {} : { windowTokens }) });
        const route = model.route(task, scratch("neore-eval-pad-"));

        try {
            return await body(model, route.baseUrl, route.contextTokens);
        } finally {
            route.release();
            await model.close();
        }
    };

    it("announces its window to the agent, the default one or the one it was given", async () => {
        await withRoute(async (_model, _baseUrl, contextTokens) => {
            expect(contextTokens).toBe(LONG_SESSION.windowTokens);
        });
        await withRoute(async (_model, _baseUrl, contextTokens) => {
            expect(contextTokens).toBe(1_000_000);
        }, 1_000_000);
    });

    it("answers a request from the newest tool result it holds, so a compaction that dropped the oldest messages does not rewind the script", async () => {
        await withRoute(async (_model, baseUrl) => {
            const first = await ask(baseUrl, [{ content: "do it", role: "user" }]);
            const compacted = [{ content: "a summary of what was done", role: "user" }, call(20), result(20), { content: "again", role: "user" }, call(21), result(21)];
            const later = await ask(baseUrl, compacted);

            expect(first.text).toContain('"id":"call_0_0"');
            expect(later.text).toContain('"id":"call_22_0"');
            // The same request sent again is answered the same way.
            const again = await ask(baseUrl, compacted);

            expect(again.text).toBe(later.text);
        });
    });

    it("ends a turn with an answer at a boundary once the result before it is in, and goes on from the same cursor when the next prompt arrives", async () => {
        const boundary = required(script.boundaries[0], "a boundary");

        await withRoute(async (_model, baseUrl) => {
            const done = await ask(baseUrl, [{ content: "one", role: "user" }, call(boundary - 1), result(boundary - 1)]);
            const next = await ask(baseUrl, [{ content: "one", role: "user" }, call(boundary - 1), result(boundary - 1), { content: "That part is done.", role: "assistant" }, { content: "two", role: "user" }]);

            expect(done.text).toContain("That part is done.");
            expect(done.text).not.toContain("tool_calls");
            expect(next.text).toContain(`"id":"call_${String(boundary)}_0"`);
        });
    });

    it("answers the one request that offers no tool with a summary, and finishes with an answer once the script is over", async () => {
        await withRoute(async (_model, baseUrl) => {
            const summary = await ask(baseUrl, [{ content: "The earlier part of the session: ...", role: "user" }], []);
            const over = await ask(baseUrl, [{ content: "x", role: "user" }, call(script.steps.length - 1), result(script.steps.length - 1)]);

            expect(summary.text).toContain(SCRIPTED_SUMMARY.slice(0, 40));
            expect(over.text).toContain("Done.");
        });
    });

    it("records a committed summary: a request whose conversation holds the summary text", async () => {
        await withRoute(async (model, baseUrl) => {
            await ask(baseUrl, [{ content: "no summary here", role: "user" }]);
            await ask(baseUrl, [{ content: `The earlier part, restated:\n\n${SCRIPTED_SUMMARY}`, role: "user" }, call(3), result(3)]);

            expect(model.requests().map((request) => request.carriesSummary)).toEqual([false, true]);
        });
    });

    it("refuses a request over the window as a provider does, and records the refusal and the size", async () => {
        await withRoute(async (model, baseUrl) => {
            const big = "x".repeat(LONG_SESSION.windowTokens * 3 + 3000);
            const refused = await ask(baseUrl, [{ content: big, role: "user" }]);
            const fine = await ask(baseUrl, [{ content: "small", role: "user" }]);
            const [first, second] = model.requests();

            expect(refused.status).toBe(400);
            expect(refused.text).toContain("context_length_exceeded");
            expect(fine.status).toBe(200);
            expect([first.refused, second.refused]).toEqual([true, false]);
            expect(first.estimatedTokens).toBeGreaterThan(LONG_SESSION.windowTokens);
            expect(estimateTokens({ messages: [{ content: "abc", role: "user" }], tools: [] })).toBe(Math.ceil((3 + 2) / 3));
        });
    });

    it("counts the reply a request asks room for, as a provider does: a prompt under the window is refused when the reply it may write does not fit with it", async () => {
        await withRoute(async (model, baseUrl) => {
            // A prompt of 40,000 tokens fits a 64,000-token window by itself, and not together with a reply of up to 30,000.
            const prompt = [{ content: "x".repeat(40_000 * 3), role: "user" }];
            const alone = await ask(baseUrl, prompt);
            const withReply = await ask(baseUrl, prompt, toolList, { max_completion_tokens: 30_000 });

            expect([alone.status, withReply.status]).toEqual([200, 400]);
            expect(withReply.text).toContain("context_length_exceeded");
            expect(model.requests().map((request) => request.refused)).toEqual([false, true]);
        });
    });

    it("holds the window it was given: a request the default window refuses passes a roomy one", async () => {
        const big = "x".repeat(LONG_SESSION.windowTokens * 3 + 3000);

        await withRoute(async (model, baseUrl) => {
            const answered = await ask(baseUrl, [{ content: big, role: "user" }]);

            expect(answered.status).toBe(200);
            expect(model.requests()[0].refused).toBe(false);
        }, 1_000_000);
    });

    it("answers an ordinary request with the usual script and records nothing of a window", async () => {
        const model = await startScriptedModel({ custom: longSessionRoutes() });
        const other = required(
            tasks.find((candidate) => !candidate.tags.includes("s3a") && toolProblem(candidate) === undefined),
            "a task that is not a long session",
        );

        try {
            const work = scratch("neore-eval-pad-");
            const route = model.route(other, work);

            expect(route.contextTokens).toBeUndefined();
            expect(existsSync(path.join(work, PAD_FOLDER))).toBe(false);

            const answered = await ask(route.baseUrl, [{ content: "do it", role: "user" }]);
            const [seen] = model.requests();

            expect(answered.text).toContain('"id":"call_0_0"');
            expect(seen).not.toHaveProperty("estimatedTokens");
            expect(seen).not.toHaveProperty("refused");
            expect(seen).not.toHaveProperty("carriesSummary");
            route.release();
        } finally {
            await model.close();
        }
    });

    it("gives a long-session task with no working copy the usual script too: it has nowhere to put its padding", async () => {
        const model = await startScriptedModel({ custom: longSessionRoutes() });

        try {
            expect(model.route(task).contextTokens).toBeUndefined();
        } finally {
            await model.close();
        }
    });
});
