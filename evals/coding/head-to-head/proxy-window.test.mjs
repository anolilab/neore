// Run with `node --test evals/coding/head-to-head/proxy-window.test.mjs`. Starts proxy.mjs with a declared window of 1,000 tokens against a fake upstream on 127.0.0.1:
// no network, no real key. The window is only recorded, never enforced by a refusal: every request is forwarded.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const proxyFile = fileURLToPath(new URL("proxy.mjs", import.meta.url));
const NOTE = "canary-request-body-text";
const WINDOW = 1000;

const freePort = () =>
    new Promise((resolve) => {
        const probe = http.createServer().listen(0, "127.0.0.1", () => {
            const { port } = probe.address();

            probe.close(() => resolve(port));
        });
    });

const answer = (usage) => JSON.stringify({ model: "claude-sonnet-5-6", usage });

describe("proxy.mjs with a declared window", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "h2h-window-test-"));
    let upstream;
    let child;
    let port;
    let log;
    let nextUsage = {};

    const message = (tag) =>
        new Promise((resolve, reject) => {
            const request = http.request(
                { headers: { "x-api-key": "placeholder" }, hostname: "127.0.0.1", method: "POST", path: `/r/${tag}/v1/messages`, port },
                (res) => {
                    let text = "";

                    res.setEncoding("utf8");
                    res.on("data", (chunk) => (text += chunk));
                    res.on("end", () => resolve({ status: res.statusCode, text }));
                },
            );

            request.on("error", reject);
            request.end(JSON.stringify({ model: "claude-sonnet-5-6", note: NOTE }));
        });

    const get = (route) =>
        new Promise((resolve, reject) => {
            http.get({ hostname: "127.0.0.1", path: route, port }, (res) => {
                let text = "";

                res.setEncoding("utf8");
                res.on("data", (chunk) => (text += chunk));
                res.on("end", () => resolve(JSON.parse(text)));
            }).on("error", reject);
        });

    const lines = () =>
        readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));

    before(async () => {
        upstream = http.createServer((req, res) => {
            req.resume();
            req.on("end", () => {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(answer(nextUsage));
            });
        });
        await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
        port = await freePort();
        log = path.join(folder, "proxy.jsonl");
        child = spawn(process.execPath, [proxyFile], {
            env: {
                ...process.env,
                H2H_LOG: log,
                H2H_PORT: String(port),
                H2H_RUN_MAX_USD: "50",
                H2H_TOTAL_MAX_USD: "100",
                H2H_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
                H2H_UPSTREAM_KEY: "canary-real-key-value",
                H2H_WINDOW_TOKENS: String(WINDOW),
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

    it("records the input side of every request and marks the ones over the window, and forwards them all", async () => {
        nextUsage = { cache_creation_input_tokens: 100, cache_read_input_tokens: 600, input_tokens: 50, output_tokens: 10 };
        assert.equal((await message("run-a")).status, 200);
        nextUsage = { cache_creation_input_tokens: 0, cache_read_input_tokens: 900, input_tokens: 101, output_tokens: 10 };
        assert.equal((await message("run-a")).status, 200, "a request over the window is not refused");
        nextUsage = { cache_creation_input_tokens: 0, cache_read_input_tokens: 500, input_tokens: 500, output_tokens: 10 };
        assert.equal((await message("run-a")).status, 200);

        const mine = lines().filter((line) => line.tag === "run-a");

        assert.deepEqual(
            mine.map((line) => [line.inputSide, line.overWindow === true]),
            [
                [750, false],
                [1001, true],
                [1000, false],
            ],
            "the window itself is allowed: over means more than the window",
        );
    });

    it("sums each run on its own: requests, peak, fresh input and requests over the window", async () => {
        nextUsage = { cache_creation_input_tokens: 40, cache_read_input_tokens: 0, input_tokens: 10, output_tokens: 1 };
        await message("run-b");
        nextUsage = { cache_creation_input_tokens: 5, cache_read_input_tokens: 2000, input_tokens: 3, output_tokens: 1 };
        await message("run-b");

        const runs = await get("/__h2h/runs");

        assert.deepEqual(runs["run-a"], { freshInput: 100 + 50 + 101 + 500, overWindow: 1, peak: 1001, requests: 3 });
        assert.deepEqual(runs["run-b"], { freshInput: 10 + 40 + 3 + 5, overWindow: 1, peak: 2008, requests: 2 });
        assert.equal((await get("/__h2h/stats")).windowTokens, WINDOW);
    });

    it("never writes the body, the key or the placeholder into the log", () => {
        const text = readFileSync(log, "utf8");

        for (const secret of [NOTE, "canary-real-key-value", "placeholder"]) {
            assert.equal(text.includes(secret), false, secret);
        }
    });
});
