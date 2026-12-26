/**
 * A run over real rows: it goes on from wherever it was cut off, runs each step once, takes one side of a branch, stops when asked,
 * and gives up on a step whose worker died. Jobs are only recorded by the queue stub; a test plays the worker.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { createRatelimit } from "../lib/rate-limiter";
import schema from "../schema";
import { ACCOUNT_CLOSED_MESSAGE } from "../tasks/account";
import type { WorkflowEdge, WorkflowNode } from "./core";
import {
    answerStep,
    cancelRun,
    claimStep,
    finishStep,
    readStepRun,
    RESEND_AFTER_MS,
    RUN_LIFETIME_MS,
    startRun,
    STEP_DEADLINE_MS,
    STEP_MESSAGES,
    sweepRuns,
} from "./engine";

// `member` is a `.global()` table the harness does not fill, like `user`: membership is `organizationId:userId` in here.
const { members, pause, users } = vi.hoisted(() => {
    return { members: new Set<string>(), pause: { on: false }, users: new Map<string, { isAnonymous?: boolean }>() };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getMemberByOrganizationAndUser: async (_ctx: unknown, organizationId: string, userId: string) =>
            members.has(`${organizationId}:${userId}`) ? { organizationId, userId } : null,
        getMembersByUserId: async () => [],
        getUser: async (_ctx: unknown, userId: string) => {
            const user = users.get(userId);

            return user ? { _id: userId, ...user } : null;
        },
    };
});

vi.mock("../chat/lib/pause-scope", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../chat/lib/pause-scope")>()), pauseScopeOf: async () => (pause.on ? "all" : undefined) };
});

const USER = "user-a";
const NOW = Date.UTC(2026, 11, 1, 12);

let harness: ReturnType<typeof lunoraTest>;

/** The workflow every run belongs to: a run waiting for a place starts only while its workflow is there. */
let projectId = "";

const node = (id: string, type: string, data: Record<string, unknown> = {}): WorkflowNode => {
    return { data: { label: id, ...data }, id, position: { x: 0, y: 0 }, type };
};

const edge = (source: string, target: string, sourceHandle?: string): WorkflowEdge => {
    return { id: `${source}-${target}`, source, target, ...(sourceHandle && { sourceHandle }) };
};

const runInternal = async (reference: unknown, args: Record<string, unknown>): Promise<any> =>
    await harness.run(async (ctx: any) => await ctx.runMutation(reference, args));

const start = async (nodes: WorkflowNode[], edges: WorkflowEdge[], overrides: Record<string, unknown> = {}): Promise<string> =>
    await runInternal(startRun, { graph: { edges, nodes }, origin: "manual", projectId, userId: USER, ...overrides });

const execution = async (id: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("workflowExecutions", id));

const statuses = async (executionId: string): Promise<Record<string, string>> =>
    await harness.run(async (ctx: any) => {
        const rows = await ctx.db.query("nodeExecutions").collect();

        return Object.fromEntries(rows.filter((row: any) => row.executionId === executionId).map((row: any) => [row.nodeId, row.status]));
    });

/** The steps that have been sent to a worker, in order. */
const sent = (): string[] => jobsQueueMessages.map((message) => (message.body.args as { nodeId: string }).nodeId);

const claim = async (executionId: string, nodeId: string): Promise<string | null> => await runInternal(claimStep, { executionId, nodeId });

const finish = async (executionId: string, nodeId: string, claimId: string, result: Record<string, unknown>): Promise<void> => {
    await runInternal(finishStep, { claimId, executionId, nodeId, result });
};

/** A worker that takes the step and answers `output`. */
const work = async (executionId: string, nodeId: string, output: unknown, usage?: number): Promise<void> => {
    const claimId = await claim(executionId, nodeId);

    expect(claimId).toBeTypeOf("string");
    await finish(executionId, nodeId, claimId!, {
        output,
        success: true,
        ...(usage !== undefined && { usage: { completionTokens: usage, promptTokens: usage, totalTokens: usage * 2 } }),
    });
};

