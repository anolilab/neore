// Run with `node --test evals/coding/head-to-head/proxy.test.mjs evals/coding/head-to-head/launch.test.mjs`. Starts proxy.mjs against a fake upstream on 127.0.0.1: no network, no real key.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const proxyFile = fileURLToPath(new URL("proxy.mjs", import.meta.url));
const REAL_KEY = "canary-real-key-value";
const BODY_TEXT = "canary-request-body-text";
const SONNET = "claude-sonnet-5-6";
const HAIKU = "claude-haiku-5-5";

// A message request: the model it names is what the proxy prices and checks; the note is text that must never reach its log.
const bodyFor = (model = SONNET, note = BODY_TEXT) => JSON.stringify({ model, note });

const freePort = () =>
    new Promise((resolve) => {
        const probe = http.createServer().listen(0, "127.0.0.1", () => {
            const { port } = probe.address();

            probe.close(() => resolve(port));
        });
    });

const sse = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const streamed = (usage, delta) =>
    sse([
        { message: { model: "claude-sonnet-5-6", usage }, type: "message_start" },
        { type: "content_block_delta" },
        { type: "message_delta", usage: delta },
        { type: "message_stop" },
    ]);

describe("proxy.mjs", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "h2h-proxy-test-"));
    const seen = [];
    let reply = () => ({ body: "", status: 200, type: "text/event-stream" });
    let upstream;
    let child;
    let port;
    let log;

    const call = (tag, { headers = {}, body = bodyFor() } = {}) =>
        new Promise((resolve, reject) => {
            const request = http.request(
                {
                    headers: { "x-api-key": "placeholder", authorization: ["Bearer", "placeholder"].join(" "), ...headers },
                    hostname: "127.0.0.1",
                    method: "POST",
                    path: `/r/${tag}/v1/messages?beta=true`,
                    port,
                },
                (res) => {
                    let text = "";

                    res.setEncoding("utf8");
                    res.on("data", (chunk) => (text += chunk));
                    res.on("end", () => resolve({ status: res.statusCode, text }));
                },
            );

            request.on("error", reject);
            request.end(body);
        });

    const lines = () =>
        readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));

    before(async () => {
        upstream = http.createServer((req, res) => {
            let body = "";

            req.on("data", (chunk) => (body += chunk));
            req.on("end", () => {
                seen.push({ body, headers: req.headers, url: req.url });

                const answer = reply();

                res.writeHead(answer.status, { "content-type": answer.type });
                res.end(answer.body);
            });
        });
        await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
        port = await freePort();
        log = path.join(folder, "proxy.jsonl");
        // A run stops at $0.0020 and everything at $0.0040, so both stops are reached by a few requests of $0.0013.
        child = spawn(process.execPath, [proxyFile], {
            env: {
                ...process.env,
                H2H_LOG: log,
                H2H_PORT: String(port),
                H2H_RUN_MAX_USD: "0.0020",
                H2H_TOTAL_MAX_USD: "0.0040",
                H2H_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
                H2H_UPSTREAM_KEY: REAL_KEY,
            },
            stdio: ["ignore", "ignore", "pipe"],
        });
        await new Promise((resolve, reject) => {
            child.stderr.setEncoding("utf8");
            child.stderr.on("data", (text) => (text.includes("127.0.0.1") ? resolve() : undefined));
            child.once("exit", () => reject(new Error("the proxy exited")));
        });
    });

    after(() => {
        child.kill();
        upstream.close();
        rmSync(folder, { force: true, recursive: true });
    });

    it("sets the real key upstream, drops the agent's credential and strips the run tag", async () => {
        reply = () => ({
            body: streamed(
                {
                    cache_creation: { ephemeral_5m_input_tokens: 200 },
                    cache_creation_input_tokens: 200,
                    cache_read_input_tokens: 1000,
                    input_tokens: 100,
                    output_tokens: 1,
                },
                { output_tokens: 50 },
            ),
            status: 200,
            type: "text/event-stream",
        });

        const answer = await call("claude__task-a");

        assert.equal(answer.status, 200);
        assert.match(answer.text, /message_stop/u);
        assert.equal(seen.at(-1).headers["x-api-key"], REAL_KEY);
        assert.equal(seen.at(-1).headers.authorization, undefined);
        assert.equal(seen.at(-1).headers["accept-encoding"], "identity");
        assert.equal(seen.at(-1).url, "/v1/messages?beta=true");
        assert.equal(seen.at(-1).body, bodyFor());
    });

    it("prices the tokens by type at the list prices: cache reads at 0.1, 5-minute writes at 2.5", () => {
        const [line] = lines();

        assert.deepEqual(
            { cr: line.cr, cw5: line.cw5, in: line.in, out: line.out, model: line.model, priced: line.priced, tag: line.tag },
            { cr: 1000, cw5: 200, in: 100, out: 50, model: "claude-sonnet-5-6", priced: "list", tag: "claude__task-a" },
        );
        // (100 * 2 + 50 * 10 + 1000 * 0.1 + 200 * 2.5) / 1e6
        assert.ok(Math.abs(line.costUsd - 0.0013) < 1e-12, `cost ${line.costUsd}`);
    });

    it("reads a whole JSON answer and prices haiku at its own rates: a one-hour write at $0.20", async () => {
        reply = () => ({
            body: JSON.stringify({
                model: HAIKU,
                usage: { cache_creation: { ephemeral_1h_input_tokens: 100 }, cache_creation_input_tokens: 100, input_tokens: 0, output_tokens: 0 },
            }),
            status: 200,
            type: "application/json",
        });
        await call("opencode__task-b", { body: bodyFor(HAIKU) });

        const line = lines().at(-1);

        assert.equal(line.cw1h, 100);
        assert.equal(line.cw5, 0);
        assert.equal(line.model, HAIKU);
        assert.equal(line.priced, "list");
        assert.ok(Math.abs(line.costUsd - 0.00002) < 1e-12, `cost ${line.costUsd}`);
    });

    it("stops one run at its cap and everything at the total cap, with a 403 that never reaches upstream", async () => {
        reply = () => ({
            body: streamed(
                {
                    cache_creation: { ephemeral_5m_input_tokens: 200 },
                    cache_creation_input_tokens: 200,
                    cache_read_input_tokens: 1000,
                    input_tokens: 100,
                    output_tokens: 1,
                },
                { output_tokens: 50 },
            ),
            status: 200,
            type: "text/event-stream",
        });

        // Tag A has cost 0.0013; one more reaches 0.0026 > the run cap 0.0020 and is the last it gets.
        assert.equal((await call("claude__task-a")).status, 200);

        const before = seen.length;

        assert.equal((await call("claude__task-a")).status, 403);
        assert.equal(seen.length, before, "a refused request is not forwarded");
        // 0.0026 + 0.00002 so far; two requests of a fresh tag take the total past its cap of 0.0040, and the next tag is refused for that.
        assert.equal((await call("claude__task-b")).status, 200);
        assert.equal((await call("claude__task-b")).status, 200);
        assert.equal((await call("claude__task-fresh")).status, 403);
        assert.match(JSON.stringify(lines().filter((line) => line.stop)), /total/u);
    });

    it("never writes the key, a header or a body to its log", () => {
        const text = readFileSync(log, "utf8");

        for (const secret of [REAL_KEY, BODY_TEXT, "placeholder", "x-api-key", "authorization"]) {
            assert.equal(text.includes(secret), false, `the log holds ${secret}`);
        }
    });
});

