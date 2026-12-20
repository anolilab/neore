/**
 * Neore's own agent (`neore-host agent`, device-core's `agent` feature) as the agent of the host's real code: a text turn
 * and a cancel through `AcpManager`, and every frame it writes checked against the SDK's published schema. The model is a
 * local server that answers like Anthropic's. Skipped when the binary is not built with the feature:
 * `cd packages/device-core && cargo build --no-default-features --features agent --bin neore-host`
 * (or point `NEORE_HOST_BIN` at one). With `NEORE_REQUIRE_AGENT_BIN=1` (CI) a missing binary fails instead.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AcpManager } from "./manager";
import { spawnAgent } from "./process";
import { acpSchema, Scratch } from "./testing/harness";
import type { SpawnPlan } from "./types";

const crate = fileURLToPath(new URL("../../../../packages/device-core/", import.meta.url));

const findBinary = (): string | undefined => {
    // A binary named in the environment is the only one tried: a wrong path must not fall back to another build.
    const named = process.env.NEORE_HOST_BIN;
    const exe = process.platform === "win32" ? "neore-host.exe" : "neore-host";
    const candidates = named === undefined || named === "" ? [path.join(crate, "target", "debug", exe), path.join(crate, "target", "release", exe)] : [named];

    for (const candidate of candidates) {
        if (existsSync(candidate)) {
            // A host built without the feature has no `agent` subcommand: it prints its usage and exits with 2.
            const probe = spawnSync(candidate, ["agent"], { input: "", timeout: 10_000 });

            if (probe.status === 0) {
                return candidate;
            }
        }
    }

    return undefined;
};

const binary = findBinary();
const required = process.env.NEORE_REQUIRE_AGENT_BIN === "1";

const event = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

const reply = (text: string): string =>
    event("message_start", { message: { usage: { input_tokens: 10 } }, type: "message_start" }) +
    event("content_block_start", { content_block: { text: "", type: "text" }, index: 0, type: "content_block_start" }) +
    event("content_block_delta", { delta: { text, type: "text_delta" }, index: 0, type: "content_block_delta" }) +
    event("message_delta", { delta: { stop_reason: "end_turn" }, type: "message_delta", usage: { output_tokens: 5 } }) +
    event("message_stop", { type: "message_stop" });

let scratch: Scratch;
let model: Server;
let modelUrl: string;
/** What the model does with a prompt: answer, or hold the stream open (until the test ends). */
let hold = false;
const open = new Set<Socket>();
/** Answers the next prompts with a refusal, to see what the host does with a turn that failed. */
let refuse = false;

beforeEach(async () => {
    scratch = new Scratch();
    hold = false;
    refuse = false;
    model = createServer((request, response) => {
        if (request.method === "GET") {
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify({ data: [{ display_name: "Model One", id: "m1", max_input_tokens: 100_000 }] }));

            return;
        }

        request.resume();

        if (refuse) {
            response.writeHead(401, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message: "invalid x-api-key" } }));

            return;
        }

        response.writeHead(200, { "content-type": "text/event-stream" });

        if (hold) {
            response.write(event("message_start", { message: { usage: { input_tokens: 1 } }, type: "message_start" }));

            return;
        }

        response.end(reply("Hello from the agent"));
    });
    model.on("connection", (socket) => {
        open.add(socket);
        socket.on("close", () => open.delete(socket));
    });
    await new Promise<void>((resolve) => {
        model.listen(0, "127.0.0.1", resolve);
    });
    modelUrl = `http://127.0.0.1:${String((model.address() as AddressInfo).port)}`;
});

afterEach(async () => {
    for (const socket of open) {
        socket.destroy();
    }

    await new Promise((resolve) => {
        model.close(resolve);
    });
    scratch.dispose();
});

const systemRoot: Record<string, string> = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? String.raw`C:\Windows` } : {};

const plan = (cwd: string): SpawnPlan => ({
    args: ["agent"],
    command: binary ?? "",
    cwd,
    // `SystemRoot` is what Windows' networking and loader need; a plan from the core carries it (`agent_env`).
    env: { ANTHROPIC_API_KEY: "sk-test-key", ANTHROPIC_BASE_URL: modelUrl, PATH: process.env.PATH ?? "", ...systemRoot },
    scratch: false,
    secretNames: ["ANTHROPIC_API_KEY"],
});