/** prompt, then ai steps `first` and `second`, then out. */
const chain = {
    edges: [edge("prompt", "first"), edge("first", "second"), edge("second", "out")],
    nodes: [node("prompt", "text", { content: "hello", mode: "input" }), node("first", "ai"), node("second", "ai"), node("out", "output")],
};

beforeEach(async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    jobsQueueMessages.length = 0;
    members.clear();
    pause.on = false;
    users.clear();
    users.set(USER, {});
    harness = lunoraTest(schema as never);
    projectId = await harness.run(async (ctx: any) => await ctx.db.insert("projects", { createdAt: NOW, title: "Workflow", updatedAt: NOW, userId: USER }));
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("starting a run", () => {
    it("refuses a workflow that was deleted after its graph was read, and sends no job", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("projects", projectId);
        });

        await expect(start(chain.nodes, chain.edges)).rejects.toThrow("This workflow was deleted");

        expect(jobsQueueMessages).toHaveLength(0);
        const executions = await harness.run(async (ctx: any) => await ctx.db.query("workflowExecutions").collect());

        expect(executions).toHaveLength(0);
    });
});

describe("a run", () => {
    it("runs the steps that only pass data on at once, and sends a job for each step that works", async () => {
        const id = await start(chain.nodes, chain.edges);

        await expect(statuses(id)).resolves.toStrictEqual({ first: "ready", out: "pending", prompt: "completed", second: "pending" });
        expect(sent()).toStrictEqual(["first"]);

        await work(id, "first", "one", 3);

        expect(sent()).toStrictEqual(["first", "second"]);

        await work(id, "second", "two", 4);

        await expect(execution(id)).resolves.toMatchObject({
            result: { out: "two" },
            status: "completed",
            totalUsage: { completionTokens: 7, promptTokens: 7, totalTokens: 14 },
        });
    });

    it("finishes in one go when nothing needs a worker", async () => {
        const id = await start([node("a", "text", { content: "x", mode: "input" }), node("out", "output")], [edge("a", "out")]);

        await expect(execution(id)).resolves.toMatchObject({ result: { out: "x" }, status: "completed" });
        expect(sent()).toStrictEqual([]);
    });

    it("runs a step once however often its job is delivered, and lets only the claim that holds it finish it", async () => {
        const id = await start(chain.nodes, chain.edges);
        const claimId = await claim(id, "first");

        await expect(claim(id, "first")).resolves.toBeNull();
        await finish(id, "first", "another-claim", { output: "stolen", success: true });
        await expect(statuses(id)).resolves.toMatchObject({ first: "running" });

        await finish(id, "first", claimId!, { output: "one", success: true });
        await finish(id, "first", claimId!, { output: "again", success: true });

        expect(sent()).toStrictEqual(["first", "second"]);
        await expect(claim(id, "first")).resolves.toBeNull();
    });

    it("gives a step its wired input last, whichever step finished last", async () => {
        const id = await start(
            [node("left", "ai"), node("right", "ai"), node("onRight", "ai"), node("join", "ai")],
            [edge("right", "onRight"), edge("left", "join"), edge("onRight", "join")],
        );

        await work(id, "right", "right");
        await work(id, "onRight", "on right");
        await work(id, "left", "left");
        await claim(id, "join");

        const run = await harness.run(async (ctx: any) => await ctx.runQuery(readStepRun, { executionId: id, nodeId: "join" }));

        expect(run.outputs.map(([source]: [string]) => source)).toStrictEqual(["right", "left", "onRight"]);
        expect(run.variables).toMatchObject({ left: "left", onright: "on right" });

        await runInternal(cancelRun, { executionId: id, userId: USER });
    });

    it("takes one side of a branch and runs a join that a live side still reaches", async () => {
        const check = node("check", "branch", { branches: [{ id: "true", predicate: { left: "input", op: "eq", right: "yes" } }, { id: "false" }] });
        const id = await start(
            [node("ask", "ai"), check, node("yes", "ai"), node("no", "ai"), node("join", "output")],
            [edge("ask", "check"), edge("check", "yes", "output-0"), edge("check", "no", "output-1"), edge("yes", "join"), edge("no", "join")],
        );

        await work(id, "ask", "no");

        await expect(statuses(id)).resolves.toMatchObject({ check: "completed", no: "ready", yes: "skipped" });

        await work(id, "no", "done");

        await expect(execution(id)).resolves.toMatchObject({ result: { join: "done" }, status: "completed" });
    });

    it("fails with its first failed step, keeps what a parallel step still brings, and starts nothing more", async () => {
        const id = await start([node("bad", "ai"), node("slow", "ai"), node("after", "ai")], [edge("slow", "after")]);
        const bad = await claim(id, "bad");
        const slow = await claim(id, "slow");

        await finish(id, "bad", bad!, { error: "No model", success: false });

        await expect(execution(id)).resolves.toMatchObject({ error: "No model", status: "failed" });

        await finish(id, "slow", slow!, { output: "kept", success: true });

        await expect(statuses(id)).resolves.toStrictEqual({ after: "cancelled", bad: "failed", slow: "completed" });
        await expect(execution(id)).resolves.toMatchObject({ status: "failed" });
    });

    it("fails a run whose results are too large together", async () => {
        const graph = {
            edges: ["a", "b", "c"].map((name) => edge(name, `out-${name}`)),
            nodes: ["a", "b", "c"].flatMap((name) => [node(name, "ai"), node(`out-${name}`, "output")]),
        };
        const id = await start(graph.nodes, graph.edges);

        for (const name of ["a", "b", "c"]) {
            await work(id, name, "a".repeat(190 * 1024));
        }

        await expect(execution(id)).resolves.toMatchObject({ error: STEP_MESSAGES.resultTooLarge, status: "failed" });
    });

    it("fails a step whose result is too large to hand on", async () => {
        const id = await start(chain.nodes, chain.edges);

        await work(id, "first", "a".repeat(201 * 1024));

        await expect(execution(id)).resolves.toMatchObject({ error: STEP_MESSAGES.outputTooLarge, status: "failed" });
    });
});

