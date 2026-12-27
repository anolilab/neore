/**
 * A coding agent's form question (`elicitation/create`) through a real scripted agent process (`testing/fake-agent.mjs`, which checks every frame
 * the host writes and what it sends against the SDK's schemas): accepted, declined, ended with the turn, two at once, beside a permission request,
 * a form that asks for a secret, and a form that cannot be posed. The core is replaced by a gate the test answers by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { QuestionRefusedEvent, QuestionRequestEvent, QuestionResolvedEvent, SessionObserver } from "./host-events";
import { AcpManager } from "./manager";
import type { PermissionGate } from "./permission";
import { spawnAgent } from "./process";
import type { QuestionAsk, QuestionGate, QuestionOutcome } from "./question";
import { Scratch } from "./testing/harness";

/** Stands in for the core's queue: records what is asked and lets the test answer it. */
class HandGate implements QuestionGate {
    public readonly asked: QuestionAsk[] = [];

    public readonly withdrawn: string[] = [];

    public sessionsCancelled = 0;

    private readonly waiting = new Map<string, (outcome: QuestionOutcome) => void>();

    public async ask(request: QuestionAsk): Promise<QuestionOutcome> {
        this.asked.push(request);

        return await new Promise((resolve) => {
            this.waiting.set(request.requestId, resolve);
        });
    }

    public cancel(_sessionId: string, requestId: string): boolean {
        this.withdrawn.push(requestId);

        return this.settle(requestId, { outcome: "cancelled" });
    }

    public cancelSession(): void {
        this.sessionsCancelled += 1;

        for (const requestId of this.waiting.keys()) {
            this.settle(requestId, { outcome: "cancelled" });
        }
    }

    public settle(requestId: string, outcome: QuestionOutcome): boolean {
        const resolve = this.waiting.get(requestId);

        this.waiting.delete(requestId);
        resolve?.(outcome);

        return resolve !== undefined;
    }

    public get waitingCount(): number {
        return this.waiting.size;
    }
}

type Told =
    | { kind: "ended" }
    | { kind: "permission_requested" }
    | { kind: "permission_resolved" }
    | { event: QuestionRefusedEvent; kind: "refused" }
    | { event: QuestionRequestEvent; kind: "requested" }
    | { event: QuestionResolvedEvent; kind: "resolved" }
    | { kind: "session_ended" };

const recorder = () => {
    const told: Told[] = [];
    const observer: SessionObserver = {
        permissionRequested: () => {
            told.push({ kind: "permission_requested" });
        },
        permissionResolved: () => {
            told.push({ kind: "permission_resolved" });
        },
        questionRefused: (_session, _turn, event) => {
            told.push({ event, kind: "refused" });
        },
        questionRequested: (_session, _turn, event) => {
            told.push({ event, kind: "requested" });
        },
        questionResolved: (_session, _turn, event) => {
            told.push({ event, kind: "resolved" });
        },
        sessionEnded: () => {
            told.push({ kind: "session_ended" });
        },
        sessionOpened: () => {},
        text: () => {},
        thought: () => {},
        tool: () => {},
        turnEnded: () => {
            told.push({ kind: "ended" });
        },
        turnStarted: () => {},
    };

    return { observer, told };
};

// A test starts real agent processes, and the machine they run on may be busy: nothing here is timed to the second.
vi.setConfig({ testTimeout: 60_000 });

/** Polls until the answer is the expected one; generous, since an agent is a real process. */
const eventually = <Value>(read: () => Value) => expect.poll(read, { timeout: 30_000 });

let scratch: Scratch;
let manager: AcpManager;
let gate: HandGate;
let told: Told[];

const allowAll: PermissionGate = {
    ask: async () => {
        return { optionId: "allow", outcome: "selected" };
    },
    cancelRequest: () => false,
    cancelSession: () => {},
};

const make = (options: { env?: Record<string, string>; permissions?: PermissionGate; withoutQuestions?: boolean } = {}): AcpManager => {
    const recording = recorder();

    told = recording.told;

    return new AcpManager({
        appVersion: "9.9.9",
        // Every agent here answers a cancel. One that is only slow to, on a busy machine, must not be ended for it.
        cancelGraceMs: 10_000,
        ...(options.permissions !== undefined && { gate: options.permissions }),
        hostInfo: () => {
            return { folderId: "f1", folderLabel: "neore" };
        },
        observer: recording.observer,
        onChange: () => {},
        plan: (_key, folder) => scratch.plan(options.env ?? {}, folder),
        ...(options.withoutQuestions !== true && { questions: gate }),
        spawn: spawnAgent,
        startupTimeoutMs: 8000,
    });
};

const idle = (id: string) => expect.poll(() => manager.snapshot(id).status, { timeout: 20_000 }).toBe("idle");

