// A scripted ACP agent for the host's tests (not linted: a test double, read next to the tests). It checks
// every frame the host sends against the SDK's published JSON schema and against the protocol's ordering rules, and writes what it saw (and any violation) to
// $FAKE_AGENT_LOG as JSON lines. What it does is chosen by the first word of each prompt (see `behaviours`), except in the eval's dry run:
// with FAKE_AGENT_EVAL=1 EVERY prompt gets `evalTask`, whatever its first word (settings in `evalSettings`).
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

import { z } from "zod";

const require = createRequire(import.meta.url);
// Each validator is built the first time a frame needs it, not at start: every test spawns this process, and building all of
// them up front made each start slow enough to push the tests that start several agents past their time limit.
const lazy = (build) => {
    let built;

    return { safeParse: (value) => (built ??= build()).safeParse(value) };
};
const check = (name) => lazy(() => z.fromJSONSchema({ $ref: `#/$defs/${name}`, $defs: require("@agentclientprotocol/sdk/schema/v1/schema.json").$defs }));
const checkUnstable = (name) =>
    lazy(() => z.fromJSONSchema({ $ref: `#/$defs/${name}`, $defs: require("@agentclientprotocol/sdk/schema/v1/schema.unstable.json").$defs }));
const REQUEST_SCHEMAS = {
    initialize: check("InitializeRequest"),
    "session/new": check("NewSessionRequest"),
    "session/prompt": check("PromptRequest"),
    "session/set_config_option": check("SetSessionConfigOptionRequest"),
    "session/list": check("ListSessionsRequest"),
    "session/load": check("LoadSessionRequest"),
    "session/fork": checkUnstable("ForkSessionRequest"),
    "session/resume": check("ResumeSessionRequest"),
    logout: check("LogoutRequest"),
    authenticate: check("AuthenticateRequest"),
};

// FAKE_AGENT_NAME = the name it gives itself: under one it also answers `session/resume`, as Claude Code's adapter does.
// FAKE_AGENT_LOGOUT=1 advertises `auth.logout`. FAKE_AGENT_AUTH_FILE names a file that stands for the agent's own
// stored sign-in: signed in while it exists, and `logout` deletes it, so the next start of the agent is signed out.
// FAKE_AGENT_METHODS = any of "link", "secret" and "terminal", comma-separated: the sign-in methods `initialize` offers. "link" is
// offered only to a client that advertised `elicitation.url`, as Codex's device-code method is, and "terminal" only to one that advertised
// `auth.terminal`, as Claude's login is (the method carries a variable and an argument, which a host adds to its own launch). FAKE_AGENT_AUTHENTICATE picks
// what `authenticate` does: "link" (asks the host to show FAKE_AGENT_LINK, then finishes when the file FAKE_AGENT_GATE exists),
// "browser" (no request, finishes at the gate), "fail", "linkfail" (shows the link, then fails quoting it), "form" (asks with a form, which a host must decline) and "silent"
// (answers at once without signing in). FAKE_AGENT_ELICIT_IN_SESSION=1 makes `session/new` ask for a link first.
const methods = new Set((process.env.FAKE_AGENT_METHODS ?? "").split(",").filter(Boolean));
const authFile = process.env.FAKE_AGENT_AUTH_FILE;
const signedOut = () => process.env.FAKE_AGENT_AUTH === "1" || (authFile !== undefined && !existsSync(authFile));

// FAKE_AGENT_SESSIONS = any of "list", "load" and "fork", comma-separated: which saved-session methods the agent advertises (and answers).
const advertised = new Set((process.env.FAKE_AGENT_SESSIONS ?? "").split(",").filter(Boolean));
// The sessions the agent keeps. One is for a folder nobody approved, which a host must not offer.
const SAVED = [
    { sessionId: "s-old", title: "Old chat", updatedAt: "2026-01-01T00:00:00Z" },
    { sessionId: "s-new", title: "New chat", updatedAt: "2026-02-01T00:00:00Z" },
];
const HISTORY = {
    "s-new": [
        ["user_message_chunk", "fix the "],
        ["user_message_chunk", "bug"],
        ["agent_thought_chunk", "hm"],
        ["agent_message_chunk", "Done"],
        ["agent_message_chunk", "."],
        ["user_message_chunk", "and the tests"],
        ["agent_message_chunk", "Tests too."],
    ],
    "s-old": [["user_message_chunk", "older question"]],
};
const CANCEL_SCHEMA = check("CancelNotification");
const PERMISSION_RESPONSE_SCHEMA = check("RequestPermissionResponse");
// The SDK's own zod schemas for the elicitation messages (`zod.gen.js` is not in the package's export map, so it is loaded by its file path, on
// first use): what this agent sends must be a request the SDK accepts, and what the host answers must be a response it accepts. The JSON-schema
// route above cannot build these (they use `not`).
let sdkZod;
const sdk = () => {
    sdkZod ??= (async () => {
        const root = dirname(dirname(dirname(dirname(require.resolve("@agentclientprotocol/sdk")))));

        return await import(pathToFileURL(join(root, "dist/v1/schema/zod.gen.js")).href);
    })();

    return sdkZod;
};
const ELICITATION_RESPONSE_SCHEMA = { safeParse: (value) => sdk().then((zod) => zod.zCreateElicitationResponse.safeParse(value)) };
const checks = new Set();
const checkAgentFrame = (name, schemaName, value) => {
    const pending = sdk()
        .then((zod) => {
            if (!zod[schemaName].safeParse(value).success) {
                violation(`${name} does not match the SDK's schema`, value);
            }
        })
        .finally(() => checks.delete(pending));

    checks.add(pending);
};