describe("typed inputs and results", () => {
    const declared = { properties: { count: { type: "number" }, topic: { type: "string" } }, required: ["topic"], type: "object" };

    it("hands the inputs to the steps after the input step", async () => {
        const id = await start(
            [node("in", "input", { schema: declared }), node("text", "text", { mode: "transform", template: "On {{topic}}" }), node("out", "output")],
            [edge("in", "text"), edge("text", "out")],
            { inputs: { topic: "tides" }, variables: { topic: "tides" } },
        );

        await expect(execution(id)).resolves.toMatchObject({ inputs: { topic: "tides" }, result: { out: "On tides" }, status: "completed" });
    });

    it("reads a model's JSON answer as the result's type, and fails a result that does not fit it", async () => {
        const typed = [node("first", "ai"), node("out", "output", { schema: declared })];
        const good = await start(typed, [edge("first", "out")]);

        await work(good, "first", '```json\n{"topic":"tides","count":2,"extra":true}\n```');
        await expect(execution(good)).resolves.toMatchObject({ result: { out: { count: 2, topic: "tides" } }, status: "completed" });

        const bad = await start(typed, [edge("first", "out")]);

        await work(bad, "first", "no json here");
        await expect(execution(bad)).resolves.toMatchObject({ error: "The result does not fit its type: must be an object", status: "failed" });
    });
});

