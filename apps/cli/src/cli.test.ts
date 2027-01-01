import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { effortFlag, parseCommand, UsageError } from "./args";
import { run } from "./cli";
import type { StreamEvent } from "./client";
import { ApiError, errorFromResponse, EXIT, exitCodeFor, NeoreClient, parseNdjson, retryDelayMs } from "./client";
import { unusedCodeHost } from "./code/test-host";
import type { Context } from "./commands";
import { configDirectory, insecurePermissions, readConfig, resolveCredentials, writeConfig } from "./config";
import { formatTable, renderStream, shouldUseColor } from "./render";

/** What no terminal may get: a control character but a line break and a tab, or a mark that turns the direction of text. */
const UNSAFE = /(?![\n\t])[\p{Cc}\u{202A}-\u{202E}\u{2066}-\u{2069}]/u;

const sink = (isTTY = false) => {
    const chunks: string[] = [];

    return {
        isTTY,
        text: () => chunks.join(""),
        write: (chunk: string) => {
            chunks.push(chunk);
        },
    };
};

const ioFor = (isTTY = false) => {
    const stdout = sink(isTTY);
    const stderr = sink(isTTY);

    return { env: { NO_COLOR: "1" } as NodeJS.ProcessEnv, stderr, stdout };
};

async function* events(...list: StreamEvent[]): AsyncGenerator<StreamEvent> {
    yield* list;
}

const ndjsonBody = (lines: ReadonlyArray<string>, chunkSize = 7): ReadableStream<Uint8Array> => {
    const bytes = new TextEncoder().encode(lines.join(""));

    return new ReadableStream({
        start(controller) {
            for (let index = 0; index < bytes.length; index += chunkSize) {
                controller.enqueue(bytes.slice(index, index + chunkSize));
            }

            controller.close();
        },
    });
};

describe("argument parsing", () => {
    it("resolves grouped commands, flags and positionals", () => {
        expect(parseCommand(["threads", "rm", "abc", "--yes", "--json"])).toEqual({ args: ["abc"], command: "threads rm", flags: { json: true, yes: true } });
        expect(parseCommand(["chat", "hello", "world", "-m", "gpt", "--no-stream"])).toEqual({
            args: ["hello", "world"],
            command: "chat",
            flags: { model: "gpt", "no-stream": true },
        });
        expect(parseCommand(["threads"]).command).toBe("threads ls");
        expect(parseCommand([]).command).toBe("help");
        expect(parseCommand(["thread", "--help"]).command).toBe("help");
        expect(parseCommand(["chat", "--help", "--wait"]).flags.help).toBe(true);
    });

    it("rejects unknown commands, subcommands and flags as usage errors", () => {
        expect(() => parseCommand(["thread", "ls"])).toThrow(UsageError);
        expect(() => parseCommand(["threads", "delete"])).toThrow("threads rm");
        expect(() => parseCommand(["chat", "--no-strem"])).toThrow(UsageError);
        expect(() => parseCommand(["thread"])).toThrow("thread start");
        expect(() => parseCommand(["--wait"])).toThrow(UsageError);
        expect(() => parseCommand(["chat", "hi", "--wait"])).toThrow("`chat` has no --wait: use --no-stream");
        expect(() => parseCommand(["tasks", "run", "t1", "--wait"])).toThrow("`neore tasks status <id>`");
    });

    it("takes --effort on thread start and send only", () => {
        expect(parseCommand(["thread", "send", "t1", "hi", "--effort", "50"]).flags.effort).toBe("50");
        expect(parseCommand(["thread", "start", "hi", "--effort", "0", "--wait"]).flags).toEqual({ effort: "0", wait: true });
        expect(() => parseCommand(["chat", "hi", "--effort", "50"])).toThrow("`chat` has no --effort");
        expect(() => parseCommand(["threads", "ls", "--effort", "50"])).toThrow(UsageError);
        expect(parseCommand(["chat", "--help", "--effort", "50"]).flags.help).toBe(true);
    });

    it("takes --agent-path on `code` only", () => {
        expect(parseCommand(["code", "fix", "it", "--agent-path", "/bin/a"])).toMatchObject({ args: ["fix", "it"], command: "code" });
        expect(() => parseCommand(["models", "--agent-path", "/bin/a"])).toThrow("no --agent-path");
        expect(parseCommand(["models", "--help", "--agent-path", "/bin/a"]).flags.help).toBe(true);
    });

    it("reads --effort as an integer from 0 to 100, and nothing when it is absent", () => {
        expect(effortFlag({})).toBeUndefined();
        expect(effortFlag({ effort: "0" })).toBe(0);
        expect(effortFlag({ effort: "75" })).toBe(75);
        expect(effortFlag({ effort: "100" })).toBe(100);

        for (const bad of ["", " ", "-1", "101", "2.5", "high", "1e2", "NaN"]) {
            expect(() => effortFlag({ effort: bad }), bad).toThrow("--effort must be an integer between 0 and 100.");
        }
    });

    it("exits 2 on a usage error and 0 on --version", async () => {
        const io = ioFor();
        const context = { io } as unknown as Context;

        expect(await run(["bogus"], context)).toBe(EXIT.usage);
        expect(io.stderr.text()).toContain('Unknown command "bogus"');
        expect(await run(["--version"], context)).toBe(EXIT.ok);
    });
});