describe.skipIf(binary === undefined && !required)("neore-host agent", () => {
    it("is built with the agent feature", () => {
        expect(binary, "build neore-host with --features agent, or set NEORE_HOST_BIN").toBeDefined();
    });

    it("answers a text turn for the host's session code", async () => {
        const manager = new AcpManager({
            appVersion: "9.9.9",
            onChange: () => {},
            plan: () => plan(scratch.work),
            spawn: spawnAgent,
            startupTimeoutMs: 15_000,
        });

        try {
            const id = await manager.startSession("neore", "Neore", scratch.work);

            await expect.poll(() => manager.snapshot(id).status, { timeout: 15_000 }).toBe("idle");
            manager.send(id, "hello");
            await expect.poll(() => manager.snapshot(id).turns[0]?.stopReason, { timeout: 15_000 }).toBe("end_turn");

            expect(manager.snapshot(id).turns[0]).toMatchObject({ text: "Hello from the agent", user: "hello" });
        } finally {
            manager.killAll();
        }
    });

    it("ends when the host stops it, by its own stop (unix: SIGTERM; Windows: the end of its input), without a kill", async () => {
        const agent = spawnAgent(plan(scratch.work), "neore");
        const started = Date.now();

        try {
            await agent.stop();

            const { code, signal } = await agent.exited;

            // It exits by itself, well before the kill's grace (2 s); on Windows the end of its input is a clean exit.
            expect(Date.now() - started, `the agent took ${String(Date.now() - started)} ms to stop (code ${String(code)}, signal ${String(signal)})`).toBeLessThan(1500);

            if (process.platform === "win32") {
                expect({ code, signal }).toEqual({ code: 0, signal: null });
            }
        } finally {
            agent.killNow();
        }
    });

    it("is gone once the app kills it on quit", async () => {
        const agent = spawnAgent(plan(scratch.work), "neore");

        agent.killNow();
        await agent.exited;

        expect(() => process.kill(agent.pid ?? -1, 0)).toThrow();
    });

    it("keeps the session when the model cannot answer, and answers the next prompt", async () => {
        refuse = true;

        const manager = new AcpManager({
            appVersion: "9.9.9",
            onChange: () => {},
            plan: () => plan(scratch.work),
            spawn: spawnAgent,
            startupTimeoutMs: 15_000,
        });

        try {
            const id = await manager.startSession("neore", "Neore", scratch.work);

            await expect.poll(() => manager.snapshot(id).status, { timeout: 15_000 }).toBe("idle");
            manager.send(id, "first");
            await expect.poll(() => manager.snapshot(id).turns[0]?.stopReason, { timeout: 15_000 }).toBe("failed");

            // The reason is in the transcript, without the key, and the session is still there.
            expect(manager.snapshot(id).turns[0]?.text).toContain("refused the key");
            expect(manager.snapshot(id).turns[0]?.text).not.toContain("sk-test-key");
            expect(manager.snapshot(id).status).toBe("idle");

            refuse = false;
            manager.send(id, "second");
            await expect.poll(() => manager.snapshot(id).turns[1]?.stopReason, { timeout: 15_000 }).toBe("end_turn");

            expect(manager.snapshot(id).turns[1]?.text).toBe("Hello from the agent");
        } finally {
            manager.killAll();
        }
    });

    it("ends a stopped turn as cancelled", async () => {
        hold = true;

        const manager = new AcpManager({
            appVersion: "9.9.9",
            onChange: () => {},
            plan: () => plan(scratch.work),
            spawn: spawnAgent,
            startupTimeoutMs: 15_000,
        });

        try {
            const id = await manager.startSession("neore", "Neore", scratch.work);

            await expect.poll(() => manager.snapshot(id).status, { timeout: 15_000 }).toBe("idle");
            manager.send(id, "hello");
            await expect.poll(() => manager.snapshot(id).status, { timeout: 15_000 }).toBe("busy");
            manager.cancel(id);
            await expect.poll(() => manager.snapshot(id).turns[0]?.stopReason, { timeout: 15_000 }).toBe("cancelled");
        } finally {
            manager.killAll();
        }
    });

    it("writes only frames the protocol's own schema accepts", async () => {
        const child = spawn(binary ?? "", ["agent"], { cwd: scratch.work, env: plan(scratch.work).env, stdio: ["pipe", "pipe", "pipe"] });
        const frames: Record<string, unknown>[] = [];
        const lines = createInterface({ input: child.stdout });

        lines.on("line", (line) => {
            frames.push(JSON.parse(line) as Record<string, unknown>);
        });

        const send = (frame: Record<string, unknown>) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
        const answer = async (id: number): Promise<Record<string, unknown>> => {
            await expect.poll(() => frames.find((frame) => frame.id === id && frame.method === undefined), { timeout: 15_000 }).toBeDefined();

            return frames.find((frame) => frame.id === id && frame.method === undefined) ?? {};
        };

        try {
            send({ id: 1, method: "initialize", params: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, protocolVersion: 1 } });
            expect(acpSchema("InitializeResponse").safeParse((await answer(1)).result).success).toBe(true);

            send({ id: 2, method: "session/new", params: { cwd: scratch.work, mcpServers: [] } });

            const created = (await answer(2)).result as { sessionId: string };

            expect(acpSchema("NewSessionResponse").safeParse(created).success).toBe(true);

            send({ id: 3, method: "session/set_config_option", params: { configId: "effort", sessionId: created.sessionId, value: "low" } });
            expect(acpSchema("SetSessionConfigOptionResponse").safeParse((await answer(3)).result).success).toBe(true);

            send({ id: 4, method: "session/prompt", params: { prompt: [{ text: "hi", type: "text" }], sessionId: created.sessionId } });
            expect(acpSchema("PromptResponse").safeParse((await answer(4)).result).success).toBe(true);

            const notifications = frames.filter((frame) => frame.method === "session/update");

            expect(notifications.length).toBeGreaterThan(1);

            for (const notification of notifications) {
                expect(acpSchema("SessionNotification").safeParse(notification.params).success).toBe(true);
            }

            expect(frames.every((frame) => frame.jsonrpc === "2.0")).toBe(true);
        } finally {
            child.kill();
            lines.close();
        }
    });
});