describe("a run that was cut off", () => {
    it("goes on after its worker was lost between two steps", async () => {
        const id = await start(chain.nodes, chain.edges);

        await work(id, "first", "one");
        // The Worker restarts here: the job of `second` is gone with it.
        jobsQueueMessages.length = 0;

        vi.setSystemTime(NOW + RESEND_AFTER_MS - 1);
        await expect(runInternal(sweepRuns, {})).resolves.toStrictEqual({ nextDueAt: NOW + RESEND_AFTER_MS });
        expect(sent()).toStrictEqual([]);

        vi.setSystemTime(NOW + RESEND_AFTER_MS);
        await runInternal(sweepRuns, {});
        expect(sent()).toStrictEqual(["second"]);

        await work(id, "second", "two");
        await expect(execution(id)).resolves.toMatchObject({ result: { out: "two" }, status: "completed" });
    });

    it("gives up on a step whose worker died, without running it again, and ignores its late answer", async () => {
        const id = await start(chain.nodes, chain.edges);
        const claimId = await claim(id, "first");

        jobsQueueMessages.length = 0;
        vi.setSystemTime(NOW + STEP_DEADLINE_MS);
        await runInternal(sweepRuns, {});

        expect(sent()).toStrictEqual([]);
        await expect(execution(id)).resolves.toMatchObject({ error: STEP_MESSAGES.lost, status: "failed" });

        await finish(id, "first", claimId!, { output: "late", success: true });
        await expect(statuses(id)).resolves.toMatchObject({ first: "failed", second: "cancelled" });
    });

    it("ends a run still open after its lifetime", async () => {
        const id = await start(chain.nodes, chain.edges);

        vi.setSystemTime(NOW + RUN_LIFETIME_MS);
        await runInternal(sweepRuns, {});

        await expect(execution(id)).resolves.toMatchObject({ error: STEP_MESSAGES.runTooLong, status: "failed" });
    });
});

describe("a step that waits", () => {
    const ask = (data: Record<string, unknown> = {}) => {
        return {
            edges: [edge("draft", "ask"), edge("ask", "out")],
            nodes: [
                node("draft", "text", { content: "the draft", mode: "input" }),
                node("ask", "ask", { choices: ["Yes", "No"], question: "Send {{draft}}?", ...data }),
                node("out", "output"),
            ],
        };
    };
    const answer = async (executionId: string, given: Record<string, unknown>, userId = USER): Promise<any> =>
        await runInternal(answerStep, { answer: given, executionId, nodeId: "ask", userId });
    const inbox = async (): Promise<any[]> => await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect());

    it("asks its owner once, without the question or the workflow's name in the notice, and takes the first answer", async () => {
        const { edges, nodes } = ask();
        const id = await start(nodes, edges);

        await expect(statuses(id)).resolves.toMatchObject({ ask: "waiting", out: "pending" });

        const notices = await inbox();

        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({ link: `/workflow/${projectId}/runs/${id}`, title: "Workflow", type: "ask_user", userId: USER });
        expect(JSON.stringify(notices)).not.toContain("draft");

        await expect(answer(id, { choice: "Yes" }, "someone-else")).resolves.toMatchObject({ outcome: "not_found" });
        await expect(answer(id, { choice: "Maybe" })).resolves.toMatchObject({ outcome: "invalid" });
        await expect(answer(id, { text: "Sure" })).resolves.toMatchObject({ outcome: "invalid" });
        await expect(answer(id, { choice: "Yes" })).resolves.toMatchObject({ outcome: "answered" });
        await expect(answer(id, { choice: "No" })).resolves.toMatchObject({ outcome: "closed" });

        await expect(execution(id)).resolves.toMatchObject({ result: { out: { answered: true, choice: "Yes" } }, status: "completed" });
    });

    it("fails the run when nobody answers in time, or goes on when the step says so", async () => {
        const strict = await start(ask({ timeoutHours: 1 }).nodes, ask().edges);
        const lenient = await start(ask({ onTimeout: "continue", timeoutHours: 1 }).nodes, ask().edges);

        vi.setSystemTime(NOW + 60 * 60 * 1000);
        await runInternal(sweepRuns, {});

        await expect(execution(strict)).resolves.toMatchObject({ error: STEP_MESSAGES.unanswered, status: "failed" });
        await expect(execution(lenient)).resolves.toMatchObject({ result: { out: { answered: false } }, status: "completed" });
        await expect(answer(strict, { choice: "Yes" })).resolves.toMatchObject({ outcome: "closed" });
    });

    it("takes the time an early answer left over off the run's lifetime again", async () => {
        const id = await start(ask().nodes, ask().edges);

        vi.setSystemTime(NOW + 60_000);
        await answer(id, { choice: "Yes" });

        await expect(execution(id)).resolves.toMatchObject({ deadlineAt: NOW + 60_000 + RUN_LIFETIME_MS });
    });

    it("ends each question once when two of one run time out together", async () => {
        const id = await start([node("a", "ask", { question: "A?", timeoutHours: 1 }), node("b", "ask", { question: "B?", timeoutHours: 1 })], []);

        vi.setSystemTime(NOW + 60 * 60 * 1000);
        await runInternal(sweepRuns, {});

        // Which of the two comes first is not decided: they are due together.
        const { a, b } = await statuses(id);

        expect([a, b]).toStrictEqual(expect.arrayContaining(["cancelled", "failed"]));
        await expect(execution(id)).resolves.toMatchObject({ error: STEP_MESSAGES.unanswered, status: "failed" });
    });

    it("closes the question when its run is stopped", async () => {
        const id = await start(ask().nodes, ask().edges);

        await runInternal(cancelRun, { executionId: id, userId: USER });

        await expect(execution(id)).resolves.toMatchObject({ status: "cancelled" });
        await expect(answer(id, { choice: "Yes" })).resolves.toMatchObject({ outcome: "closed" });
    });

    it("goes on by the clock with what was wired into it, and the time it waits does not count against the run", async () => {
        const days = 20 * 24 * 60;
        const id = await start(
            [node("draft", "text", { content: "the draft", mode: "input" }), node("wait", "wait", { minutes: days, mode: "duration" }), node("out", "output")],
            [edge("draft", "wait"), edge("wait", "out")],
        );
        const due = NOW + days * 60 * 1000;

        vi.setSystemTime(due - 1);
        await expect(runInternal(sweepRuns, {})).resolves.toStrictEqual({ nextDueAt: due });
        await expect(statuses(id)).resolves.toMatchObject({ wait: "waiting" });

        vi.setSystemTime(due);
        await runInternal(sweepRuns, {});
        await expect(execution(id)).resolves.toMatchObject({ result: { out: "the draft" }, status: "completed" });
    });

    it("does not wait for a time that has passed", async () => {
        const id = await start([node("wait", "wait", { mode: "until", until: "2020-01-01T00:00:00Z" })], []);

        await expect(execution(id)).resolves.toMatchObject({ status: "completed" });
    });
});