describe("config file", () => {
    let directory: string;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "neore-cli-"));
    });

    afterEach(async () => {
        await rm(directory, { force: true, recursive: true });
    });

    it.skipIf(process.platform === "win32")("is written 0600 in a 0700 directory, even over a looser existing file", async () => {
        const path = join(directory, "nested", "config.json");

        const modeOf = async (target: string): Promise<number> => {
            const stats = await stat(target);

            return stats.mode & 0o777;
        };

        await writeConfig({ apiKey: "nk_1", apiUrl: "https://x" }, path);
        expect(await modeOf(path)).toBe(0o600);
        expect(await modeOf(join(directory, "nested"))).toBe(0o700);

        await writeFile(path, "{}");
        await chmod(path, 0o644);
        expect(await insecurePermissions(path)).toBe("0644");

        await writeConfig({ apiKey: "nk_2" }, path);
        expect(await modeOf(path)).toBe(0o600);
        expect(await insecurePermissions(path)).toBeNull();
        expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ apiKey: "nk_2" });
    });

    it("reads a missing file as empty and ignores foreign fields", async () => {
        expect(await readConfig(join(directory, "none.json"))).toEqual({});
        await writeFile(join(directory, "c.json"), JSON.stringify({ apiKey: 5, apiUrl: "https://x", other: true }));
        expect(await readConfig(join(directory, "c.json"))).toEqual({ apiUrl: "https://x" });
    });

    it("lets the environment override the file", () => {
        expect(resolveCredentials({ apiKey: "file", apiUrl: "https://file" }, { NEORE_API_KEY: "env" })).toEqual({ apiKey: "env", apiUrl: "https://file" });
    });

    it("follows platform conventions for the directory", () => {
        expect(configDirectory({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/u")).toBe("/xdg/neore");
        expect(configDirectory({}, "linux", "/home/u")).toBe("/home/u/.config/neore");
        expect(configDirectory({}, "darwin", "/Users/u")).toBe("/Users/u/Library/Application Support/neore");
        expect(configDirectory({ APPDATA: String.raw`C:\Users\u\AppData\Roaming` }, "win32", String.raw`C:\Users\u`)).toBe(
            String.raw`C:\Users\u\AppData\Roaming\neore`,
        );
        expect(configDirectory({}, "win32", String.raw`C:\Users\u`)).toBe(String.raw`C:\Users\u\AppData\Roaming\neore`);
    });
});

describe("stream renderer", () => {
    it("writes text to stdout, reasoning to stderr only when asked, and returns the reply", async () => {
        const io = ioFor();
        const result = await renderStream(
            events({ text: "think", type: "reasoning" }, { text: "Hel", type: "text" }, { text: "lo", type: "text" }, { status: "done", type: "done" }),
            io,
            { showReasoning: true },
        );

        expect(io.stdout.text()).toBe("Hello\n");
        expect(io.stderr.text()).toBe("think\n");
        expect(result).toEqual({ reasoning: "think", status: "done", text: "Hello" });
    });

    it("keeps partial text and throws on an error event", async () => {
        const io = ioFor();

        await expect(
            renderStream(events({ text: "par", type: "text" }, { error: { code: "generation_failed", message: "boom" }, type: "error" }), io),
        ).rejects.toMatchObject({
            code: "generation_failed",
        });
        expect(io.stdout.text()).toBe("par\n");
    });

    it("treats a stream without a terminal event as interrupted", async () => {
        await expect(renderStream(events({ text: "x", type: "text" }), ioFor())).rejects.toMatchObject({ code: "stream_interrupted" });
    });

    it("emits NDJSON in json mode", async () => {
        const io = ioFor();

        await renderStream(events({ text: "a", type: "text" }, { status: "done", type: "done" }), io, { json: true });
        expect(
            io.stdout
                .text()
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line) as StreamEvent),
        ).toEqual([
            { text: "a", type: "text" },
            { status: "done", type: "done" },
        ]);
    });

    it("parses NDJSON split at arbitrary byte boundaries, multibyte characters included", async () => {
        const parsed: StreamEvent[] = await Array.fromAsync(
            parseNdjson(ndjsonBody(['{"type":"text","text":"héllo 👋"}\n', '{"type":"done","status":"done"}'], 3)),
        );

        expect(parsed).toEqual([
            { text: "héllo 👋", type: "text" },
            { status: "done", type: "done" },
        ]);
    });

    it("disables colour for NO_COLOR and pipes", () => {
        expect(shouldUseColor({ isTTY: true, write: () => {} }, { NO_COLOR: "1" })).toBe(false);
        expect(shouldUseColor({ isTTY: false, write: () => {} }, {})).toBe(false);
        expect(shouldUseColor({ isTTY: false, write: () => {} }, { FORCE_COLOR: "1" })).toBe(true);
    });

    it("formats aligned tables", () => {
        expect(
            formatTable([
                ["ID", "TITLE"],
                ["abc", "multi\nline"],
            ]),
        ).toBe("ID   TITLE\nabc  multi line\n");
    });
});

describe("API client error mapping", () => {
    it("reads the API's error shape", async () => {
        const error = await errorFromResponse(
            Response.json({ error: { code: "insufficient_scope", details: { required: ["chat:write"] }, message: "no", requestId: "r1" } }, { status: 403 }),
        );

        expect(error).toMatchObject({ code: "insufficient_scope", requestId: "r1", status: 403 });
        expect(exitCodeFor(error)).toBe(EXIT.auth);
    });

    it("tolerates a non-API body", async () => {
        const error = await errorFromResponse(new Response("<html>bad gateway</html>", { status: 502, statusText: "Bad Gateway" }));

        expect(error.code).toBe("service_unavailable");
        expect(exitCodeFor(error)).toBe(EXIT.network);
    });

    it("maps codes to exit codes", () => {
        const make = (code: string) => new ApiError({ code, message: "", status: 0 });

        expect(exitCodeFor(make("not_found"))).toBe(EXIT.notFound);
        expect(exitCodeFor(make("daily_limit_reached"))).toBe(EXIT.rateLimited);
        expect(exitCodeFor(new Error("x"))).toBe(EXIT.error);
    });

    it("retries transport failures with the same idempotency key", async () => {
        const keys: (string | null)[] = [];
        let calls = 0;
        const client = new NeoreClient({
            apiKey: "nk_1",
            baseUrl: "https://api.test/",
            fetch: (async (_url: string, init: RequestInit) => {
                calls += 1;
                keys.push(new Headers(init.headers).get("Idempotency-Key"));

                if (calls === 1) {
                    throw new TypeError("fetch failed");
                }

                return Response.json({ id: "t1" }, { status: 201 });
            }) as unknown as typeof fetch,
            sleep: async () => {},
        });

        expect(await client.request("POST", "/tasks", { body: {} })).toEqual({ id: "t1" });
        expect(calls).toBe(2);
        expect(keys[0]).toBeTruthy();
        expect(keys[1]).toBe(keys[0]);
    });

    it("does not retry client errors, and waits out short rate limits only", () => {
        expect(retryDelayMs(new ApiError({ code: "invalid_request", message: "", status: 400 }), 0)).toBeUndefined();
        expect(retryDelayMs(new ApiError({ code: "rate_limited", details: { retryAfterSeconds: 2 }, message: "", status: 429 }), 0)).toBe(2000);
        expect(retryDelayMs(new ApiError({ code: "rate_limited", details: { retryAfterSeconds: 60 }, message: "", status: 429 }), 0)).toBeUndefined();
    });
});