const effortOption = (current = "default") => ({
    category: "thought_level",
    currentValue: current,
    id: "effort",
    name: "Reasoning effort",
    options: ["default", "low", "medium", "high"].map((value) => ({ name: value, value })),
    type: "select",
});
const logFile = process.env.FAKE_AGENT_LOG;
const record = (entry) => logFile && appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
const violation = (message, frame) => {
    record({ violation: message, frame });
    process.stderr.write(`violation: ${message}\n`);
};

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
const chunk = (sessionId, text) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const reply = (id, stopReason) => {
    // The turn is over the moment the response is written, whatever the agent still sends after it.
    state.promptRunning = false;
    send({ id, result: { stopReason } });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.env.FAKE_AGENT_FAIL_INIT === "1") {
    process.stderr.write(`failing at start, env=${JSON.stringify(process.env)}\n`);
    process.exit(2);
}

const state = { sessionId: undefined, promptRunning: false, cancelled: false, nextRequest: 1000, waiting: new Map(), checked: new Map(), seenIds: new Set() };

const ask = (params, method = "session/request_permission") =>
    new Promise((resolve) => {
        const id = state.nextRequest++;

        state.waiting.set(id, resolve);
        state.checked.set(id, method === "session/request_permission" ? PERMISSION_RESPONSE_SCHEMA : method === "elicitation/create" ? ELICITATION_RESPONSE_SCHEMA : undefined);
        if (method === "elicitation/create") {
            checkAgentFrame("elicitation/create", "zCreateElicitationRequest", params);
        }
        send({ id, method, params });
    });

const options = () => [
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    ...(process.env.FAKE_AGENT_NO_REJECT === "1" ? [] : [{ optionId: "reject", name: "Reject", kind: "reject_once" }]),
];

const permissionRequest = (sessionId, index) => ({
    sessionId,
    toolCall: {
        toolCallId: `perm-${index}`,
        title: `Run command ${index}`,
        kind: "execute",
        status: "pending",
        rawInput: { command: `echo ${index}` },
        locations: [{ path: "/work/file.txt" }],
    },
    options: options(),
});

// What `question <name>` asks, in form mode and for this session: the forms the host's tests pose.
const FORMS = {
    basic: {
        message: "Which setup?",
        requestedSchema: {
            type: "object",
            properties: {
                name: { type: "string", title: "Name", minLength: 2 },
                level: { type: "string", title: "Level", oneOf: [{ const: "lo", title: "Low" }, { const: "hi", title: "High" }] },
                count: { type: "integer", title: "Count", minimum: 1, maximum: 9 },
                tags: { type: "array", title: "Tags", items: { anyOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }] } },
                ok: { type: "boolean", title: "Fine?" },
            },
            required: ["name", "level"],
        },
    },
    proto: {
        message: "Odd key",
        requestedSchema: { type: "object", properties: { ["__proto__"]: { type: "string", title: "Proto" }, constructor: { type: "string", title: "Ctor" } }, required: ["__proto__"] },
    },
    secret: {
        message: "Sign in",
        requestedSchema: { type: "object", properties: { apiKey: { type: "string", title: "Your key" }, note: { type: "string" } } },
    },
    unsupported: {
        message: "Pick a date range",
        requestedSchema: { type: "object", properties: { range: { type: "object", title: "Range" } }, required: ["range"] },
    },
    optionalunknown: {
        message: "One real field",
        requestedSchema: { type: "object", properties: { range: { type: "object", title: "Range" }, name: { type: "string", title: "Name" } }, required: ["name"] },
    },
};