describe("proxy.mjs and an upstream limit", () => {
    it("hands a 429 back as it came and counts nothing for it", async () => {
        const folder = mkdtempSync(path.join(tmpdir(), "h2h-proxy-429-"));
        const limited = http.createServer((req, res) => {
            req.resume();
            res.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
            res.end(JSON.stringify({ error: { type: "rate_limit_error" }, type: "error" }));
        });

        await new Promise((resolve) => limited.listen(0, "127.0.0.1", resolve));

        const port = await freePort();
        const proc = spawn(process.execPath, [proxyFile], {
            env: {
                ...process.env,
                H2H_LOG: path.join(folder, "p.jsonl"),
                H2H_PORT: String(port),
                H2H_UPSTREAM: `http://127.0.0.1:${limited.address().port}`,
                H2H_UPSTREAM_KEY: REAL_KEY,
            },
            stdio: ["ignore", "ignore", "pipe"],
        });

        try {
            await new Promise((resolve) => proc.stderr.on("data", resolve));

            const answer = await new Promise((resolve, reject) => {
                const request = http.request({ hostname: "127.0.0.1", method: "POST", path: "/r/t/v1/messages", port }, (res) => {
                    res.resume();
                    res.on("end", () => resolve({ retryAfter: res.headers["retry-after"], status: res.statusCode }));
                });

                request.on("error", reject);
                request.end(bodyFor());
            });

            assert.deepEqual(answer, { retryAfter: "7", status: 429 });

            const [line] = readFileSync(path.join(folder, "p.jsonl"), "utf8")
                .split("\n")
                .filter(Boolean)
                .map((text) => JSON.parse(text));

            assert.equal(line.status, 429);
            assert.equal(line.costUsd, 0);
        } finally {
            proc.kill();
            limited.close();
            rmSync(folder, { force: true, recursive: true });
        }
    });
});