describe("the charge of an agent step", () => {
    const agent = { edges: [], nodes: [node("agent", "agent", { prompt: "Go" })] };
    const used = async (): Promise<number> =>
        await harness.run(async (ctx: any) => {
            const { remaining } = await createRatelimit("tasks/dailyRuns:free", ctx.db).getRemaining(USER);

            return 10 - remaining;
        });

    it("is taken once, with the claim, and kept when the step used something", async () => {
        const id = await start(agent.nodes, agent.edges);

        await expect(used()).resolves.toBe(0);

        const claimId = await claim(id, "agent");

        await claim(id, "agent");
        await expect(used()).resolves.toBe(1);

        await finish(id, "agent", claimId!, { error: "No", refund: false, success: false });
        await expect(used()).resolves.toBe(1);
    });

    it("goes back once when the step failed before it used anything", async () => {
        const id = await start(agent.nodes, agent.edges);
        const claimId = await claim(id, "agent");

        await finish(id, "agent", claimId!, { error: "No", refund: true, success: false });
        await finish(id, "agent", claimId!, { error: "No", refund: true, success: false });

        await expect(used()).resolves.toBe(0);
    });

    it("is refused when the day's runs are used up, before the agent starts", async () => {
        for (let index = 0; index < 10; index += 1) {
            const id = await start(agent.nodes, agent.edges);
            const claimId = await claim(id, "agent");

            await finish(id, "agent", claimId!, { output: "done", success: true });
        }

        const id = await start(agent.nodes, agent.edges);

        await expect(claim(id, "agent")).resolves.toBeNull();
        await expect(execution(id)).resolves.toMatchObject({ error: STEP_MESSAGES.dailyLimit, status: "failed" });
    });

    it("refuses a guest", async () => {
        users.set(USER, { isAnonymous: true });

        const id = await start(agent.nodes, agent.edges);

        await expect(claim(id, "agent")).resolves.toBeNull();
        await expect(execution(id)).resolves.toMatchObject({ error: STEP_MESSAGES.anonymousAgent });
    });
});