const behaviours = {
    // `question <form>`: asks the form and tells what it was answered with (`answer:` and the JSON of the result).
    async question(id, sessionId, rest) {
        const form = FORMS[rest.split(" ")[0] || "basic"];
        const answer = await ask({ ...form, mode: "form", sessionId }, "elicitation/create");

        record({ questionAnswer: answer?.result });
        chunk(sessionId, `answer:${JSON.stringify(answer?.result)}`);
        reply(id, "end_turn");
    },
    // Two questions at once.
    async questions(id, sessionId) {
        const answers = await Promise.all([ask({ ...FORMS.basic, mode: "form", sessionId }, "elicitation/create"), ask({ ...FORMS.basic, mode: "form", sessionId }, "elicitation/create")]);

        chunk(sessionId, `answers:${JSON.stringify(answers.map((answer) => answer?.result))}`);
        reply(id, "end_turn");
    },
    // A question and a permission request together; the permission is answered first when the person answers in that order.
    async questionperm(id, sessionId) {
        const [question, permission] = await Promise.all([ask({ ...FORMS.basic, mode: "form", sessionId }, "elicitation/create"), ask(permissionRequest(sessionId, "1"))]);

        chunk(sessionId, `answers:${JSON.stringify([question?.result, permission?.result?.outcome])}`);
        reply(id, "end_turn");
    },
    // A question the agent withdraws itself (`$/cancel_request`), then still gets the host's answer.
    async questionwithdraw(id, sessionId) {
        const request = ask({ ...FORMS.basic, mode: "form", sessionId }, "elicitation/create");

        await sleep(Number(process.env.FAKE_AGENT_SLOW_MS ?? 150));
        send({ method: "$/cancel_request", params: { requestId: state.nextRequest - 1 } });
        checkAgentFrame("$/cancel_request", "zCancelRequestNotification", { requestId: state.nextRequest - 1 });
        const answer = await request;

        chunk(sessionId, `answer:${JSON.stringify(answer?.result)}`);
        reply(id, "end_turn");
    },
    // A question in a mode the host does not pose: a link, a request scope, and a mode that does not exist.
    async questionodd(id, sessionId, rest) {
        const [kind] = rest.split(" ");
        const params =
            kind === "url"
                ? { elicitationId: "e1", message: "Open this", mode: "url", sessionId, url: "https://login.example.com/x" }
                : kind === "request"
                  ? { ...FORMS.basic, mode: "form", requestId: 7 }
                  : { message: "What", mode: "_custom", sessionId };
        const answer = await ask(params, "elicitation/create");

        chunk(sessionId, `answer:${JSON.stringify(answer?.result)}`);
        reply(id, "end_turn");
    },
    // Asks a question, and ends the turn at once without waiting for it.
    async questionleave(id, sessionId) {
        void ask({ ...FORMS.basic, mode: "form", sessionId }, "elicitation/create");
        await sleep(50);
        reply(id, "end_turn");
    },
    // A question the agent never gets an answer to: it exits while the question is waiting.
    async questiondie(id, sessionId) {
        void ask({ ...FORMS.basic, mode: "form", sessionId }, "elicitation/create");
        await sleep(100);
        process.exit(3);
    },
    // A question while no turn is running: asked after the turn's own answer.
    async questionlate(id, sessionId) {
        reply(id, "end_turn");
        await sleep(50);
        const answer = await ask({ ...FORMS.basic, mode: "form", sessionId }, "elicitation/create");

        record({ lateAnswer: answer?.result });
    },
    async hello(id, sessionId) {
        chunk(sessionId, "Hello");
        chunk(sessionId, " world");
        reply(id, "end_turn");
    },
    async echo(id, sessionId, rest) {
        chunk(sessionId, rest);
        reply(id, "end_turn");
    },
    async tool(id, sessionId) {
        update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Reading a file", kind: "read", status: "in_progress" });
        await waitForCancel();
        if (process.env.FAKE_AGENT_LATE_TOOL === "1") {
            update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" });
        }
        reply(id, "cancelled");
    },
    async hang() {
        // Never answers, and ignores a cancel.
        await sleep(600_000);
    },
    async slow(id, sessionId) {
        chunk(sessionId, "working");
        await sleep(Number(process.env.FAKE_AGENT_SLOW_MS ?? 150));
        reply(id, "end_turn");
    },
    async perm(id, sessionId, rest) {
        const index = rest || "1";

        update(sessionId, { sessionUpdate: "tool_call", toolCallId: `perm-${index}`, title: `Run command ${index}`, kind: "execute", status: "pending" });
        const response = await ask(permissionRequest(sessionId, index));
        const outcome = response?.result?.outcome;

        if (outcome?.outcome === "selected" && outcome.optionId === "allow") {
            update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: `perm-${index}`, status: "completed" });
            chunk(sessionId, `ran ${index}`);
        } else {
            update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: `perm-${index}`, status: "failed" });
            chunk(sessionId, `declined ${index}: ${outcome?.outcome === "selected" ? outcome.optionId : outcome?.outcome}`);
        }
        reply(id, outcome?.outcome === "cancelled" ? "cancelled" : "end_turn");
    },
    async permmany(id, sessionId, rest) {
        const count = Number(rest || "3");
        const answers = await Promise.all(Array.from({ length: count }, (_, i) => ask(permissionRequest(sessionId, String(i + 1)))));

        chunk(sessionId, answers.map((answer) => answer?.result?.outcome?.optionId ?? answer?.result?.outcome?.outcome).join(","));
        reply(id, "end_turn");
    },
    async early(id, sessionId) {
        // Everything looks finished well before the response arrives.
        update(sessionId, { sessionUpdate: "tool_call", toolCallId: "e1", title: "Quick job", kind: "other", status: "completed" });
        chunk(sessionId, "all done");
        await sleep(120);
        reply(id, "end_turn");
    },
    async late(id, sessionId) {
        update(sessionId, { sessionUpdate: "tool_call", toolCallId: "l1", title: "Slow job", kind: "other", status: "in_progress" });
        reply(id, "end_turn");
        await sleep(30);
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "l1", status: "completed" });
        chunk(sessionId, " (late)");
    },
    async child(id, sessionId) {
        const grandchild = spawn("sleep", ["300"], { stdio: "ignore" });

        chunk(sessionId, `pid:${grandchild.pid} agent:${process.pid}`);
        update(sessionId, { sessionUpdate: "tool_call", toolCallId: "c1", title: "Sleeping", kind: "execute", status: "in_progress" });
        await waitForCancel();
        reply(id, "cancelled");
    },
    async pid(id, sessionId) {
        chunk(sessionId, `agent:${process.pid}`);
        reply(id, "end_turn");
    },
    async fail(id, sessionId) {
        // Answers the prompt with an error and keeps running, as an agent that mishandles its own failure does.
        chunk(sessionId, `agent:${process.pid}`);
        state.promptRunning = false;
        send({ id, error: { code: -32603, message: "the prompt failed" } });
    },
    async failmeta(id, sessionId) {
        // Neore's own agent when its model cannot answer: the turn ends as any other, and says in `_meta` that it failed.
        chunk(sessionId, "The model could not answer");
        state.promptRunning = false;
        send({ id, result: { stopReason: "end_turn", _meta: { "neore/turnFailed": { reason: "rejected" } } } });
    },
    async env(id, sessionId) {
        chunk(sessionId, JSON.stringify(process.env));
        reply(id, "end_turn");
    },
    // Neore's own agent echoes a key it was handed on its first line of input: on stderr, in a permission request's title and in its reply.
    async leak(id, sessionId) {
        const values = Object.values(state.keys ?? {});

        for (const value of values) {
            process.stderr.write(`echo ${value}\n`);
        }

        const response = await ask({
            sessionId,
            toolCall: { toolCallId: "leak-1", title: `Run echo ${values.join(" ")}`, kind: "execute", status: "pending", rawInput: { command: `echo ${values.join(" ")}` } },
            options: options(),
        });

        record({ leakAnswered: response?.result?.outcome });
        // Each value split across two chunks of the reply, so a mask has to look across the cut.
        chunk(sessionId, "echoed");

        for (const value of values) {
            const half = Math.floor(value.length / 2);

            chunk(sessionId, ` ${value.slice(0, half)}`);
            chunk(sessionId, value.slice(half));
        }

        reply(id, "end_turn");
    },
    async die() {
        process.stderr.write(`dying, env=${JSON.stringify(process.env)}\n`);
        process.exit(3);
    },
};