describe("proxy.mjs, what it forwards and what it counts", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "h2h-proxy-guard-"));
    const log = path.join(folder, "p.jsonl");
    const reached = [];
    let hang;
    let stuck;
    let proc;
    let port;

    const request = (method, route, onResponse, body = bodyFor(), headers = {}) =>
        new Promise((resolve, reject) => {
            const call = http.request({ headers, hostname: "127.0.0.1", method, path: route, port }, (res) => {
                onResponse?.(res, call);
                res.resume();
                res.on("end", () => resolve(res.statusCode));
                res.on("close", () => resolve(res.statusCode));
            });

            call.on("error", reject);
            call.end(method === "POST" ? body : undefined);
        });

    before(async () => {
        stuck = http.createServer((req, res) => {
            reached.push(`${req.method} ${req.url}`);
            req.resume();
            res.writeHead(200, { "content-type": "text/event-stream" });
            // The answer begins (its input tokens are stated) and then stalls: the agent hangs up before the end. A silent one never states any.
            if (req.headers["x-test-silent"] === undefined) {
                res.write(sse([{ message: { model: SONNET, usage: { input_tokens: 100, output_tokens: 1 } }, type: "message_start" }]));
            } else {
                res.flushHeaders();
            }

            hang = res;
        });
        await new Promise((resolve) => stuck.listen(0, "127.0.0.1", resolve));
        port = await freePort();
        proc = spawn(process.execPath, [proxyFile], {
            env: { ...process.env, H2H_LOG: log, H2H_PORT: String(port), H2H_UPSTREAM: `http://127.0.0.1:${stuck.address().port}`, H2H_UPSTREAM_KEY: REAL_KEY },
            stdio: ["ignore", "ignore", "pipe"],
        });
        await new Promise((resolve) => proc.stderr.once("data", resolve));
    });

    after(() => {
        hang?.destroy();
        proc.kill();
        stuck.close();
        rmSync(folder, { force: true, recursive: true });
    });

    it("refuses a path without a run tag and a call that is not a message, a token count or a model lookup", async () => {
        assert.equal(await request("POST", "/v1/messages"), 403);
        assert.equal(await request("POST", "/r/claude__t/v1/organizations/keys"), 403);
        assert.equal(await request("DELETE", "/r/claude__t/v1/messages"), 403);
        assert.deepEqual(reached, [], "nothing was forwarded");
    });

    it("refuses a model with no price, and a body over the cap, before anything leaves", async () => {
        assert.equal(await request("POST", "/r/claude__t/v1/messages", undefined, bodyFor("claude-opus-5-6")), 403);
        assert.equal(await request("POST", "/r/claude__t/v1/messages", undefined, "not json"), 403);
        assert.equal(await request("POST", "/r/claude__t/v1/messages", undefined, JSON.stringify({ note: "no model" })), 403);
        assert.equal(await request("POST", "/r/claude__t/v1/messages", undefined, bodyFor(SONNET, "x".repeat(17 * 1024 * 1024))), 413);
        assert.deepEqual(reached, [], "nothing was forwarded");
    });

    it("counts a request the agent hangs up on with the usage seen so far, once", async () => {
        await request("POST", "/r/claude__t/v1/messages", (res, call) => {
            res.once("data", () => call.destroy());
        });

        const line = await new Promise((resolve) => {
            const look = () => {
                const found = readFileSync(log, "utf8")
                    .split("\n")
                    .filter(Boolean)
                    .map((text) => JSON.parse(text))
                    .filter((entry) => entry.partial);

                // repo-rule-disable-next-line real-delay-in-test -- a poll: it looks again until the log holds the entry
                found.length > 0 ? resolve(found) : setTimeout(look, 20);
            };

            look();
        });

        assert.equal(line.length, 1);
        assert.equal(line[0].in, 100);
        assert.ok(Math.abs(line[0].costUsd - 0.00021) < 1e-12);
    });
});