describe("a run repeated from a step", () => {
    const finishedChain = async (): Promise<string> => {
        const id = await start(chain.nodes, chain.edges);

        await work(id, "first", "one", 3);
        await work(id, "second", "two", 4);
        jobsQueueMessages.length = 0;

        return id;
    };

    it("keeps the results before the step, works again from it, and leaves the earlier run as it was", async () => {
        const earlier = await finishedChain();
        const id = await start(chain.nodes, chain.edges, { repeat: { executionId: earlier, nodeId: "second" } });

        await expect(statuses(id)).resolves.toStrictEqual({ first: "completed", out: "pending", prompt: "completed", second: "ready" });
        expect(sent()).toStrictEqual(["second"]);

        await work(id, "second", "two again", 5);

        await expect(execution(id)).resolves.toMatchObject({ result: { out: "two again" }, status: "completed", totalUsage: { totalTokens: 10 } });
        await expect(execution(earlier)).resolves.toMatchObject({ result: { out: "two" }, totalUsage: { totalTokens: 14 } });
    });

    it("still takes the inputs of a webhook's run for a stranger's when a person repeats it", async () => {
        const single = [node("first", "ai")];
        const earlier = await start(single, [], { inputs: { topic: "tides" }, origin: "webhook" });

        await work(earlier, "first", "one");

        const id = await start(single, [], { inputs: { topic: "tides" }, repeat: { executionId: earlier, nodeId: "first" } });
        const run = await harness.run(async (ctx: any) => await ctx.runQuery(readStepRun, { executionId: id, nodeId: "first" }));

        expect(run.untrustedInputs).toBe(true);
    });

    it("goes on from the person's version of a result without running that step", async () => {
        const id = await start(chain.nodes, chain.edges, { repeat: { executionId: await finishedChain(), nodeId: "first", output: "my own" } });

        await expect(statuses(id)).resolves.toMatchObject({ first: "completed", second: "ready" });

        const run = await harness.run(async (ctx: any) => await ctx.runQuery(readStepRun, { executionId: id, nodeId: "second" }));

        expect(run.outputs.at(-1)).toStrictEqual(["first", "my own"]);
    });

    it("decides a branch again only when the step is before it", async () => {
        const check = node("check", "branch", { branches: [{ id: "true", predicate: { left: "ask", op: "eq", right: "yes" } }, { id: "false" }] });
        const nodes = [node("ask", "ai"), check, node("yes", "ai"), node("no", "ai")];
        const edges = [edge("ask", "check"), edge("check", "yes", "output-0"), edge("check", "no", "output-1")];
        const earlier = await start(nodes, edges);

        await work(earlier, "ask", "no");
        await work(earlier, "no", "done");

        const same = await start(nodes, edges, { repeat: { executionId: earlier, nodeId: "no" } });
        const turned = await start(nodes, edges, { repeat: { executionId: earlier, nodeId: "ask", output: "yes" } });

        await expect(statuses(same)).resolves.toMatchObject({ no: "ready", yes: "skipped" });
        await expect(statuses(turned)).resolves.toMatchObject({ no: "skipped", yes: "ready" });
    });
});

describe("a run nobody started by hand", () => {
    it.each([
        ["success", { output: "done", success: true }],
        ["failure", { error: "No", success: false }],
    ])("tells its owner of its %s once, and one started by hand does not", async (outcome, result) => {
        const single = [node("first", "ai")];

        for (const origin of ["manual", "schedule"]) {
            const id = await start(single, [], { origin });

            await finish(id, "first", (await claim(id, "first"))!, result);
        }

        const notices = await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect());

        expect(notices.map((row: any) => [row.type, row.outcome])).toStrictEqual([["trigger", outcome]]);
    });
});