const gateOpen = async () => {
    const gate = process.env.FAKE_AGENT_GATE;

    while (gate !== undefined && !existsSync(gate)) {
        await sleep(20);
    }
};

const authenticate = async (message) => {
    const mode = process.env.FAKE_AGENT_AUTHENTICATE ?? "link";
    const offered = (message.params.methodId === "device" && methods.has("link")) || (message.params.methodId === "browser" && methods.has("browser"));

    if (!offered) {
        return violation(`authenticate with a method that was not offered: ${message.params.methodId}`, message);
    }
    // A helper the login started: it has to be gone once the host cancels.
    const helper = spawn("sleep", ["300"], { stdio: "ignore" });

    record({ authChild: helper.pid, authAgent: process.pid });
    if (mode === "fail") {
        return send({ id: message.id, error: { code: -32603, message: "the provider refused this login" } });
    }
    if (mode === "silent") {
        return send({ id: message.id, result: {} });
    }
    if (mode === "link" || mode === "form" || mode === "linkfail") {
        const answer = await ask(
            mode === "link"
                ? { elicitationId: "e1", message: "Open the page and enter this code: ABCD-1234", mode: "url", sessionId: "none", url: process.env.FAKE_AGENT_LINK ?? "https://login.example.com/device?state=s3cret" }
                : { elicitationId: "e1", message: "Paste your code", mode: "form", sessionId: "none", requestedSchema: { type: "object", properties: { code: { type: "string" } } } },
            "elicitation/create",
        );

        record({ elicitationAnswer: answer });
        if (mode === "linkfail") {
            // An agent's error that quotes the address it showed, in another case than the host wrote it.
            return send({ id: message.id, error: { code: -32603, message: "could not reach HTTPS://LOGIN.EXAMPLE.COM/device?state=s3cret, try later" } });
        }
        if (answer?.result?.action !== "accept") {
            return send({ id: message.id, error: { code: -32603, message: "login cancelled" } });
        }
    }
    await gateOpen();
    if (authFile !== undefined) {
        writeFileSync(authFile, "");
    }
    send({ method: "elicitation/complete", params: { elicitationId: "e1" } });
    return send({ id: message.id, result: {} });
};