/** Starts a session and a turn whose prompt names what the scripted agent does. */
const run = async (prompt: string, target: AcpManager = manager): Promise<string> => {
    const id = await target.startSession("fake", "Fake", scratch.work);

    await idle(id);
    target.send(id, prompt);

    return id;
};

const replyOf = (id: string): string => manager.snapshot(id).turns.at(-1)?.text ?? "";

/** What the agent was answered with: the JSON after `answer:` in its reply. */
const answerSeenBy = (id: string): Record<string, unknown> => {
    const text = replyOf(id);

    return JSON.parse(text.slice(text.indexOf("answer:") + "answer:".length)) as Record<string, unknown>;
};

const kinds = (): string[] => told.map((entry) => entry.kind);

beforeEach(() => {
    scratch = new Scratch();
    gate = new HandGate();
    manager = make();
});

afterEach(() => {
    manager.killAll();
    scratch.dispose();
});

const BASIC_ANSWERS = [
    { id: "f0", value: "Ada" },
    { id: "f1", value: [1] },
    { id: "f2", value: 4 },
    { id: "f3", value: [1, 0] },
    { id: "f4", value: true },
];

describe("a question in a turn", () => {
    it("is offered to an agent only by a session, as the form capability, and never by a connection that signs in", async () => {
        const id = await run("hello");

        await idle(id);
        await eventually(() => replyOf(id)).toContain("Hello");

        const initialize = (): Record<string, unknown>[] =>
            scratch
                .log()
                .flatMap((entry) =>
                    entry.received?.method === "initialize"
                        ? [(entry.received.params as { clientCapabilities: Record<string, unknown> }).clientCapabilities]
                        : [],
                );

        expect(initialize().at(-1)).toMatchObject({ elicitation: { form: {} } });
        expect(initialize().at(-1)?.elicitation).not.toHaveProperty("url");

        // A connection opened to sign in offers the link capability and no form; a probe offers neither.
        await manager.withAgent(
            "fake",
            null,
            {
                request: async () => {
                    return { action: "decline" };
                },
            },
            async () => {},
        );
        expect(initialize().at(-1)?.elicitation).toEqual({ url: {} });
        await manager.probe("fake");
        expect(initialize().at(-1)?.elicitation).toBeUndefined();
        expect(scratch.violations()).toEqual([]);
    });

    it("is not offered by a session that has nowhere to ask it", async () => {
        manager.killAll();
        manager = make({ withoutQuestions: true });

        const id = await run("hello");

        await idle(id);
        expect(scratch.log().flatMap((entry) => (entry.received?.method === "initialize" ? [entry.received.params] : []))).toSatisfy(
            (frames: { clientCapabilities: Record<string, unknown> }[]) => frames.every((frame) => frame.clientCapabilities.elicitation === undefined),
        );
    });

    it("asks the person, tells the backend in order, and gives the agent its own keys and constants back when it is answered", async () => {
        const id = await run("question basic");

        await eventually(() => gate.asked.length).toBe(1);

        const [asked] = gate.asked;

        expect(asked).toMatchObject({ agentLabel: "Fake", message: "Which setup?", sessionId: id });
        expect(asked?.fields.map((field) => [field.id, field.kind, field.required])).toEqual([
            ["f0", "text", true],
            ["f1", "choice", true],
            ["f2", "integer", false],
            ["f3", "multi_choice", false],
            ["f4", "boolean", false],
        ]);
        expect(told.map((entry) => entry.kind)).toContain("requested");
        // A waiting question is a turn that is running, so the computer stays awake and a quit asks first, as for a waiting permission request.
        expect(manager.snapshot(id).status).toBe("busy");
        expect(manager.isWorking()).toBe(true);
        gate.settle(asked?.requestId as string, { answers: BASIC_ANSWERS, outcome: "answered" });
        await idle(id);

        expect(answerSeenBy(id)).toEqual({ action: "accept", content: { count: 4, level: "hi", name: "Ada", ok: true, tags: ["b", "a"] } });
        expect(kinds()).toEqual(expect.arrayContaining(["requested", "resolved", "ended"]));
        expect(kinds().indexOf("requested")).toBeLessThan(kinds().indexOf("resolved"));
        expect(kinds().indexOf("resolved")).toBeLessThan(kinds().indexOf("ended"));

        const requested = told.find((entry) => entry.kind === "requested") as { event: QuestionRequestEvent };
        const resolved = told.find((entry) => entry.kind === "resolved") as { event: QuestionResolvedEvent };

        expect(requested.event).toMatchObject({ kind: "question_request", message: "Which setup?", requestId: asked?.requestId });
        expect(resolved.event).toEqual({ answers: BASIC_ANSWERS, kind: "question_resolved", outcome: "answered", requestId: asked?.requestId });
        expect(scratch.violations()).toEqual([]);
    });

    it("tells the backend the answers masked like a typed prompt, and gives the agent what the person typed", async () => {
        manager.killAll();
        manager = make({ env: { MY_API_VALUE: "HUNTER2-VALUE-ABC" } });

        const id = await run("question basic");

        await eventually(() => gate.asked.length).toBe(1);

        const typed = "Ada HUNTER2-VALUE-ABC";

        gate.settle(gate.asked[0]?.requestId as string, { answers: [{ id: "f0", value: typed }, { id: "f2", value: 4 }], outcome: "answered" });
        await idle(id);

        const resolved = told.find((entry) => entry.kind === "resolved") as { event: QuestionResolvedEvent };

        expect(resolved.event.answers).toEqual([
            { id: "f0", value: "Ada ***" },
            { id: "f2", value: 4 },
        ]);
        expect(JSON.stringify(resolved.event)).not.toContain("HUNTER2");
        // The agent was given the answer as typed (its own reply is masked on its way to the thread, so it is read from the frames it received).
        expect(JSON.stringify(scratch.log())).toContain(typed);
    });

    it.each([
        ["declined", "decline"],
        ["cancelled", "cancel"],
        ["expired", "cancel"],
    ] as const)("answers the agent %s with `%s`, and tells the backend how it ended, with no answers", async (outcome, action) => {
        const id = await run("question basic");

        await eventually(() => gate.asked.length).toBe(1);
        gate.settle(gate.asked[0]?.requestId as string, { outcome });
        await idle(id);

        expect(answerSeenBy(id)).toEqual({ action });

        const resolved = told.find((entry) => entry.kind === "resolved") as { event: QuestionResolvedEvent };

        expect(resolved.event).toEqual({ kind: "question_resolved", outcome, requestId: gate.asked[0]?.requestId });
        expect(scratch.violations()).toEqual([]);
    });

    it("builds the content with no prototype for a form whose keys are __proto__ and constructor", async () => {
        const id = await run("question proto");

        await eventually(() => gate.asked.length).toBe(1);
        gate.settle(gate.asked[0]?.requestId as string, {
            answers: [
                { id: "f0", value: "own" },
                { id: "f1", value: "ctor" },
            ],
            outcome: "answered",
        });
        await idle(id);

        const text = replyOf(id);

        expect(text).toContain('"content":{"__proto__":"own","constructor":"ctor"}');
        expect(({} as Record<string, unknown>).own).toBeUndefined();
        expect(scratch.violations()).toEqual([]);
    });

    it("closes a question the turn left open as cancelled before the turn's end, and drops an answer that comes later", async () => {
        const id = await run("questionleave");

        await eventually(() => gate.asked.length).toBe(1);
        await idle(id);

        expect(kinds().filter((kind) => kind === "resolved")).toHaveLength(1);
        expect((told.find((entry) => entry.kind === "resolved") as { event: QuestionResolvedEvent }).event.outcome).toBe("cancelled");
        expect(kinds().indexOf("resolved")).toBeLessThan(kinds().indexOf("ended"));
        // The core was told to drop what the turn left, and a late answer reaches nobody.
        expect(gate.sessionsCancelled).toBeGreaterThan(0);
        expect(gate.settle(gate.asked[0]?.requestId as string, { answers: [], outcome: "answered" })).toBe(false);
        expect(kinds().filter((kind) => kind === "resolved")).toHaveLength(1);
    });

    it("keeps two questions at once apart, and answers each its own", async () => {
        const id = await run("questions");

        await eventually(() => gate.asked.length).toBe(2);

        const [first, second] = gate.asked;

        expect(first?.requestId).not.toBe(second?.requestId);
        // Answered in the other order.
        gate.settle(second?.requestId as string, { outcome: "declined" });
        gate.settle(first?.requestId as string, { answers: BASIC_ANSWERS.slice(0, 2), outcome: "answered" });
        await idle(id);

        const text = replyOf(id);
        const results = JSON.parse(text.slice(text.indexOf("answers:") + "answers:".length)) as Record<string, unknown>[];

        // The agent's own ids are what tie each answer to its request, and the agent sees them in its own order.
        expect(results).toEqual([{ action: "accept", content: { level: "hi", name: "Ada" } }, { action: "decline" }]);
        expect(told.filter((entry) => entry.kind === "resolved")).toHaveLength(2);
        expect(scratch.violations()).toEqual([]);
    });

    it("does not hold up a permission request, which is asked and answered while the question waits", async () => {
        manager.killAll();
        manager = make({ permissions: allowAll });

        const id = await run("questionperm");

        await eventually(() => gate.asked.length).toBe(1);
        // The permission was answered while the question still waits.
        await eventually(() => kinds().includes("permission_resolved")).toBe(true);
        expect(gate.waitingCount).toBe(1);
        expect(manager.snapshot(id).status).toBe("busy");
        gate.settle(gate.asked[0]?.requestId as string, { outcome: "declined" });
        await idle(id);

        const text = replyOf(id);

        const seen: unknown = JSON.parse(text.slice(text.indexOf("answers:") + "answers:".length));

        expect(seen).toEqual([{ action: "decline" }, { optionId: "allow", outcome: "selected" }]);
        expect(scratch.violations()).toEqual([]);
    });

    it("answers the agent cancelled when the agent withdraws the request itself", async () => {
        const id = await run("questionwithdraw");

        await eventually(() => gate.asked.length).toBe(1);
        await idle(id);

        expect(gate.withdrawn).toEqual([gate.asked[0]?.requestId]);
        expect(answerSeenBy(id)).toEqual({ action: "cancel" });
        expect((told.find((entry) => entry.kind === "resolved") as { event: QuestionResolvedEvent }).event.outcome).toBe("cancelled");
        expect(scratch.violations()).toEqual([]);
    });

    it("is cancelled by a Stop, and by the agent ending", async () => {
        const id = await run("question basic");

        await eventually(() => gate.asked.length).toBe(1);
        manager.cancel(id);
        await idle(id);

        expect(gate.sessionsCancelled).toBeGreaterThan(0);
        expect(answerSeenBy(id)).toEqual({ action: "cancel" });
        expect(kinds().filter((kind) => kind === "resolved")).toHaveLength(1);

        const dying = await run("questiondie");

        await eventually(() => manager.snapshot(dying).status).toBe("ended");
        expect(told.filter((entry) => entry.kind === "resolved")).toHaveLength(2);
        expect(gate.waitingCount).toBe(0);
    });

    it("is asked too when no turn is running, in one of the agent's own", async () => {
        const id = await run("questionlate");

        await eventually(() => gate.asked.length).toBe(1);
        expect(manager.snapshot(id)).toMatchObject({ status: "busy", turns: [{ stopReason: "end_turn" }, { own: true }] });

        manager.cancel(id);
        await eventually(() => scratch.log().some((entry) => "lateAnswer" in entry)).toBe(true);
        expect(scratch.log().find((entry) => "lateAnswer" in entry)).toMatchObject({ lateAnswer: { action: "cancel" } });
        await idle(id);
    });
});