describe("limits", () => {
    const single = { edges: [], nodes: [node("first", "ai")] };
    const open = async (id: string): Promise<string> => {
        const { status } = await execution(id);

        return status;
    };

    it("queues a person's fourth open run, and starts it when one ends", async () => {
        const ids = [];

        for (let index = 0; index < 4; index += 1) {
            ids.push(await start(single.nodes, single.edges));
        }

        await expect(Promise.all(ids.map(async (id) => await open(id)))).resolves.toStrictEqual(["running", "running", "running", "pending"]);
        await expect(claim(ids[3]!, "first")).resolves.toBeNull();

        // Somebody else on the same database is not held up by it.
        await expect(start(single.nodes, single.edges, { userId: "user-b" }).then(open)).resolves.toBe("running");

        await work(ids[1]!, "first", "done");
        await expect(open(ids[3]!)).resolves.toBe("running");
        await expect(statuses(ids[3]!)).resolves.toStrictEqual({ first: "ready" });
    });

    it("refuses a run once 20 wait, and a stopped queued run gives its place back", async () => {
        const ids = [];

        for (let index = 0; index < 23; index += 1) {
            ids.push(await start(single.nodes, single.edges));
        }

        await expect(start(single.nodes, single.edges)).rejects.toThrow(STEP_MESSAGES.tooManyQueued);

        await runInternal(cancelRun, { executionId: ids[22]!, userId: USER });
        await expect(start(single.nodes, single.edges).then(open)).resolves.toBe("pending");
    });

    it("holds a step whose shared limit is full, and sends it when a step ends", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("workflowPools", { limit: 2, name: "search", userId: USER }));

        const id = await start(
            ["a", "b", "c", "free"].map((name) => node(name, "ai", name === "free" ? {} : { pool: "search" })),
            [],
        );
        const first = await claim(id, "a");

        await claim(id, "b");
        await expect(claim(id, "c")).resolves.toBeNull();
        await expect(statuses(id)).resolves.toMatchObject({ c: "ready" });
        await expect(claim(id, "free")).resolves.toBeTypeOf("string");

        jobsQueueMessages.length = 0;
        await finish(id, "a", first!, { output: "done", success: true });
        expect(sent()).toStrictEqual(["c"]);
        await expect(claim(id, "c")).resolves.toBeTypeOf("string");
    });

    it("sends the held step that fits, not an older one that a different limit still holds", async () => {
        const agents = ["a", "b", "c", "d"].map((name) => node(name, "agent", { prompt: "Go" }));
        const id = await start([...agents, node("x", "ai", { pool: "one" }), node("y", "ai", { pool: "one" })], []);

        for (const name of ["a", "b", "c"]) {
            await claim(id, name);
        }

        const x = await claim(id, "x");

        await expect(claim(id, "d")).resolves.toBeNull();
        await expect(claim(id, "y")).resolves.toBeNull();

        jobsQueueMessages.length = 0;
        await finish(id, "x", x!, { output: "done", success: true });

        expect(sent()).toStrictEqual(["y"]);
    });

    it("runs at most three agent steps at once, and does not charge the one it holds", async () => {
        const id = await start(
            ["a", "b", "c", "d"].map((name) => node(name, "agent", { prompt: "Go" })),
            [],
        );

        for (const name of ["a", "b", "c"]) {
            await expect(claim(id, name)).resolves.toBeTypeOf("string");
        }

        await expect(claim(id, "d")).resolves.toBeNull();

        const left = await harness.run(async (ctx: any) => await createRatelimit("tasks/dailyRuns:free", ctx.db).getRemaining(USER));

        expect(left).toMatchObject({ remaining: 7 });
    });
});