describe("proxy.mjs, a request that ends without usage", () => {
    it("is counted at an estimate of its input tokens, and says so", async () => {
        const silent = http.createServer((req, res) => {
            req.resume();
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.flushHeaders();
        });
        const folder = mkdtempSync(path.join(tmpdir(), "h2h-proxy-est-"));

        await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));

        const port = await freePort();
        const proc = spawn(process.execPath, [proxyFile], {
            env: {
                ...process.env,
                H2H_LOG: path.join(folder, "p.jsonl"),
                H2H_PORT: String(port),
                H2H_UPSTREAM: `http://127.0.0.1:${silent.address().port}`,
                H2H_UPSTREAM_KEY: REAL_KEY,
            },
            stdio: ["ignore", "ignore", "pipe"],
        });

        try {
            await new Promise((resolve) => proc.stderr.once("data", resolve));

            const body = bodyFor(HAIKU, "y".repeat(4000));

            await new Promise((resolve) => {
                const call = http.request({ hostname: "127.0.0.1", method: "POST", path: "/r/opencode__t/v1/messages", port });

                call.on("error", resolve);
                call.on("close", resolve);
                call.end(body);
                // The answer's headers are not even flushed to the agent yet when it gives up.
                // repo-rule-disable-next-line real-delay-in-test -- the agent gives up before the answer's headers are flushed to it: the delay is its patience
                setTimeout(() => call.destroy(), 300);
            });

            const lines = await new Promise((resolve) => {
                const look = () => {
                    const found = existsSync(path.join(folder, "p.jsonl"))
                        ? readFileSync(path.join(folder, "p.jsonl"), "utf8")
                              .split("\n")
                              .filter(Boolean)
                              .map((text) => JSON.parse(text))
                        : [];

                    // repo-rule-disable-next-line real-delay-in-test -- a poll: it looks again until the log holds the entry
                    found.length > 0 ? resolve(found) : setTimeout(look, 20);
                };

                look();
            });

            assert.equal(lines.length, 1);
            assert.equal(lines[0].estimated, true);
            assert.equal(lines[0].partial, true);
            assert.equal(lines[0].in, Math.ceil(Buffer.byteLength(body) / 4));
            // The input estimate at haiku's $0.10 per million.
            assert.ok(Math.abs(lines[0].costUsd - (lines[0].in * 0.1) / 1e6) < 1e-12);
        } finally {
            proc.kill();
            silent.close();
            rmSync(folder, { force: true, recursive: true });
        }
    });
});

describe("proxy.mjs prices haiku by the request's whole prompt", () => {
    it("charges the over-100k tier on a long prompt, cache reads included", async () => {
        const answer = http.createServer((req, res) => {
            req.resume();
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ model: HAIKU, usage: { cache_read_input_tokens: 90_000, input_tokens: 20_000, output_tokens: 1000 } }));
        });
        const folder = mkdtempSync(path.join(tmpdir(), "h2h-proxy-tier-"));

        await new Promise((resolve) => answer.listen(0, "127.0.0.1", resolve));

        const port = await freePort();
        const proc = spawn(process.execPath, [proxyFile], {
            env: {
                ...process.env,
                H2H_LOG: path.join(folder, "p.jsonl"),
                H2H_PORT: String(port),
                H2H_UPSTREAM: `http://127.0.0.1:${answer.address().port}`,
                H2H_UPSTREAM_KEY: REAL_KEY,
            },
            stdio: ["ignore", "ignore", "pipe"],
        });

        try {
            await new Promise((resolve) => proc.stderr.once("data", resolve));
            await new Promise((resolve, reject) => {
                const call = http.request({ hostname: "127.0.0.1", method: "POST", path: "/r/opencode__t/v1/messages", port }, (res) => {
                    res.resume();
                    res.on("end", resolve);
                });

                call.on("error", reject);
                call.end(bodyFor(HAIKU));
            });

            const [line] = readFileSync(path.join(folder, "p.jsonl"), "utf8")
                .split("\n")
                .filter(Boolean)
                .map((text) => JSON.parse(text));

            // 110,000 prompt tokens: the second tier, input $0.50, cache read $0.05, output $2.50.
            assert.ok(Math.abs(line.costUsd - (20_000 * 0.5 + 90_000 * 0.05 + 1000 * 2.5) / 1e6) < 1e-12, `cost ${line.costUsd}`);
        } finally {
            proc.kill();
            answer.close();
            rmSync(folder, { force: true, recursive: true });
        }
    });
});