describe("a form that is not asked", () => {
    it("declines a form that asks for a secret, tells the backend which fields, and never shows it", async () => {
        const id = await run("question secret");

        await idle(id);

        expect(answerSeenBy(id)).toEqual({ action: "decline" });
        expect(gate.asked).toEqual([]);

        const refused = told.find((entry) => entry.kind === "refused") as { event: QuestionRefusedEvent };

        expect(refused.event).toEqual({ kind: "question_refused", labels: ["Your key"], message: "Sign in", reason: "secret" });
        expect(kinds()).not.toContain("requested");
        expect(scratch.violations()).toEqual([]);
    });

    it("cancels a form it cannot pose, and tells the backend; an unknown optional field is left out and the rest is asked", async () => {
        const id = await run("question unsupported");

        await idle(id);
        expect(answerSeenBy(id)).toEqual({ action: "cancel" });
        expect(gate.asked).toEqual([]);
        expect((told.find((entry) => entry.kind === "refused") as { event: QuestionRefusedEvent }).event).toEqual({
            kind: "question_refused",
            message: "Pick a date range",
            reason: "unsupported",
        });

        const second = await run("question optionalunknown");

        await eventually(() => gate.asked.length).toBe(1);
        expect(gate.asked[0]?.fields).toEqual([{ id: "f0", kind: "text", label: "Name", required: true }]);
        gate.settle(gate.asked[0]?.requestId as string, { answers: [{ id: "f0", value: "x" }], outcome: "answered" });
        await idle(second);
        expect(scratch.violations()).toEqual([]);
    });

    it("declines a link, a request outside a session and a mode it does not know, and asks nobody", async () => {
        for (const kind of ["url", "request", "custom"]) {
            // eslint-disable-next-line no-await-in-loop -- one agent at a time
            const id = await run(`questionodd ${kind}`);

            // eslint-disable-next-line no-await-in-loop
            await idle(id);
            expect(answerSeenBy(id), kind).toEqual({ action: "decline" });
        }

        expect(gate.asked).toEqual([]);
        expect(kinds()).toEqual(expect.not.arrayContaining(["requested"]));
        expect(scratch.violations()).toEqual([]);
    });
});