describe("stopping and holding", () => {
    it("starts nothing after a cancel, and is cancelled once the running step has finished", async () => {
        const id = await start(chain.nodes, chain.edges);
        const claimId = await claim(id, "first");

        await expect(runInternal(cancelRun, { executionId: id, userId: "someone-else" })).resolves.toBeNull();
        await expect(runInternal(cancelRun, { executionId: id, userId: USER })).resolves.toBe(true);
        await expect(execution(id)).resolves.toMatchObject({ status: "cancelling" });

        await finish(id, "first", claimId!, { output: "one", success: true });

        await expect(execution(id)).resolves.toMatchObject({ status: "cancelled" });
        await expect(statuses(id)).resolves.toStrictEqual({ first: "completed", out: "cancelled", prompt: "completed", second: "cancelled" });
        expect(sent()).toStrictEqual(["first"]);
        await expect(runInternal(cancelRun, { executionId: id, userId: USER })).resolves.toBe(false);
    });

    it("refuses the job of a step whose run was cancelled meanwhile", async () => {
        const id = await start(chain.nodes, chain.edges);

        await runInternal(cancelRun, { executionId: id, userId: USER });

        await expect(execution(id)).resolves.toMatchObject({ status: "cancelled" });
        await expect(claim(id, "first")).resolves.toBeNull();
    });

    it("holds a step while everything is paused, and lets it be claimed after", async () => {
        const id = await start(chain.nodes, chain.edges);

        pause.on = true;
        await expect(claim(id, "first")).resolves.toBeNull();
        await expect(statuses(id)).resolves.toMatchObject({ first: "ready" });

        pause.on = false;
        await expect(claim(id, "first")).resolves.toBeTypeOf("string");
    });

    it("fails at the next step once its owner is suspended, whatever the step, and does not count against its trigger", async () => {
        const id = await start(chain.nodes, chain.edges, { origin: "schedule", triggerId: "trigger-1" });

        await work(id, "first", "one");
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert(
                    "user",
                    { _id: USER, banned: true, createdAt: 1, email: "a@example.com", emailVerified: true, name: "Ada", updatedAt: 1 },
                    { allowExplicitId: true },
                ),
        );

        await expect(claim(id, "second")).resolves.toBeNull();
        await expect(execution(id)).resolves.toMatchObject({ error: ACCOUNT_CLOSED_MESSAGE, status: "failed" });
        // It says nothing about the trigger that started it, so it does not bring the trigger nearer to its pause.
        expect(harness.scheduler.list().find((job) => job.args.triggerId === "trigger-1")?.args).toMatchObject({ counts: false, status: "failed" });
    });

    it("holds a step of an account a directory closed, for the pause that is on its way, also when it is suspended too", async () => {
        const id = await start(chain.nodes, chain.edges);

        await harness.run(async (ctx: any) => {
            const ada = { banned: true, createdAt: 1, email: "ada@acme.com", emailVerified: true, name: "Ada", updatedAt: 1 };
            const organizationId = await ctx.db.insert("organization", { createdAt: 1, name: "Acme", slug: "acme" });
            const row = { active: false, address: ada.email, createdAt: 1, domain: "acme.com", organizationId, updatedAt: 1, userId: USER };

            await ctx.db.insert("user", { _id: USER, ...ada }, { allowExplicitId: true });
            await ctx.db.insert("organizationDomains", { createdAt: 1, domain: "acme.com", organizationId, token: "t", verifiedDomain: "acme.com" });
            await ctx.db.insert("scimUsers", { ...row, userName: "ada", userNameKey: "ada" });
        });

        await expect(claim(id, "first")).resolves.toBeNull();
        await expect(statuses(id)).resolves.toMatchObject({ first: "ready" });
        await expect(execution(id)).resolves.toMatchObject({ status: "running" });
    });

    it("fails at the next step once its owner has left the organization", async () => {
        members.add(`org-1:${USER}`);

        const id = await start(chain.nodes, chain.edges, { organizationId: "org-1" });

        await work(id, "first", "one");
        members.clear();

        await expect(claim(id, "second")).resolves.toBeNull();
        await expect(execution(id)).resolves.toMatchObject({ error: LEFT_ORGANIZATION_MESSAGE, status: "failed" });
    });
});