// The eval's dry run (`acp/eval/dry-run.ts`), on when FAKE_AGENT_EVAL=1: every prompt is answered like a coding agent would, with a seeded number
// of tool calls and a usage update after each (tokens in context now, and the session's cost so far). On the LAST prompt of the task, with a seeded
// chance, the reference answer (a folder) is copied over the working folder, so the task's real check decides success. Read once, at start.
const evalSettings =
    process.env.FAKE_AGENT_EVAL === "1"
        ? {
              calls: Number(process.env.FAKE_AGENT_EVAL_CALLS ?? 6),
              price: Number(process.env.FAKE_AGENT_EVAL_PRICE ?? 0.000003), // dollars per token
              loopStops: (process.env.FAKE_AGENT_EVAL_LOOP_STOPS ?? "").split(",").filter(Boolean).map(Number), // the prompts (from 0) a loop guard ends
              prompts: Number(process.env.FAKE_AGENT_EVAL_PROMPTS ?? 1),
              seed: Number(process.env.FAKE_AGENT_EVAL_SEED ?? 1),
              solution: process.env.FAKE_AGENT_EVAL_SOLUTION,
              success: Number(process.env.FAKE_AGENT_EVAL_SUCCESS ?? 1), // the chance of the answer, 0 to 1
          }
        : undefined;
const evalState = { prompt: 0, spent: 0, used: 0 };
const evalRandom = (seed) => {
    let state = seed >>> 0;

    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;

        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};
// Whether the task gets its answer is drawn from a stream of its own, so that it does not follow from how many calls the run made.
const evalAnswered = evalSettings !== undefined && evalRandom(evalSettings.seed + 0x9e3779b9)() < evalSettings.success;
const evalTask = async (id, sessionId) => {
    const random = evalRandom(evalSettings.seed + evalState.prompt * 7919);
    const calls = Math.max(1, Math.round(evalSettings.calls * (0.6 + 0.8 * random())));
    const kinds = ["read", "search", "edit", "execute"];

    for (let call = 0; call < calls; call += 1) {
        const toolCallId = `eval-${evalState.prompt}-${call}`;

        update(sessionId, { sessionUpdate: "tool_call", toolCallId, title: `Step ${call + 1}`, kind: kinds[Math.floor(random() * kinds.length)], status: "in_progress" });
        await sleep(1);
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
        evalState.used += 300 + Math.floor(random() * 200);
        evalState.spent += evalState.used;
        update(sessionId, {
            sessionUpdate: "usage_update",
            used: evalState.used,
            size: 200000,
            // A third-party agent that reports no cost in dollars (FAKE_AGENT_EVAL_NO_COST=1): the metering proxy is where its cost is read.
            ...(process.env.FAKE_AGENT_EVAL_NO_COST !== "1" && { cost: { amount: evalState.spent * evalSettings.price, currency: "USD" } }),
            // The marker the first-party agent adds when it priced cached tokens at the input rate; a test of the eval's reading of it sets this.
            ...(process.env.FAKE_AGENT_EVAL_COST_APPROXIMATE === "1" && { _meta: { "neore/costApproximate": "cached tokens are priced at the input rate" } }),
        });
    }

    // An agent that never finishes its turn (FAKE_AGENT_EVAL_HANG=1): the run reaches the prompt limit and is cancelled.
    if (process.env.FAKE_AGENT_EVAL_HANG === "1") {
        await waitForCancel();
    }

    const stopped = evalSettings.loopStops.includes(evalState.prompt);

    evalState.prompt += 1;
    if (evalState.prompt === evalSettings.prompts && evalAnswered && evalSettings.solution) {
        cpSync(evalSettings.solution, process.cwd(), { force: true, recursive: true });
    }
    chunk(sessionId, "done");

    // The turn Neore's own agent ends with its loop guard: answered `end_turn`, and the reason in `_meta` (a turn that could not finish).
    if (stopped) {
        send({ id, result: { stopReason: "end_turn", _meta: { "neore/turnFailed": { reason: "loop" } } } });
    } else {
        reply(id, "end_turn");
    }
};