describe("chat end to end against a fake API", () => {
    let directory: string;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "neore-cli-"));
    });

    afterEach(async () => {
        await rm(directory, { force: true, recursive: true });
    });

    const contextWith = (fetchImpl: typeof fetch): Context & { io: ReturnType<typeof ioFor> } => {
        return {
            code: unusedCodeHost,
            configFile: join(directory, "config.json"),
            fetch: fetchImpl,
            hostname: "devbox",
            io: ioFor(),
            now: () => 0,
            readFile: async () => new Uint8Array(),
            readLine: async () => null,
            readStdin: async () => null,
            sleep: async () => {},
            stdinIsTTY: true,
        };
    };

    it("starts a chat, streams the reply and prints the thread id", async () => {
        await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

        const seen: string[] = [];
        const context = contextWith((async (url: string, init: RequestInit) => {
            seen.push(`${init.method} ${new URL(url).pathname} ${new Headers(init.headers).get("Authorization")}`);

            if (url.endsWith("/api/v1/chat")) {
                return Response.json({ messageId: "m1", streamId: "s1", streamToken: "tok", threadId: "th1" }, { status: 202 });
            }

            return new Response(ndjsonBody(['{"type":"text","text":"Hi there"}\n', '{"type":"done","status":"done"}\n']), {
                headers: { "Content-Type": "application/x-ndjson" },
            });
        }) as unknown as typeof fetch);

        expect(await run(["chat", "hello"], context)).toBe(EXIT.ok);
        expect(context.io.stdout.text()).toBe("Hi there\n");
        expect(context.io.stderr.text()).toContain("thread th1");
        expect(seen).toEqual(["POST /api/v1/chat Bearer nk_1", "POST /api/v1/chat/stream Bearer nk_1"]);
    });

    it("creates a task with the zone of its schedule, or one that follows the person", async () => {
        await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

        const bodies: unknown[] = [];
        const context = contextWith((async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)));

            return Response.json({ id: "t1" }, { status: 201 });
        }) as unknown as typeof fetch);
        const create = ["tasks", "create", "--title", "News", "--instructions", "Read it"];

        expect(await run([...create, "--cron", "0 9 * * *", "--timezone", "Europe/Berlin"], context)).toBe(EXIT.ok);
        expect(await run([...create, "--cron", "0 9 * * *", "--timezone", "follow"], context)).toBe(EXIT.ok);
        expect(bodies).toEqual([
            { cronExpression: "0 9 * * *", instructions: "Read it", timezone: "Europe/Berlin", title: "News" },
            { cronExpression: "0 9 * * *", instructions: "Read it", timezoneMode: "follow", title: "News" },
        ]);

        expect(await run([...create, "--timezone", "Europe/Berlin"], context)).toBe(EXIT.usage);
        expect(await run([...create, "--cron", "0 9 * * *", "--timezone", ""], context)).toBe(EXIT.usage);
        expect(await run(["tasks", "ls", "--timezone", "follow"], context)).toBe(EXIT.usage);
    });

    it.each([
        [{ by: "computer", how: "stopped" }, "todo", "last run  stopped by an agent on your computer\nreason    Nobody answered.\n"],
        [{ by: "computer", how: "done" }, "completed", "last run  finished by an agent on your computer, not checked\nreason    Nobody answered.\n"],
        [{ by: "chat", how: "failed" }, "failed", "last run  failed\nerror     Nobody answered.\n"],
        [null, "failed", "error     Nobody answered.\n"],
    ])("says how the last run of a task ended: %j", async (lastEnd, status, words) => {
        await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

        const context = contextWith((async () =>
            Response.json({ id: "t1", lastEnd, lastError: "Nobody answered.", status, title: "News" })) as unknown as typeof fetch);

        expect(await run(["tasks", "status", "t1"], context)).toBe(EXIT.ok);
        expect(context.io.stdout.text()).toContain(words);
        expect(context.io.stdout.text().includes("last run")).toBe(lastEnd !== null);
    });

    it("creates a task limited to the tools, files and skills it names, where an empty list allows none", async () => {
        await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

        const bodies: { scope?: unknown }[] = [];
        const context = contextWith((async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)) as { scope?: unknown });

            return Response.json({ id: "t1" }, { status: 201 });
        }) as unknown as typeof fetch);
        const create = ["tasks", "create", "--title", "News", "--instructions", "Read it"];

        expect(await run([...create, "--tools", "webSearch, connector=gmail:*", "--files", "f1", "--skills", ""], context)).toBe(EXIT.ok);
        expect(await run([...create, "--rule-files", "tone,prices"], context)).toBe(EXIT.ok);
        expect(await run(create, context)).toBe(EXIT.ok);
        expect(bodies.map((body) => body.scope)).toEqual([
            { files: { collectionIds: [], fileIds: ["f1"], ruleFileIds: [] }, skillIds: [], tools: ["webSearch", "connector=gmail:*"] },
            { files: { collectionIds: [], fileIds: [], ruleFileIds: ["tone", "prices"] } },
            undefined,
        ]);
        expect(await run(["tasks", "ls", "--rule-files", "tone"], context)).toBe(EXIT.usage);
    });

    it("creates a task that checks pages and chats first, only for one that repeats", async () => {
        await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

        const bodies: { precheck?: unknown }[] = [];
        const context = contextWith((async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)) as { precheck?: unknown });

            return Response.json({ id: "t1" }, { status: 201 });
        }) as unknown as typeof fetch);
        const create = ["tasks", "create", "--title", "News", "--instructions", "Read it"];
        const check = ["--check-pages", "https://a.test/?q=1,2, https://b.test", "--check-chats", "c1", "--check-model"];

        expect(await run([...create, "--cron", "0 9 * * *", ...check], context)).toBe(EXIT.ok);
        expect(bodies[0]!.precheck).toEqual({
            model: true,
            sources: [
                { kind: "page", url: "https://a.test/?q=1,2" },
                { kind: "page", url: "https://b.test" },
                { kind: "thread", threadId: "c1" },
            ],
        });
        expect(await run([...create, ...check], context)).toBe(EXIT.usage);
        expect(await run([...create, "--cron", "0 9 * * *", "--check-model"], context)).toBe(EXIT.usage);
    });

    it.each([
        ["90m", 90],
        ["2h", 120],
        ["1d", 1440],
        ["45", 45],
    ])("creates a task that waits %s after each run", async (time, minutes) => {
        await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

        const bodies: unknown[] = [];
        const context = contextWith((async (_url: string, init: RequestInit) => {
            bodies.push(JSON.parse(String(init.body)));

            return Response.json({ id: "t1" }, { status: 201 });
        }) as unknown as typeof fetch);
        const create = ["tasks", "create", "--title", "News", "--instructions", "Read it", "--wait-after-run"];

        expect(await run([...create, time], context)).toBe(EXIT.ok);
        expect(bodies).toEqual([{ instructions: "Read it", title: "News", waitAfterRunMinutes: minutes }]);
        expect(await run([...create, "soon"], context)).toBe(EXIT.usage);
        expect(await run([...create, time, "--cron", "0 9 * * *"], context)).toBe(EXIT.usage);
        expect(await run([...create, time, "--timezone", "UTC"], context)).toBe(EXIT.usage);
        expect(await run(["tasks", "ls", "--wait-after-run", time], context)).toBe(EXIT.usage);
    });

    describe("thread start and send", () => {
        const completed = (status: string, text = "Hello"): Response => Response.json({ messageId: "m1", reasoning: "", status, text, threadId: "th1" });

        const started = (threadId = "th1"): Response => Response.json({ messageId: "m1", streamId: "s1", streamToken: "tok", threadId }, { status: 202 });

        const setup = async (reply: () => Response | Promise<Response>) => {
            await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

            const bodies: unknown[] = [];
            const context = contextWith((async (url: string, init: RequestInit) => {
                expect(`${init.method} ${new URL(url).pathname}`).toBe("POST /api/v1/chat");
                bodies.push(JSON.parse(String(init.body)));

                return await reply();
            }) as unknown as typeof fetch);

            return { bodies, context };
        };

        it("without --wait posts a streaming start, prints the thread id and exits 0", async () => {
            const { bodies, context } = await setup(() => started());

            expect(await run(["thread", "start", "do", "it", "-m", "gpt"], context)).toBe(0);
            expect(context.io.stdout.text()).toBe("th1\n");
            expect(bodies).toEqual([{ model: "gpt", prompt: "do it", stream: true }]);
        });

        it("--json keeps messageId as null when the start answer names none", async () => {
            const { context } = await setup(() => Response.json({ threadId: "th1" }, { status: 202 }));

            expect(await run(["thread", "start", "hi", "--json"], context)).toBe(0);
            expect(JSON.parse(context.io.stdout.text())).toStrictEqual({ messageId: null, threadId: "th1" });
        });

        it("send posts with the thread id", async () => {
            const { bodies, context } = await setup(() => started("th9"));

            expect(await run(["thread", "send", "th9", "more"], context)).toBe(0);
            expect(bodies).toEqual([{ prompt: "more", stream: true, threadId: "th9" }]);
        });

        it("--wait prints the reply, names the thread on stderr and exits 0", async () => {
            const { bodies, context } = await setup(() => completed("done"));

            expect(await run(["thread", "start", "hi", "--wait"], context)).toBe(0);
            expect(context.io.stdout.text()).toBe("Hello\n");
            expect(context.io.stderr.text()).toBe("thread th1\n");
            expect(bodies).toEqual([{ prompt: "hi", stream: false }]);
        });

        it("--wait --json prints the completed reply", async () => {
            const { context } = await setup(() => completed("done"));

            expect(await run(["thread", "send", "th1", "hi", "--wait", "--json"], context)).toBe(0);
            expect(JSON.parse(context.io.stdout.text())).toMatchObject({ status: "done", text: "Hello", threadId: "th1" });
        });

        it("--wait exits 1 when the run ended in failure, with no partial reply on stdout", async () => {
            const { context } = await setup(() => completed("generation_failed", "partial"));

            expect(await run(["thread", "start", "hi", "--wait"], context)).toBe(1);
            expect(context.io.stdout.text()).toBe("");
            expect(context.io.stderr.text()).toContain("ended in failure (generation_failed). See what happened with `neore threads show th1`");
        });

        it.each(["interrupted", "relay_budget"])("--wait exits 2 and names threads show on %s", async (status) => {
            const { context } = await setup(() => completed(status, ""));

            expect(await run(["thread", "send", "th1", "hi", "--wait"], context)).toBe(2);
            expect(context.io.stderr.text()).toContain("neore threads show th1");
        });

        it("--wait on a run paused for a person names what it waits on and exits 2", async () => {
            const { context } = await setup(() =>
                Response.json({
                    messageId: "m1",
                    pendingRequest: { question: "Which branch?\n\u{1B}[31merror: forged" },
                    reasoning: "",
                    status: "waiting_on_person",
                    text: "",
                    threadId: "th1",
                }),
            );

            expect(await run(["thread", "send", "th1", "hi", "--wait"], context)).toBe(2);
            expect(context.io.stderr.text()).toContain("waiting on a person (Which branch? [31merror: forged). Answer it in the app");
        });

        it("reads the prompt from piped stdin", async () => {
            const { bodies, context } = await setup(() => started("th9"));
            const piped = { ...context, readStdin: async () => "from a pipe\n", stdinIsTTY: false };

            expect(await run(["thread", "send", "th9"], piped)).toBe(0);
            expect(bodies).toEqual([{ prompt: "from a pipe", stream: true, threadId: "th9" }]);
        });

        it("exits 2 on a usage error", async () => {
            const { context } = await setup(() => completed("done"));

            expect(await run(["thread", "start"], context)).toBe(2);
            expect(await run(["thread", "send", "th1"], context)).toBe(2);
            expect(await run(["thread", "start", "hi", "-t", "th5"], context)).toBe(2);
            expect(await run(["thread", "start", "hi", "--no-stream"], context)).toBe(2);

            const piped = { ...context, readStdin: async () => await new Promise<string>(() => {}), stdinIsTTY: false };

            // Refused before stdin is read, so an open pipe cannot hold it.
            expect(await run(["thread", "send", "th1", "--reasoning"], piped)).toBe(2);
            expect(await run(["thread", "start", "hi", "--skill", "s"], context)).toBe(2);
            expect(context.io.stderr.text()).toContain("`thread` has no --skill");
        });

        it("keeps the sign-in exit code", async () => {
            const { context } = await setup(() => Response.json({ error: { code: "invalid_api_key", message: "bad key" } }, { status: 401 }));

            expect(await run(["thread", "start", "hi", "--wait"], context)).toBe(EXIT.auth);
        });

        it("exits 2 on an error with no code of its own", async () => {
            const { context } = await setup(() => Response.json({ error: { code: "conflict", message: "no" } }, { status: 409 }));

            expect(await run(["thread", "start", "hi", "--wait"], context)).toBe(2);
        });

        it("on a success answer it cannot use, exits non-zero and says where to read the run", async () => {
            const { context } = await setup(() => Response.json({ messageId: "m1" }, { status: 202 }));

            expect(await run(["thread", "start", "hi"], context)).toBe(2);
            expect(context.io.stdout.text()).toBe("");
            expect(context.io.stderr.text()).toContain("neore threads ls");

            const empty = await setup(() => Response.json(null, { status: 202 }));

            expect(await run(["thread", "start", "hi"], empty.context)).toBe(2);
            expect(empty.context.io.stderr.text()).toContain("neore threads ls");

            const textless = await setup(() => Response.json({ messageId: "m1", status: "done", threadId: "th1" }));

            expect(await run(["thread", "send", "th1", "hi", "--wait"], textless.context)).toBe(2);
            expect(textless.context.io.stderr.text()).toContain("neore threads show th1");

            const stalled = await setup(
                () =>
                    new Response(
                        new ReadableStream({
                            start(controller) {
                                controller.error(new Error("The operation was aborted due to timeout"));
                            },
                        }),
                        { headers: { "Content-Type": "application/json" }, status: 200 },
                    ),
            );

            expect(await run(["thread", "send", "th1", "hi", "--wait"], stalled.context)).toBe(EXIT.network);
            expect(stalled.context.io.stderr.text()).toContain("neore threads show th1");

            const cut = await setup(() => new Response('{"messageId":"m1","thr', { headers: { "Content-Type": "application/json" }, status: 200 }));

            expect(await run(["thread", "send", "th1", "hi", "--wait"], cut.context)).toBe(2);
            expect(cut.context.io.stderr.text()).toContain("neore threads show th1");
        });

        it("sends once after a lost send or a 5xx, which the server may have run, and says where to read the run", async () => {
            await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

            let calls = 0;
            const lost = contextWith((async () => {
                calls += 1;

                throw new TypeError("fetch failed");
            }) as unknown as typeof fetch);

            expect(await run(["thread", "send", "th1", "hi", "--wait"], lost)).toBe(EXIT.network);
            expect(lost.io.stderr.text()).toContain("neore threads show th1");
            expect(calls).toBe(1);

            const failed = contextWith((async () => {
                calls += 1;

                return Response.json({ error: { code: "internal_error", message: "The chat could not be started." } }, { status: 500 });
            }) as unknown as typeof fetch);

            expect(await run(["thread", "start", "hi"], failed)).toBe(2);
            expect(failed.io.stderr.text()).toContain("neore threads ls");
            expect(calls).toBe(2);
        });
    });

    it("follows resume events across requests without showing them", async () => {
        await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

        const streamBodies: unknown[] = [];
        const context = contextWith((async (url: string, init: RequestInit) => {
            if (url.endsWith("/api/v1/chat")) {
                return Response.json({ messageId: "m1", streamId: "s1", streamToken: "tok", threadId: "th1" }, { status: 202 });
            }

            const body = JSON.parse(String(init.body)) as { lastChunkIndex?: number };

            streamBodies.push(body);

            // One relay per request: each of the first two ends with a resume marker.
            const relays: Record<number, string[]> = {
                0: ['{"type":"text","text":"Hi "}\n', '{"type":"resume","lastChunkIndex":1}\n'],
                1: ['{"type":"text","text":"there"}\n', '{"type":"resume","lastChunkIndex":2}\n'],
                2: ['{"type":"text","text":"!"}\n', '{"type":"done","status":"done"}\n'],
            };
            const lines = relays[body.lastChunkIndex ?? 0]!;

            return new Response(ndjsonBody(lines), { headers: { "Content-Type": "application/x-ndjson" } });
        }) as unknown as typeof fetch);

        expect(await run(["chat", "hello"], context)).toBe(EXIT.ok);
        expect(context.io.stdout.text()).toBe("Hi there!\n");
        expect(streamBodies).toEqual([
            { resumable: true, streamToken: "tok" },
            { lastChunkIndex: 1, resumable: true, streamToken: "tok" },
            { lastChunkIndex: 2, resumable: true, streamToken: "tok" },
        ]);
    });

    it("kb upload sends the file over TUS with the key in a header, then registers the upload id", async () => {
        await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

        const seen: string[] = [];
        const context = {
            ...contextWith((async (url: string, init: RequestInit) => {
                const headers = new Headers(init.headers);

                seen.push(`${String(init.method)} ${new URL(url).pathname} ${String(headers.get("Authorization"))} ${String(headers.get("Upload-Offset"))}`);

                if (init.method === "POST" && url.endsWith("/api/v1/uploads")) {
                    expect(headers.get("Upload-Length")).toBe("8");
                    expect(headers.get("Upload-Metadata")).toBe(`filename ${btoa("notes.pdf")},mimeType ${btoa("application/pdf")}`);

                    return new Response(null, { headers: { Location: "https://api.test/api/v1/uploads/upload-1" }, status: 201 });
                }

                if (init.method === "PATCH") {
                    return new Response(null, { headers: { "Upload-Offset": "8" }, status: 204 });
                }

                expect(JSON.parse(String(init.body))).toEqual({ name: "notes.pdf", uploadId: "upload-1" });

                return Response.json({ id: "kf1", status: "pending" }, { status: 201 });
            }) as unknown as typeof fetch),
            readFile: async () => new TextEncoder().encode("%PDF-1.7"),
        };

        expect(await run(["kb", "upload", "notes.pdf"], context)).toBe(EXIT.ok);
        expect(seen).toEqual([
            "POST /api/v1/uploads Bearer nk_1 null",
            "PATCH /api/v1/uploads/upload-1 Bearer nk_1 0",
            "POST /api/v1/knowledge/files Bearer nk_1 null",
        ]);
        expect(context.io.stdout.text()).toContain("kf1");
    });

    describe("workflows run", () => {
        /** A server whose run goes through `runs`, one look each. */
        const serving = async (runs: Record<string, unknown>[]) => {
            await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

            const bodies: unknown[] = [];
            let look = 0;
            const context = contextWith((async (url: string, init: RequestInit) => {
                if (init.method === "POST") {
                    bodies.push([new URL(url).pathname, JSON.parse(String(init.body))]);

                    return Response.json({ id: "run1" }, { status: 202 });
                }

                const found = runs[Math.min(look, runs.length - 1)];

                look += 1;

                return Response.json({ error: null, id: "run1", result: null, steps: [], waitingForAnswer: false, ...found });
            }) as unknown as typeof fetch);

            return { bodies, context };
        };

        it("sends name=value words over the JSON object, and does not wait on its own", async () => {
            const { bodies, context } = await serving([]);

            expect(await run(["workflows", "run", "w1", "topic=a=b", "count=2", "-i", '{"count":1,"deep":true}'], context)).toBe(EXIT.ok);
            expect(bodies).toEqual([["/api/v1/workflows/w1/runs", { inputs: { count: "2", deep: true, topic: "a=b" } }]]);
            expect(context.io.stdout.text()).toContain("neore workflows status run1");
        });

        it.each([
            ["completed", { result: { out: 3 }, status: "completed" }, 0],
            ["failed", { error: "No model", status: "failed" }, 1],
            ["waiting for an answer", { status: "running", waitingForAnswer: true }, 2],
        ])("with --wait follows the run until it is %s", async (_case, last, exit) => {
            const { context } = await serving([{ status: "pending" }, { status: "running" }, last]);

            expect(await run(["workflows", "run", "w1", "--wait", "--json"], context)).toBe(exit);
            expect(JSON.parse(context.io.stdout.text())).toMatchObject(last);
            expect(context.io.stderr.text()).toContain("run run1");
        });

        it("refuses a word that is no input before it starts anything", async () => {
            const { bodies, context } = await serving([]);

            expect(await run(["workflows", "run", "w1", "topic"], context)).toBe(EXIT.usage);
            expect(bodies).toEqual([]);
        });
    });

    it("exits 3 with a hint when the key lacks a scope", async () => {
        await writeConfig({ apiKey: "nk_1", apiUrl: "https://api.test" }, join(directory, "config.json"));

        const context = contextWith((async () =>
            Response.json(
                { error: { code: "insufficient_scope", details: { required: ["threads:write"] }, message: "missing" } },
                { status: 403 },
            )) as unknown as typeof fetch);

        expect(await run(["threads", "rm", "t1", "--yes"], context)).toBe(EXIT.auth);
        expect(context.io.stderr.text()).toContain("threads:write");
    });

    it("refuses an unconfirmed delete when not interactive", async () => {
        const context = { ...contextWith(fetch), stdinIsTTY: false };

        expect(await run(["threads", "rm", "t1"], context)).toBe(EXIT.usage);
    });

    it("login verifies the key before saving it", async () => {
        const context = contextWith((async () =>
            Response.json({ error: { code: "invalid_api_key", message: "bad" } }, { status: 401 })) as unknown as typeof fetch);

        expect(await run(["login", "--api-url", "https://api.test", "--key", "nk_bad"], context)).toBe(EXIT.auth);
        expect(await readConfig(join(directory, "config.json"))).toEqual({});
    });

    describe("login without a terminal", () => {
        it.each([["login"], ["login", "--device"]])("`neore %j` with no API URL names --api-url instead of waiting for input", async (...args) => {
            const calls: string[] = [];
            const context = {
                ...contextWith((async (url: string) => {
                    calls.push(url);

                    return Response.json({});
                }) as unknown as typeof fetch),
                readLine: async () => await new Promise<string | null>(() => {}),
                readStdin: async () => await new Promise<string | null>(() => {}),
                stdinIsTTY: false,
            };

            expect(await run(args, context)).toBe(EXIT.usage);
            expect(context.io.stderr.text()).toContain("--api-url");
            expect(context.io.stderr.text()).toContain("NEORE_API_URL");
            expect(calls).toEqual([]);
        });

        it("still reads a piped key when --api-url is given", async () => {
            const context = {
                ...contextWith((async () => Response.json({ scopes: ["threads:read"], userId: "u1" })) as unknown as typeof fetch),
                readStdin: async () => "nk_piped\n",
                stdinIsTTY: false,
            };

            expect(await run(["login", "--api-url", "https://api.test"], context)).toBe(EXIT.ok);
            expect(await readConfig(join(directory, "config.json"))).toEqual({ apiKey: "nk_piped", apiUrl: "https://api.test" });
        });
    });
});

