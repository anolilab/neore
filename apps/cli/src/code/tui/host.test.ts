/**
 * The program on a pseudo-terminal with the real agent: `NEORE_HOST_BIN` names a built `neore-host`, and without it these
 * tests are skipped (CI builds none for the CLI). The model is a scripted server on this computer; no provider is reached.
 * How to run them: `docs/agents/cli-terminal-ui.md`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TerminalRun, Workbench } from "./testing/pty";

const HOST = process.env["NEORE_HOST_BIN"] ?? "";
const CTRL_C = "\u{3}";
const CTRL_D = "\u{4}";
const CTRL_N = "\u{E}";
const CTRL_X = "\u{18}";
const CTRL_Y = "\u{19}";
/** Nobody else on this computer sleeps for just as long. */
const LONG_COMMAND = `sleep ${String(100_000 + process.pid)}`;

interface Message {
    content?: unknown;
    role: string;
}

const call = (name: string, input: unknown): Record<string, unknown> => {
    return { tool_calls: [{ function: { arguments: JSON.stringify(input), name }, id: `call-${name}`, index: 0, type: "function" }] };
};
const words = (content: string): Record<string, unknown> => {
    return { content };
};

/** What the scripted model answers: by the person's last message, first a call, then words once the call has its result. */
const answerTo = (messages: ReadonlyArray<Message>): Record<string, unknown> => {
    const prompt = JSON.stringify(messages.findLast((message) => message.role === "user")?.content ?? "");
    const last = messages.at(-1);

    if (last?.role === "tool") {
        return words(`The tool said: ${JSON.stringify(last.content).slice(0, 120)}`);
    }

    if (prompt.includes("write")) {
        return call("write_file", { content: "hello\nworld\n", path: "made.txt" });
    }

    if (prompt.includes("take long")) {
        return call("bash", { command: LONG_COMMAND });
    }

    if (prompt.includes("run")) {
        return call("bash", { command: "echo from-the-shell" });
    }

    if (prompt.includes("serve")) {
        return call("process", { action: "start", command: "sleep 300" });
    }

    if (prompt.includes("plan")) {
        return call("plan", {
            entries: [
                { content: "Look around", status: "completed" },
                { content: "Then act", status: "in_progress" },
            ],
        });
    }

    return words("# Hello\n\nI am the **scripted** model.");
};

