#!/usr/bin/env node
/**
 * A metering proxy for the head-to-head eval: one file, no dependencies.
 *
 * Every agent under test is pointed at `http://<host>:<port>/r/<tag>/...` (`<tag>` names the agent and the run). The proxy
 * forwards the request to the Anthropic API with the real key, which only this process holds (`H2H_UPSTREAM_KEY`), and writes ONE
 * line per request to a JSONL file: the tag, the HTTP status, the model the response names, and the usage numbers. It never logs a
 * header or a body, never writes the key, and never retries or works around a limit: a 429 or a 5xx goes back to the agent as it came.
 *
 * It binds 127.0.0.1 only. What it enforces, because a third-party agent reports no dollar cost over ACP:
 *   - only a tagged path, and only POST /v1/messages, POST /v1/messages/count_tokens and GET /v1/models, are forwarded (403 otherwise);
 *   - a message call must name a model in the price table (claude-sonnet-5-6, claude-haiku-5-5), else a 403: nothing it cannot price leaves;
 *   - a request body over 16 MB is refused with a 413;
 *   - `H2H_RUN_MAX_USD`: once one tag has cost that much (list price), further requests of the tag get a 403;
 *   - `H2H_TOTAL_MAX_USD`: once everything has cost that much, every request gets a 403;
 *   - a request that ends early, or without usage, is counted once: with the usage seen so far, or at an estimate of its input tokens (`partial`, `estimated`).
 *
 * Environment: H2H_UPSTREAM_KEY (required), H2H_LOG (the JSONL file, required), H2H_PORT (default 8799),
 * H2H_RUN_MAX_USD (default 3), H2H_TOTAL_MAX_USD (default 45), H2H_UPSTREAM (default https://api.anthropic.com),
 * H2H_WINDOW_TOKENS (default 0: none; a declared context window, never enforced by a refusal: requests over it are marked `overWindow` in the log).
 * `GET /__h2h/stats` answers the totals as JSON; `GET /__h2h/runs` the figures of each run tag (`requests`, `peak`, `freshInput`, `overWindow`).
 */
import { appendFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const key = process.env.H2H_UPSTREAM_KEY ?? "";
const logFile = process.env.H2H_LOG ?? "";
const port = Number(process.env.H2H_PORT ?? 8799);
const runMax = Number(process.env.H2H_RUN_MAX_USD ?? 3);
const totalMax = Number(process.env.H2H_TOTAL_MAX_USD ?? 45);
const upstream = new URL(process.env.H2H_UPSTREAM ?? "https://api.anthropic.com");

if (key === "" || logFile === "") {
    console.error("H2H_UPSTREAM_KEY and H2H_LOG are required");
    process.exit(2);
}

// US dollars per million tokens, from the vendor's pricing page (platform.claude.com/docs/en/about-claude/pricing, read 2026-12-23). A model that is not
// in this table is refused before the request is forwarded: the proxy only forwards what it can price. Haiku 5.5 is priced by the request's whole prompt
// (input, cache reads and cache writes together): up to 100,000 tokens the first tier, over it the second.
const PRICES = {
    "claude-haiku-5-5": [
        { cacheRead: 0.01, cacheWrite1h: 0.2, cacheWrite5m: 0.125, input: 0.1, output: 0.5, promptUpTo: 100_000 },
        { cacheRead: 0.05, cacheWrite1h: 1, cacheWrite5m: 0.625, input: 0.5, output: 2.5, promptUpTo: Number.POSITIVE_INFINITY },
    ],
    "claude-sonnet-5-6": [{ cacheRead: 0.1, cacheWrite1h: 4, cacheWrite5m: 2.5, input: 2, output: 10, promptUpTo: Number.POSITIVE_INFINITY }],
};

const costOf = (model, u) => {
    const rate = PRICES[model].find((tier) => u.in + u.cr + u.cw <= tier.promptUpTo);

    return (u.in * rate.input + u.out * rate.output + u.cr * rate.cacheRead + u.cw5 * rate.cacheWrite5m + u.cw1h * rate.cacheWrite1h) / 1_000_000;
};

// The calls forwarded upstream: [method, path pattern]. Anything else is refused, so the key cannot be used for another part of the API.
const ALLOWED = [
    ["POST", /^\/v1\/messages$/u],
    ["POST", /^\/v1\/messages\/count_tokens$/u],
    ["GET", /^\/v1\/models(\/[\w.:-]+)?$/u],
];

// The largest request body the proxy holds in memory to read its model from; a bigger one is refused with a 413.
const MAX_BODY = 16 * 1024 * 1024;

// The declared window of a long-session track (`H2H_WINDOW_TOKENS`, 0 for none): the proxy never refuses a request for it (a refusal would change each agent's behaviour in its
// own way); it records, per request, the input side (input, cache read and cache write tokens) and whether it was over the window, and per run (tag) the figures
// `summarize.py` judges a long session by: the most the input side reached (`peak`), the tokens sent to the model for the first time (`freshInput`: uncached input and cache writes,
// summed over the requests), and how many requests went over the window.
const windowTokens = Number(process.env.H2H_WINDOW_TOKENS ?? 0);
const runs = new Map();

const noteRun = (tag, usage, inputSide) => {
    const run = runs.get(tag) ?? { freshInput: 0, overWindow: 0, peak: 0, requests: 0 };

    run.requests += 1;
    run.peak = Math.max(run.peak, inputSide);
    run.freshInput += usage.in + usage.cw;
    run.overWindow += windowTokens > 0 && inputSide > windowTokens ? 1 : 0;
    runs.set(tag, run);
};

const spent = new Map();
let total = 0;
let requests = 0;
// The real upstream is https; a plain-http address is for the test's fake upstream.
const transport = upstream.protocol === "http:" ? http : https;
const agent = new transport.Agent({ keepAlive: true, maxSockets: 16 });

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** Pulls the usage numbers (and nothing else) out of a response, streamed (SSE) or whole (JSON). */
const reader = () => {
    const usage = { cr: 0, cw: 0, cw1h: 0, cw5: 0, in: 0, out: 0 };
    let model = "";
    let buffer = "";
    let whole = "";
    let sse = false;

    const take = (u) => {
        if (u === null || typeof u !== "object") {
            return;
        }

        // message_start carries the input side; message_delta repeats the cumulative figures: the last non-zero one wins.
        usage.in = num(u.input_tokens) || usage.in;
        usage.out = num(u.output_tokens) || usage.out;
        usage.cr = num(u.cache_read_input_tokens) || usage.cr;
        usage.cw = num(u.cache_creation_input_tokens) || usage.cw;

        if (u.cache_creation !== null && typeof u.cache_creation === "object") {
            usage.cw5 = num(u.cache_creation.ephemeral_5m_input_tokens) || usage.cw5;
            usage.cw1h = num(u.cache_creation.ephemeral_1h_input_tokens) || usage.cw1h;
        }
    };

    const event = (json) => {
        if (json.type === "message_start" && json.message !== undefined) {
            model = typeof json.message.model === "string" ? json.message.model : model;
            take(json.message.usage);
        } else if (json.type === "message_delta") {
            take(json.usage);
        }
    };

    return {
        chunk: (text, contentType) => {
            if (contentType.includes("text/event-stream")) {
                sse = true;
                buffer += text;
                let at = buffer.indexOf("\n");

                while (at !== -1) {
                    const line = buffer.slice(0, at).trim();

                    buffer = buffer.slice(at + 1);
                    at = buffer.indexOf("\n");

                    if (line.startsWith("data:")) {
                        try {
                            event(JSON.parse(line.slice(5)));
                        } catch {
                            // not JSON: nothing to read
                        }
                    }
                }
            } else if (whole.length < 8_000_000) {
                whole += text;
            }
        },
        done: () => {
            if (!sse && whole !== "") {
                try {
                    const json = JSON.parse(whole);

                    model = typeof json.model === "string" ? json.model : model;
                    take(json.usage);
                } catch {
                    // an error body or a non-JSON answer: no usage
                }
            }

            // A total that arrives without the 5m/1h split is a 5-minute write (the default).
            if (usage.cw5 + usage.cw1h === 0) {
                usage.cw5 = usage.cw;
            }

            return { model, usage };
        },
    };
};

const log = (line) => {
    appendFileSync(logFile, `${JSON.stringify(line)}\n`);
};

const refuse = (res, tag, why, code = 403) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `head-to-head budget stop: ${why}`, type: "permission_error" }, type: "error" }));
    log({ tag, status: code, stop: why, t: new Date().toISOString() });
};

const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://local");

    if (url.pathname === "/__h2h/stats") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ requests, totalUsd: total, windowTokens }));

        return;
    }

    if (url.pathname === "/__h2h/runs") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(Object.fromEntries(runs)));

        return;
    }

    const match = /^\/r\/([\w.-]{1,120})(\/.*)?$/u.exec(url.pathname);

    // Only a tagged run may use the key, and only for the calls a coding agent makes: a message, a token count, a model lookup.
    if (match === null) {
        refuse(res, "untagged", "no run tag in the path");
        req.resume();

        return;
    }

    const tag = match[1];
    const route = match[2] ?? "/";
    const path = `${route}${url.search}`;

    if (!ALLOWED.some(([method, pattern]) => method === req.method && pattern.test(route))) {
        refuse(res, tag, `${req.method} ${route} is not a call this proxy forwards`);
        req.resume();

        return;
    }

    if (total >= totalMax) {
        refuse(res, tag, `total ${totalMax} USD reached`);
        req.resume();

        return;
    }

    if ((spent.get(tag) ?? 0) >= runMax) {
        refuse(res, tag, `run ${runMax} USD reached`);
        req.resume();

        return;
    }

    const chunks = [];
    let size = 0;
    let tooBig = false;

    req.on("data", (chunk) => {
        size += chunk.length;

        if (size > MAX_BODY) {
            tooBig = true;
            chunks.length = 0;
        } else if (!tooBig) {
            chunks.push(chunk);
        }
    });
    req.on("end", () => {
        if (tooBig) {
            refuse(res, tag, `request body over ${MAX_BODY} bytes`, 413);

            return;
        }

        forward(req, res, tag, path, Buffer.concat(chunks));
    });
});