describe("thread send --effort", () => {
    const send = async (argv: string[]) => {
        const bodies: Record<string, unknown>[] = [];
        const io = ioFor();
        const context = {
            fetch: async (_url: string, init: RequestInit) => {
                bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);

                return Response.json({ messageId: "m1", threadId: "t1" }, { headers: { "content-type": "application/json" }, status: 202 });
            },
            io,
            stdinIsTTY: true,
        } as unknown as Context;
        const code = await run(["thread", "send", "t1", "hello", "--api-key", "nk_1", "--api-url", "https://x", ...argv], context);

        return { bodies, code, io };
    };

    it("passes the effort in the chat request, as a number", async () => {
        const { bodies, code } = await send(["--effort", "75"]);

        expect(code).toBe(EXIT.ok);
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toMatchObject({ prompt: "hello", reasoningEffort: 75, threadId: "t1" });
    });

    it("sends none when the flag is absent", async () => {
        const { bodies } = await send([]);

        expect(bodies[0]).not.toHaveProperty("reasoningEffort");
    });

    it("refuses a bad value before any request is made", async () => {
        const { bodies, code } = await send(["--effort", "150"]);

        expect(code).toBe(EXIT.usage);
        expect(bodies).toHaveLength(0);
    });
});

describe("thread send --fresh", () => {
    const send = async (argv: string[]) => {
        const bodies: Record<string, unknown>[] = [];
        const io = ioFor();
        const context = {
            fetch: async (_url: string, init: RequestInit) => {
                bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);

                return Response.json({ messageId: "m1", status: "done", text: "Hello", threadId: "t1" }, { status: 202 });
            },
            io,
            stdinIsTTY: true,
        } as unknown as Context;
        const code = await run([...argv, "--api-key", "nk_1", "--api-url", "https://x"], context);

        return { bodies, code, io };
    };

    it.each([[[]], [["--wait"]]])("asks for a fresh context in the chat request %j", async (extra) => {
        const { bodies, code } = await send(["thread", "send", "t1", "hello", "--fresh", ...extra]);

        expect(code).toBe(EXIT.ok);
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toMatchObject({ fresh: true, prompt: "hello", threadId: "t1" });
    });

    it("sends no `fresh` when the flag is absent", async () => {
        const { bodies } = await send(["thread", "send", "t1", "hello"]);

        expect(bodies[0]).not.toHaveProperty("fresh");
    });

    it.each([[["thread", "start", "hello"]], [["chat", "hello", "-t", "t1"]], [["skills", "run", "s"]], [["threads", "rm", "t1"]]])(
        "is refused on %j before any request is made",
        async (argv) => {
            const { bodies, code, io } = await send([...argv, "--fresh"]);

            expect(code).toBe(EXIT.usage);
            expect(bodies).toHaveLength(0);
            expect(io.stderr.text()).toContain("has no --fresh");
        },
    );
});