describe.skipIf(HOST === "")("neore code with the real agent", () => {
    let bench: Workbench;
    let server: Server;
    let env: Record<string, string>;
    const runs: TerminalRun[] = [];
    const open = async (more: Record<string, string> = {}): Promise<TerminalRun> => {
        const run = new TerminalRun(bench, { agent: HOST, env: { ...env, ...more }, rows: 30 });

        runs.push(run);
        await run.sees("Ready");

        return run;
    };

    beforeAll(async () => {
        bench = new Workbench();
        server = createServer((request, response) => {
            const chunks: Buffer[] = [];

            request.on("data", (chunk: Buffer) => {
                chunks.push(chunk);
            });
            request.on("end", () => {
                if (request.method === "GET") {
                    response.setHeader("content-type", "application/json");
                    response.end(JSON.stringify({ data: [{ id: "scripted-1" }, { id: "scripted-2" }] }));

                    return;
                }

                const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Message[] };

                // Never answered: the turn is the person's to cancel.
                if (JSON.stringify(body.messages.at(-1)).includes("hang")) {
                    return;
                }

                const delta = answerTo(body.messages);
                const send = (event: unknown): void => {
                    response.write(`data: ${JSON.stringify(event)}\n\n`);
                };

                response.setHeader("content-type", "text/event-stream");
                send({ choices: [{ delta: { role: "assistant", ...delta }, index: 0 }] });
                send({ choices: [{ delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop", index: 0 }] });
                send({ choices: [], usage: { completion_tokens: 10, prompt_tokens: 1270 } });
                response.end("data: [DONE]\n\n");
            });
        });
        await new Promise<void>((resolve) => {
            server.listen(0, "127.0.0.1", resolve);
        });
        env = {
            // No provider but the scripted one.
            ANTHROPIC_API_KEY: "",
            // The plan and the background processes are switched on by whoever starts the agent.
            NEORE_AGENT_ARMS: "s4a,s4b",
            OPENAI_BASE_URL: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`,
        };
        await bench.bundle();
    });

    afterAll(async () => {
        for (const run of runs) {
            run.end();
        }

        server.closeAllConnections();
        await new Promise((resolve) => {
            server.close(resolve);
        });
        bench.remove();
    });

    it("answers, writes and runs what was allowed, saves the session and opens it again", async () => {
        const run = await open();

        expect(run.rows.at(-1)).toContain("model scripted-1");
        run.type("hello\r");
        await run.sees("| I am the scripted model.");
        await run.sees("context 1%");

        run.type("write a file\r");
        await run.sees("Ctrl-Y  allow this once");
        expect(run.screen).toContain("Field content");
        expect(run.screen).toContain("|   2 world");
        run.type(CTRL_N);
        await run.sees("* You declined it.");
        await run.sees("The tool said: ");
        await run.sees("Ready");
        expect(existsSync(join(bench.project, "made.txt"))).toBe(false);

        run.type("write it now\r");
        await run.sees("Ctrl-Y  allow this once");
        run.type(CTRL_Y);
        await run.sees("* You allowed it once.");
        await run.until(() => existsSync(join(bench.project, "made.txt")));
        expect(readFileSync(join(bench.project, "made.txt"), "utf8")).toBe("hello\nworld\n");
        await run.sees("Ready");

        run.type("run it\r");
        await run.sees("Ctrl-Y  allow this once");
        run.type(CTRL_Y);
        await run.sees(":   from-the-shell");
        await run.sees("Ready");
        run.type("make a plan\r");
        await run.sees("| [now]  Then act");
        await run.sees("Ready");
        run.type("/model scripted-2\r");
        await run.sees("model scripted-2");
        run.type(CTRL_D);
        expect(await run.ended()).toEqual({ code: 0, signal: 0 });

        const again = await open();

        again.type("/sessions\r");
        await again.sees("| hello");
        again.type("\r");
        await again.sees("* The session is open again.");
        await again.sees("model scripted-2");
        again.type("\u{1B}[1;5H");
        await again.sees("> hello");
        expect(again.screen).toContain("| I am the scripted model.");
        again.type(CTRL_D);
        await again.ended();
    });

    it("ends the command it runs when the program fails", async () => {
        const run = await open({ NODE_OPTIONS: `--import=${bench.faulty}` });
        const commands = (): string => spawnSync("/usr/bin/pgrep", ["-f", LONG_COMMAND], { encoding: "utf8" }).stdout;

        run.type("take long\r");
        await run.sees("Ctrl-Y  allow this once");
        run.type(CTRL_Y);
        await run.sees("[running] Run: sleep");
        // The clock of the turn draws the screen, so this is looked at again.
        await run.until(() => commands() !== "");
        process.kill(run.pid, "SIGXCPU");
        expect(await run.ended()).toEqual({ code: 1, signal: 0 });
        expect(run.screen).toContain("Error: planted");
        expect(commands()).toBe("");
    });

    it("lists and stops a background process, cancels a turn, and leaves nothing behind", async () => {
        const run = await open();

        run.type("serve\r");
        await run.sees("Ctrl-Y  allow this once");
        run.type(CTRL_Y);
        await run.sees("The tool said: ");
        await run.sees("Ready");
        run.type("/processes\r");
        await run.sees("s) | sleep 300");
        run.type(CTRL_X);
        await run.sees("(p1 stopped");
        run.type("\u{1B}");
        await run.sees("Ready");
        run.type("hang\r");
        await run.sees("Working");
        run.type(CTRL_C);
        await run.sees("* Cancelled.");
        run.type("hello\r");
        await run.sees("| I am the scripted model.");
        process.kill(run.pid, "SIGTERM");
        expect(await run.ended()).toEqual({ code: 143, signal: 0 });
        expect(run.isFullScreen).toBe(false);
    });
});