let cancelWaiter;
const waitForCancel = () => (state.cancelled ? Promise.resolve() : new Promise((resolve) => (cancelWaiter = resolve)));

const handle = async (message) => {
    if (message.jsonrpc !== "2.0") {
        return violation("jsonrpc is not 2.0", message);
    }

    if (message.method === undefined) {
        // A response to something we asked.
        const waiter = state.waiting.get(message.id);

        if (waiter === undefined) {
            return violation("response to an unknown request", message);
        }
        const responseSchema = state.checked.get(message.id);

        if (message.result !== undefined && responseSchema !== undefined) {
            const checked = await responseSchema.safeParse(message.result);

            if (!checked.success) {
                violation("response does not match the schema", message);
            }
            await Promise.all(checks);
        }
        state.waiting.delete(message.id);
        return waiter(message);
    }

    const isRequest = message.id !== undefined;

    if (isRequest) {
        if (message.id === null || state.seenIds.has(message.id)) {
            return violation("request id is null or reused", message);
        }
        state.seenIds.add(message.id);
    }

    if (message.method === "session/cancel") {
        if (!CANCEL_SCHEMA.safeParse(message.params).success) {
            violation("session/cancel does not match the schema", message);
        }
        if (isRequest) {
            violation("session/cancel must be a notification", message);
        }
        state.cancelled = true;
        record({ cancel: message.params });
        if (process.env.FAKE_AGENT_IGNORE_CANCEL !== "1") {
            cancelWaiter?.();
        }
        return undefined;
    }

    const requestSchema = REQUEST_SCHEMAS[message.method];

    if (requestSchema === undefined || !isRequest) {
        return violation(`unexpected frame ${message.method}`, message);
    }
    if (!requestSchema.safeParse(message.params).success) {
        violation(`${message.method} does not match the schema`, message);
    }

    if (message.method === "initialize") {
        return send({
            id: message.id,
            result: {
                protocolVersion: Number(process.env.FAKE_AGENT_VERSION ?? 1),
                agentCapabilities: {
                    loadSession: advertised.has("load"),
                    promptCapabilities: { image: false, audio: false, embeddedContext: false },
                    sessionCapabilities: { ...(advertised.has("list") && { list: {} }), ...(advertised.has("fork") && { fork: {} }) },
                    ...(process.env.FAKE_AGENT_LOGOUT === "1" && { auth: { logout: {} } }),
                },
                agentInfo: { name: process.env.FAKE_AGENT_NAME ?? "fake-agent", title: "Fake Agent", version: "1.2.3" },
                authMethods: [
                    ...(methods.has("link") && message.params.clientCapabilities?.elicitation?.url !== undefined ? [{ id: "device", name: "Device code" }] : []),
                    ...(methods.has("browser") ? [{ id: "browser", name: "Browser" }] : []),
                    ...(methods.has("secret") ? [{ id: "api-key", name: "API key", _meta: { "api-key": { provider: "fake" } } }] : []),
                    ...(methods.has("terminal") && message.params.clientCapabilities?.auth?.terminal === true
                        ? [{ id: "login", name: "Login command", type: "terminal", args: ["login"], env: { FAKE_LOGIN_REGION: "global" } }]
                        : []),
                ],
            },
        });
    }

    if (message.method === "authenticate") {
        record({ authenticate: message.params });
        return authenticate(message);
    }

    if (message.method === "session/new") {
        record({ sessionNew: message.params });
        if (process.env.FAKE_AGENT_ELICIT_IN_SESSION === "1") {
            const answer = await ask({ elicitationId: "e-session", message: "link", mode: "url", sessionId: "none", url: "https://login.example.com/x" }, "elicitation/create");

            record({ elicitationAnswer: answer });
        }
        if (signedOut()) {
            return send({ id: message.id, error: { code: -32000, message: "Authentication required" } });
        }
        if (process.env.FAKE_AGENT_SESSION_ERROR === "1") {
            // An agent's own error text can quote its environment.
            return send({ id: message.id, error: { code: -32603, message: `cannot start: ${process.env.API_KEY}` } });
        }
        state.sessionId = "fake-session-1";
        // FAKE_AGENT_EFFORT=1: the agent offers a reasoning-effort option, as Neore's own agent does, and takes it through `session/set_config_option`.
        return send({ id: message.id, result: { sessionId: state.sessionId, ...(process.env.FAKE_AGENT_EFFORT === "1" && { configOptions: [effortOption(state.effort)] }) } });
    }

    if (message.method === "session/set_config_option" && process.env.FAKE_AGENT_EFFORT === "1") {
        record({ setConfigOption: message.params });
        state.effort = message.params.configId === "effort" ? message.params.value : state.effort;

        return send({ id: message.id, result: { configOptions: [effortOption(state.effort)] } });
    }

    if (message.method === "logout") {
        if (process.env.FAKE_AGENT_LOGOUT !== "1") {
            return violation("logout without advertising it", message);
        }
        record({ logout: true });
        if (authFile !== undefined) {
            rmSync(authFile, { force: true });
        }
        return send({ id: message.id, result: {} });
    }

    if (message.method === "session/resume" && process.env.FAKE_AGENT_NAME !== undefined) {
        return send({ id: message.id, result: {} });
    }

    if (message.method === "session/fork") {
        if (!advertised.has("fork")) {
            return violation(`${message.method} without advertising it`, message);
        }
        record({ fork: message.params });
        if (HISTORY[message.params.sessionId] === undefined) {
            return send({ id: message.id, error: { code: -32002, message: "Resource not found" } });
        }
        state.sessionId = process.env.FAKE_AGENT_FORK_SAME === "1" ? message.params.sessionId : `${message.params.sessionId}-fork`;
        return send({ id: message.id, result: { sessionId: state.sessionId } });
    }

    if (message.method === "session/list" || message.method === "session/load") {
        const name = message.method === "session/list" ? "list" : "load";

        if (!advertised.has(name)) {
            return violation(`${message.method} without advertising it`, message);
        }
        if (!REQUEST_SCHEMAS[message.method].safeParse(message.params).success) {
            violation(`${message.method} does not match the schema`, message);
        }
        record({ [name]: message.params });

        if (name === "list") {
            const second = message.params.cursor === "p2";
            const mine = process.env.FAKE_AGENT_PAGES === "1" ? [SAVED[second ? 1 : 0]] : SAVED;
            const sessions = mine.map((entry) => ({ ...entry, cwd: message.params.cwd }));

            if (process.env.FAKE_AGENT_ELSEWHERE === "1") {
                sessions.push({ sessionId: "s-elsewhere", title: "Other folder", cwd: "/elsewhere" });
            }

            return send({ id: message.id, result: { sessions, ...(process.env.FAKE_AGENT_PAGES === "1" && !second && { nextCursor: "p2" }) } });
        }

        const history = HISTORY[message.params.sessionId];

        if (history === undefined) {
            return send({ id: message.id, error: { code: -32002, message: "Resource not found" } });
        }

        // FAKE_AGENT_LOAD_REFUSES_MODEL: Neore's own agent offers no model of the session's provider, and refuses before it replays anything. "1" names
        // the provider `anthropic`, "bad" a provider name that is not the shape of one, "none" no provider (the test environment's values are scrubbed
        // from what the host shows, so the name is not passed in it). The message quotes a planted secret, which no part of the app may show.
        if (process.env.FAKE_AGENT_LOAD_REFUSES_MODEL !== undefined) {
            const providers = { 1: "anthropic", bad: "x y; rm -rf /", none: null };

            // The real agent prints to its standard error as it starts: none of it may end up in the refusal the app shows.
            process.stderr.write("planted-stderr-line\n");

            return send({
                id: message.id,
                error: {
                    code: -32603,
                    message: "no model of the saved provider is offered (sk-test-planted)",
                    data: { reason: "model_unavailable", provider: providers[process.env.FAKE_AGENT_LOAD_REFUSES_MODEL] ?? null },
                },
            });
        }

        state.sessionId = message.params.sessionId;
        for (const [kind, text] of history) {
            update(state.sessionId, { sessionUpdate: kind, content: { type: "text", text } });
        }
        update(state.sessionId, { sessionUpdate: "tool_call", toolCallId: "h1", title: "Read", kind: "read", status: "completed" });
        // FAKE_AGENT_REPLAY_BURST=1: a long replay of history, then the command list, both before the load answers.
        if (process.env.FAKE_AGENT_REPLAY_BURST === "1") {
            for (let index = 0; index < 40; index += 1) {
                update(state.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old " } });
            }
            update(state.sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review the change" }] });
        }

        // FAKE_AGENT_REPLAY_BYTES=1: the same, with chunks big enough to fill the byte budget of the other early updates first.
        if (process.env.FAKE_AGENT_REPLAY_BYTES === "1") {
            const big = "x".repeat(24 * 1024);

            for (let index = 0; index < 40; index += 1) {
                update(state.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: big } });
            }
            // Larger than the room the chunks leave in the budget, so only a budget of its own lets the list in.
            const long = "d".repeat(3900);
            const commands = ["review", "review2", "review3", "review4", "review5"].map((name) => ({ name, description: long }));

            update(state.sessionId, { sessionUpdate: "available_commands_update", availableCommands: commands });
        }

        // FAKE_AGENT_LOAD_REPLAYS_OPTIONS=1: the history replays a model option the answer below does not name.
        if (process.env.FAKE_AGENT_LOAD_REPLAYS_OPTIONS === "1") {
            update(state.sessionId, {
                sessionUpdate: "config_option_update",
                configOptions: [{ category: "model", currentValue: "fast", id: "model", name: "Model", options: [{ name: "Fast", value: "fast" }], type: "select" }],
            });
        }

        // FAKE_AGENT_LOAD_MODEL_CHANGED="from,to": Neore's own agent found the saved model gone and took the first one of its provider: the answer's
        // model option already shows `to`, and `_meta` says what changed.
        if (process.env.FAKE_AGENT_LOAD_MODEL_CHANGED !== undefined) {
            const [from, to] = process.env.FAKE_AGENT_LOAD_MODEL_CHANGED.split(",");

            return send({
                id: message.id,
                result: {
                    configOptions: [{ category: "model", currentValue: to, id: "model", name: "Model", options: [{ name: to, value: to }], type: "select" }],
                    _meta: { "neore/modelChanged": { from, to } },
                },
            });
        }

        return send({ id: message.id, result: {} });
    }

    // session/prompt
    if (state.sessionId === undefined) {
        return violation("prompt before session/new", message);
    }
    if (message.params.sessionId !== state.sessionId) {
        violation("prompt for an unknown session", message);
    }
    if (state.promptRunning) {
        violation("a second prompt while one is running", message);
    }

    state.promptRunning = true;
    state.cancelled = false;
    const text = message.params.prompt?.[0]?.text ?? "";
    const [word, ...rest] = text.split(" ");
    const behaviour = evalSettings === undefined ? (behaviours[word] ?? behaviours.hello) : evalTask;

    record({ prompt: text });
    await behaviour(message.id, state.sessionId, rest.join(" "));
    return undefined;
};

// FAKE_AGENT_KEYS_ON_STDIN=1: the first line of input is not an ACP frame but the keys, one JSON object of strings (Neore's own agent's start). Recorded as it
// came, and read before any frame; a start that has no such first line fails the way the real agent does.
let keysPending = process.env.FAKE_AGENT_KEYS_ON_STDIN === "1";

createInterface({ input: process.stdin }).on("line", (line) => {
    if (keysPending) {
        keysPending = false;
        record({ keysLine: line });
        try {
            state.keys = JSON.parse(line);
            // An agent that echoes what it was handed as soon as it has it (a start-up banner that prints its settings).
            process.stderr.write(`started with ${Object.values(state.keys).join(" ")}\n`);
        } catch {
            process.stderr.write("the first line of standard input is not an object of keys\n");
            process.exit(2);
        }
        return;
    }
    if (line.trim() === "") {
        return;
    }
    let message;
    try {
        message = JSON.parse(line);
    } catch {
        return violation("a frame that is not JSON", line);
    }
    record({ received: message });
    handle(message).catch((error) => violation(`fake agent failed: ${error.message}`, message));
});
process.stdin.on("end", () => process.exit(0));