const ONLINE_ROW = /c1\s+Laptop\s+online\s+claude\s+f1\s+neore/u;
const OFF_ROW = /c2\s+Mini\s+off for keys/u;

describe("threads on a computer", () => {
    type Answer = { body: Record<string, unknown>; status?: number };

    /** Answers each request by its method and path, in the order given for it; the last answer stays. */
    const world = async (argv: string[], answers: Record<string, Answer[]>, isTTY = false) => {
        const asked: { body?: Record<string, unknown>; path: string }[] = [];
        const io = ioFor(isTTY);
        let clock = 0;
        const context = {
            fetch: async (url: string, init: RequestInit) => {
                const path = `${String(init.method ?? "GET")} ${new URL(url).pathname.replace("/api/v1", "")}`;
                const queue = answers[path] ?? [{ body: { error: { code: "not_found", message: "no" } }, status: 404 }];
                const answer = queue.length > 1 ? queue.shift()! : queue[0]!;

                asked.push({ path, ...(init.body && { body: JSON.parse(String(init.body)) as Record<string, unknown> }) });

                return Response.json(answer.body, { status: answer.status ?? 200 });
            },
            io,
            now: () => clock,
            sleep: async (ms: number) => {
                clock += ms;
            },
            stdinIsTTY: true,
        } as unknown as Context;
        const code = await run([...argv, "--api-key", "nk_1", "--api-url", "https://x"], context);

        return { asked, code, io };
    };
    const SENT = { body: { messageId: "m1", streamId: "s1", threadId: "t1" }, status: 202 };
    const refusal = (code: string, status: number): Answer => {
        return { body: { error: { code, message: code } }, status };
    };
    const START = ["thread", "start", "hello", "--computer", "c1", "--folder", "f1", "--agent", "claude"];
    const RUN = "GET /computer-chats/t1/runs/s1";
    const runOf = (status: string, more: Record<string, unknown> = {}): Answer => {
        return { body: { error: null, status, streamId: "s1", text: null, threadId: "t1", ...more } };
    };

    it("starts one where the flags say, and prints its id", async () => {
        const { asked, code, io } = await world([...START, "-m", "opus"], { "POST /computer-chats": [SENT] });

        expect(code).toBe(EXIT.ok);
        expect(asked).toStrictEqual([
            { body: { agentKey: "claude", computerId: "c1", folderId: "f1", model: "opus", prompt: "hello" }, path: "POST /computer-chats" },
        ]);
        expect(io.stdout.text()).toBe("t1\n");
    });

    it.each([
        [["thread", "start", "hello", "--computer", "c1"], "go together"],
        [["thread", "send", "t1", "hello", "--computer", "c1"], "has no --computer"],
        [[...START, "--effort", "50"], "takes no --effort"],
    ])("refuses %j before any request", async (argv, words) => {
        const { asked, code, io } = await world(argv, {});

        expect(code).toBe(EXIT.usage);
        expect(asked).toHaveLength(0);
        expect(io.stderr.text()).toContain(words);
    });

    it.each<[string, Answer[], number, string]>([
        ["the reply", [runOf("accepted"), runOf("running"), runOf("done", { text: "Fixed" })], 0, ""],
        ["what went wrong", [runOf("error", { error: { code: "agent_mode", message: "Choose the mode Manual" } })], 1, "Choose the mode Manual"],
        ["that it waits for a person", [runOf("running"), runOf("waiting_on_person")], 2, "waiting on a person"],
        ["that it is not done in time", [runOf("running")], 2, "no finished reply yet"],
    ])("waits and tells %s", async (_case, runs, exit, words) => {
        const { code, io } = await world([...START, "--wait"], { "POST /computer-chats": [SENT], [RUN]: runs });

        expect(code).toBe(exit);
        expect(io.stderr.text()).toContain(words);
        expect(io.stdout.text()).toBe(exit === 0 ? "Fixed\n" : "");
    });

    it.each(["host_thread_read_only", "insufficient_scope"])("sends into a thread on a computer after %s", async (code) => {
        const { asked, code: exit } = await world(["thread", "send", "t1", "hello"], {
            "POST /chat": [refusal(code, 409)],
            "POST /computer-chats/t1/messages": [SENT],
        });

        expect(exit).toBe(EXIT.ok);
        expect(asked.map(({ path }) => path)).toStrictEqual(["POST /chat", "POST /computer-chats/t1/messages"]);
        expect(asked[1]?.body).toStrictEqual({ prompt: "hello" });
    });

    it("names the scope the thread first asked for when the key has neither", async () => {
        const { code, io } = await world(["thread", "send", "t1", "hello"], {
            "POST /chat": [
                { body: { error: { code: "insufficient_scope", details: { required: ["chat:write"] }, message: "lacks chat:write" } }, status: 403 },
            ],
            "POST /computer-chats/t1/messages": [refusal("insufficient_scope", 403)],
        });

        expect(code).toBe(EXIT.auth);
        expect(io.stderr.text()).toContain("chat:write");
    });

    it.each([
        [["--fresh"], "host_thread_read_only", EXIT.usage, "takes no --fresh"],
        [["-m", "opus"], "host_thread_read_only", EXIT.usage, "takes no --fresh"],
        [["--effort", "50"], "insufficient_scope", EXIT.auth, "insufficient_scope"],
        [["--fresh"], "insufficient_scope", EXIT.auth, "insufficient_scope"],
    ])("does not drop %j on its way to a computer after %s", async (flags, first, exit, words) => {
        const { asked, code, io } = await world(["thread", "send", "t1", "hello", ...flags], { "POST /chat": [refusal(first, 409)] });

        expect(code).toBe(exit);
        expect(asked).toHaveLength(1);
        expect(io.stderr.text()).toContain(words);
    });

    it("tells of the missing scope, not of a missing thread, for a thread that is not on a computer", async () => {
        const { asked, code, io } = await world(["thread", "send", "t1", "hello"], {
            "POST /chat": [refusal("insufficient_scope", 403)],
            "POST /computer-chats/t1/messages": [refusal("not_found", 404)],
        });

        expect(asked).toHaveLength(2);
        expect(code).toBe(EXIT.auth);
        expect(io.stderr.text()).toContain("insufficient_scope");
    });

    it.each([
        ["an answer that is lost", START, { body: {}, status: 502 }, "threads ls"],
        ["an answer that names no thread", START, { body: { streamId: "s1" }, status: 202 }, "threads ls"],
        ["a lost answer for a thread that is there", ["thread", "send", "t1", "hello"], { body: {}, status: 502 }, "threads show t1"],
    ])("sends once and says where to look after %s", async (_case, argv, answer, hint) => {
        const { asked, code, io } = await world(argv, {
            "POST /chat": [refusal("host_thread_read_only", 409)],
            "POST /computer-chats": [answer],
            "POST /computer-chats/t1/messages": [answer],
        });

        expect(code).not.toBe(EXIT.ok);
        expect(asked.filter(({ path }) => path.startsWith("POST /computer-chats"))).toHaveLength(1);
        expect(io.stderr.text()).toContain("The run may have started");
        expect(io.stderr.text()).toContain(hint);
    });

    describe("what an agent and a computer wrote", () => {
        // An escape sequence that writes to the clipboard, a line that goes back over the one before, and text that reads the other way round.
        const NASTY = "ok\u{1B}]52;c;cm0gLXJm\u{7}\rno\u{202E}txt\n\tend";
        const SAFE = "ok]52;c;cm0gLXJmnotxt\n\tend";
        const chat = { body: { messageId: "m1", status: "done", text: NASTY, threadId: "t1" } };
        const cases: [string, string[], Record<string, Answer[]>][] = [
            ["the reply of a thread on a computer", [...START, "--wait"], { "POST /computer-chats": [SENT], [RUN]: [runOf("done", { text: NASTY })] }],
            ["the reply of a thread", ["thread", "send", "t1", "hello", "--wait"], { "POST /chat": [chat] }],
            ["the reply of a chat", ["chat", "hello", "--no-stream"], { "POST /chat": [chat] }],
            [
                "a thread that is shown",
                ["threads", "show", "t1"],
                {
                    "GET /threads/t1": [{ body: { createdAt: 1, id: "t1", title: "T" } }],
                    "GET /threads/t1/messages": [{ body: { data: [{ createdAt: 1, id: "m1", role: "assistant", text: NASTY }], nextCursor: null } }],
                },
            ],
        ];

        it.each(cases)("is made safe for a terminal, and left as it is for a pipe and for --json: %s", async (_case, argv, answers) => {
            const [terminal, piped, json] = [await world(argv, answers, true), await world(argv, answers), await world([...argv, "--json"], answers, true)];

            expect(terminal.io.stdout.text()).toContain(SAFE);
            expect(terminal.io.stdout.text()).not.toMatch(UNSAFE);
            expect(piped.io.stdout.text()).toContain(NASTY);
            expect(json.io.stdout.text()).toContain(JSON.stringify(NASTY));
        });

        it("is made safe in names too", async () => {
            const nasty = "La\u{1B}[2Jptop\u{202E}";
            const body = {
                data: [
                    {
                        agents: [{ agentKey: "claude", agentLabel: "C", folderId: "f1", folderLabel: nasty }],
                        id: "c1",
                        name: nasty,
                        online: true,
                        startsFromKeys: true,
                    },
                ],
                nextCursor: null,
            };
            const answers = { "GET /computers": [{ body }] };
            const [terminal, piped] = [await world(["computers", "ls"], answers, true), await world(["computers", "ls"], answers)];

            expect(terminal.io.stdout.text()).toContain("La[2Jptop");
            expect(terminal.io.stdout.text()).not.toMatch(UNSAFE);
            expect(piped.io.stdout.text()).toContain(nasty);
        });

        it("is made safe as it streams, wherever it is cut", async () => {
            for (const isTTY of [true, false]) {
                const io = ioFor(isTTY);

                await renderStream(
                    events(...Array.from(NASTY, (text) => ({ text, type: "text" }) as StreamEvent), { status: "done", type: "done" } as StreamEvent),
                    io,
                );
                expect(io.stdout.text()).toBe(`${isTTY ? SAFE : NASTY}\n`);
            }
        });
    });

    it("lists the computers with what a start needs", async () => {
        const { io } = await world(["computers", "ls"], {
            "GET /computers": [
                {
                    body: {
                        data: [
                            {
                                agents: [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" }],
                                id: "c1",
                                name: "Laptop",
                                online: true,
                                startsFromKeys: true,
                            },
                            { agents: [], id: "c2", name: "Mini", online: true, startsFromKeys: false },
                        ],
                        nextCursor: null,
                    },
                },
            ],
        });

        expect(io.stdout.text()).toMatch(ONLINE_ROW);
        expect(io.stdout.text()).toMatch(OFF_ROW);
    });
});

describe("policy check", () => {
    const check = async (argv: string[], files: Record<string, string> = {}, piped: string | null = null) => {
        const io = ioFor();
        const calls: string[] = [];
        const context = {
            fetch: async () => {
                calls.push("fetch");

                return Response.json({});
            },
            io,
            readFile: async (path: string) => {
                const text = files[path];

                if (text === undefined) {
                    throw new Error("ENOENT");
                }

                return new TextEncoder().encode(text);
            },
            readStdin: async () => piped,
            stdinIsTTY: piped === null,
        } as unknown as Context;
        const code = await run(["policy", "check", ...argv], context);

        return { calls, code, io };
    };

    const VALID = JSON.stringify({
        models: { allowed: ["gpt-5", "bge-m3", "bge-reranker-base"] },
        providers: { allowed: ["openrouter", "cloudflare"] },
        schemaVersion: 1,
    });

    it("is listed in the help, which still ends with its exit codes", async () => {
        const io = ioFor();

        expect(await run(["help"], { io } as unknown as Context)).toBe(EXIT.ok);
        expect(io.stdout.text()).toContain("policy check <file|->");
        expect(io.stdout.text()).toContain("Exit codes: 0 ok");
    });

    it("accepts a valid file offline, with no request and no warning", async () => {
        const { calls, code, io } = await check(["policy.json"], { "policy.json": VALID });

        expect(code).toBe(EXIT.ok);
        expect(io.stdout.text()).toContain("valid: the document passes");
        expect(io.stdout.text()).toContain("A save still needs an owner");
        expect(io.stdout.text()).not.toContain("warning:");
        expect(calls).toEqual([]);
    });

    it("refuses what the server refuses, naming the reason, and exits 1", async () => {
        const { code, io } = await check(["policy.json"], { "policy.json": JSON.stringify({ providers: { allowed: ["anthropic"] }, schemaVersion: 1 }) });

        expect(code).toBe(EXIT.error);
        expect(io.stderr.text()).toContain("invalid:");
        expect(io.stderr.text()).toContain('"openrouter"');
    });

    it("refuses a typo'd key and bad JSON", async () => {
        const typo = await check(["a.json"], { "a.json": JSON.stringify({ modles: {}, schemaVersion: 1 }) });
        const broken = await check(["b.json"], { "b.json": "{ nope" });

        expect([typo.code, broken.code]).toEqual([EXIT.error, EXIT.error]);
    });

    it("warns, and still exits 0, when the lists leave search on keywords", async () => {
        const { code, io } = await check(["policy.json"], {
            "policy.json": JSON.stringify({ models: { allowed: ["gpt-5"] }, providers: { allowed: ["openrouter"] }, schemaVersion: 1 }),
        });

        expect(code).toBe(EXIT.ok);

        const out = io.stdout.text();

        expect(out).toContain('"bge-m3"');
        expect(out).toContain('"bge-reranker-base"');
        expect(out).toContain('"cloudflare"');
    });

    it("accepts a document that still names the retired brief setting, warns that it is ignored, and keeps the exit code 0", async () => {
        const document = JSON.stringify({
            models: { allowed: ["gpt-5", "bge-m3", "bge-reranker-base"] },
            schemaVersion: 1,
            settings: { dailyBriefEnabled: { locked: true, value: false }, memoryEnabled: { locked: true, value: false } },
        });
        const text = await check(["policy.json"], { "policy.json": document });

        expect(text.code).toBe(EXIT.ok);
        expect(text.io.stdout.text()).toContain("valid:");
        expect(text.io.stdout.text()).toContain("settings.dailyBriefEnabled is no longer a managed setting and is ignored");

        const json = await check(["policy.json", "--json"], { "policy.json": document });

        expect(JSON.parse(json.io.stdout.text())).toMatchObject({ ignored: [{ key: "dailyBriefEnabled" }], ok: true });
    });

    it("prints a machine-readable answer with --json", async () => {
        const accepted = await check(["policy.json", "--json"], { "policy.json": JSON.stringify({ models: { allowed: ["gpt-5"] }, schemaVersion: 1 }) });

        expect(JSON.parse(accepted.io.stdout.text())).toMatchObject({
            ok: true,
            warnings: [{ code: "embedding-model-missing" }, { code: "rerank-model-missing" }],
        });

        const refused = await check(["policy.json", "--json"], { "policy.json": "[]" });

        expect(refused.code).toBe(EXIT.error);
        expect(JSON.parse(refused.io.stdout.text())).toEqual({ error: "The policy must be a JSON object", ok: false });
    });

    it("reads stdin for `-`, and says so when nothing is piped", async () => {
        const piped = await check(["-"], {}, VALID);

        expect(piped.code).toBe(EXIT.ok);

        const none = await check(["-"]);

        expect(none.code).toBe(EXIT.usage);
        expect(none.io.stderr.text()).toContain("Nothing piped");
    });

    it("is a usage error without a file, for a missing file, and for a bare `policy`", async () => {
        const bare = await check([]);

        expect(bare.code).toBe(EXIT.usage);

        const missing = await check(["nope.json"]);

        expect(missing.code).toBe(EXIT.usage);
        expect(missing.io.stderr.text()).toContain("Cannot read nope.json");

        const io = ioFor();

        expect(await run(["policy"], { io } as unknown as Context)).toBe(EXIT.usage);
        expect(io.stderr.text()).toContain("policy check");
    });
});

describe("policy show", () => {
    const ENTRY = {
        canEdit: true,
        organizationId: "org_acme",
        organizationName: "Acme Research",
        organizationSlug: "acme-research",
        policy: {
            maxThreadMode: "supervised",
            models: { allowed: ["gpt-5"] },
            permissionCap: "ask",
            providers: { allowed: ["openrouter", "cloudflare"] },
            retention: { archivedDays: 90 },
            schemaVersion: 1,
            settings: { memoryEnabled: { locked: true, value: false } },
            telemetry: "off",
        },
        revision: 3,
        role: "owner",
        unreadable: false,
        updatedAt: Date.UTC(2026, 10, 4, 12),
    };

    const show = async (argv: string[], data: unknown[]) => {
        const urls: string[] = [];
        const io = ioFor();
        const context = {
            fetch: async (url: string) => {
                urls.push(url);

                return Response.json({ data, nextCursor: null });
            },
            io,
            stdinIsTTY: true,
        } as unknown as Context;
        const code = await run(["policy", "show", ...argv, "--api-key", "nk_1", "--api-url", "https://api.test"], context);

        return { code, io, urls };
    };

    it("prints each organization's policy and what its lists leave out", async () => {
        const { code, io, urls } = await show([], [ENTRY]);
        const out = io.stdout.text();

        expect(code).toBe(EXIT.ok);
        expect(urls).toEqual(["https://api.test/api/v1/policy?limit=100"]);
        expect(out).toContain("Acme Research (org_acme) - owner, can edit; revision 3");
        expect(out).toContain("models:        gpt-5");
        expect(out).toContain("providers:     openrouter, cloudflare");
        expect(out).toContain("retention:     archived chats are deleted after 90 days");
        expect(out).toContain("setting memoryEnabled: locked off");
        expect(out).toContain("telemetry:     off for every member");
        expect(out).toContain('"bge-m3"');
    });

    it("names one organization with --org, and refuses the flag elsewhere", async () => {
        const { urls } = await show(["--org", "org_acme"], [ENTRY]);

        expect(urls).toEqual(["https://api.test/api/v1/policy?organization=org_acme&limit=100"]);

        const io = ioFor();

        expect(await run(["models", "--org", "x"], { io } as unknown as Context)).toBe(EXIT.usage);
        expect(io.stderr.text()).toContain("has no --org");
    });

    it("says so for an organization with no policy, an unreadable one, and no organization", async () => {
        const none = await show([], [{ ...ENTRY, canEdit: false, policy: null, revision: null, role: "member" }]);

        expect(none.io.stdout.text()).toContain("member; no policy yet");
        expect(none.io.stdout.text()).toContain("No policy set");

        const broken = await show([], [{ ...ENTRY, policy: null, unreadable: true }]);

        expect(broken.io.stdout.text()).toContain("cannot be read");
        expect(broken.io.stdout.text()).toContain("Replace it in the app");

        const brokenForMember = await show([], [{ ...ENTRY, canEdit: false, policy: null, role: "member", unreadable: true }]);

        expect(brokenForMember.io.stdout.text()).toContain("An organization owner can replace it in the app");
        const empty = await show([], []);

        expect(empty.io.stdout.text()).toContain("You belong to no organization");
    });

    it("follows the pages of organizations, so a long list is not cut", async () => {
        const urls: string[] = [];
        const io = ioFor();
        const context = {
            fetch: async (url: string) => {
                urls.push(url);

                const isFirst = !url.includes("cursor=");

                return Response.json(
                    isFirst
                        ? { data: [{ ...ENTRY, organizationId: "org_one", organizationName: "One" }], nextCursor: "next-page" }
                        : { data: [{ ...ENTRY, organizationId: "org_two", organizationName: "Two" }], nextCursor: null },
                );
            },
            io,
            stdinIsTTY: true,
        } as unknown as Context;

        expect(await run(["policy", "show", "--api-key", "nk_1", "--api-url", "https://api.test"], context)).toBe(EXIT.ok);
        expect(urls).toHaveLength(2);
        expect(urls[1]).toContain("cursor=next-page");
        expect(io.stdout.text()).toContain("One (org_one)");
        expect(io.stdout.text()).toContain("Two (org_two)");
    });

    it("does not stop at a thousand organizations: it follows the cursor to the last page", async () => {
        const TOTAL = 1250;
        const io = ioFor();
        const context = {
            fetch: async (url: string) => {
                const start = Number(new URL(url).searchParams.get("cursor") ?? "0");
                const end = Math.min(start + 100, TOTAL);
                const data = Array.from({ length: end - start }, (_, index) => {
                    return { ...ENTRY, organizationId: `org_${String(start + index)}`, organizationName: `Org ${String(start + index)}` };
                });

                return Response.json({ data, nextCursor: end < TOTAL ? String(end) : null });
            },
            io,
            stdinIsTTY: true,
        } as unknown as Context;

        expect(await run(["policy", "show", "--json", "--api-key", "nk_1", "--api-url", "https://api.test"], context)).toBe(EXIT.ok);

        const printed = JSON.parse(io.stdout.text()) as { organizationId: string }[];

        expect(printed).toHaveLength(TOTAL);
        expect(printed.at(-1)?.organizationId).toBe(`org_${String(TOTAL - 1)}`);
    });

    it("prints the entries as JSON with --json", async () => {
        const { io } = await show(["--json"], [ENTRY]);

        expect(JSON.parse(io.stdout.text())).toEqual([ENTRY]);
    });
});