/** Forwards one checked request. A message call must name a model the table prices; anything else is refused before it leaves. */
const forward = (req, res, tag, path, body) => {
    let model = "";

    if (req.method === "POST") {
        try {
            model = String(JSON.parse(body.toString("utf8")).model);
        } catch {
            // no readable model: refused below
        }

        if (!Object.hasOwn(PRICES, model)) {
            refuse(res, tag, "the request names a model this proxy has no price for");

            return;
        }
    }

    const headers = {};

    for (const [name, value] of Object.entries(req.headers)) {
        // The agent's own credential is a placeholder and is dropped; the real key is set below. The length is the buffered body's.
        if (!["accept-encoding", "authorization", "connection", "content-length", "host", "transfer-encoding", "x-api-key"].includes(name)) {
            headers[name] = value;
        }
    }

    headers["x-api-key"] = key;
    headers["accept-encoding"] = "identity";
    headers["content-length"] = String(body.length);
    headers.host = upstream.host;

    const started = Date.now();
    let reading;
    let status;
    let streamed = false;
    let settled = false;
    let failure;

    // Counts the request once, whichever way it ends: the answer's end, the agent hanging up, or the upstream connection failing. A request that ended
    // early (`partial`) with no usage seen is counted at an estimate of its input tokens (a quarter of its body's bytes, a lower bound) and says
    // `estimated`; a complete refusal from the API (a 429, a 4xx) was not processed and counts nothing.
    const settle = (partial) => {
        if (settled) {
            return;
        }

        settled = true;

        const seen = reading === undefined ? { model: "", usage: { cr: 0, cw: 0, cw1h: 0, cw5: 0, in: 0, out: 0 } } : reading.done();
        const { usage } = seen;
        const unbilled = !partial && status >= 400;
        const estimated = model !== "" && !unbilled && usage.in + usage.cr + usage.cw + usage.out === 0;

        if (estimated) {
            usage.in = Math.ceil(body.length / 4);
        }

        const cost = unbilled || model === "" ? 0 : costOf(model, usage);
        const inputSide = usage.in + usage.cr + usage.cw;

        total += cost;
        requests += 1;
        spent.set(tag, (spent.get(tag) ?? 0) + cost);

        if (!unbilled && model !== "") {
            noteRun(tag, usage, inputSide);
        }

        log({
            ...usage,
            costUsd: cost,
            inputSide,
            ...(windowTokens > 0 && inputSide > windowTokens && { overWindow: true }),
            ...(estimated && { estimated: true }),
            model: seen.model || model,
            ...(seen.model !== "" && seen.model !== model && { modelMismatch: model }),
            ms: Date.now() - started,
            ...(partial && { partial: true }),
            ...(failure !== undefined && { error: failure }),
            priced: "list",
            status,
            stream: streamed,
            tag,
            t: new Date().toISOString(),
        });
    };

    const out = transport.request(
        { agent, headers, hostname: upstream.hostname, method: req.method, path, port: upstream.port || (transport === https ? 443 : 80) },
        (back) => {
            const type = String(back.headers["content-type"] ?? "");

            reading = reader();
            status = back.statusCode;
            streamed = type.includes("event-stream");
            res.writeHead(
                back.statusCode ?? 502,
                Object.fromEntries(Object.entries(back.headers).filter(([name]) => name !== "connection" && name !== "transfer-encoding")),
            );
            back.setEncoding("utf8");
            back.on("data", (text) => {
                reading.chunk(text, type);
                res.write(text);
            });
            back.on("end", () => {
                settle(false);
                // Last: the caps and the log are up to date before the agent can send its next request.
                res.end();
            });
            back.on("error", () => {
                settle(true);
                res.destroy();
            });
        },
    );

    out.on("error", (error) => {
        // The message of a network error holds no header or body; the code is enough.
        failure = error.code ?? "error";
        status ??= 502;
        settle(true);

        if (!res.headersSent) {
            res.writeHead(502, { "content-type": "application/json" });
        }

        res.end(JSON.stringify({ error: { message: "upstream unreachable", type: "api_error" }, type: "error" }));
    });
    // The client going away (the harness cancelled the run) ends the upstream request too, and what came through is counted.
    res.on("close", () => {
        settle(true);
        out.destroy();
    });
    out.end(body);
};

server.listen(port, "127.0.0.1", () => {
    console.error(`h2h proxy on 127.0.0.1:${port}, run stop ${runMax} USD, total stop ${totalMax} USD`);
});
