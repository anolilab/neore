#!/usr/bin/env node
/**
 * A shape observer for the head-to-head eval: it sits between an agent and the metering proxy (`proxy.mjs`) and forwards every request unchanged, to the
 * proxy, which holds the key and counts the money. It never sees or forwards a key of its own, binds 127.0.0.1 only, and writes ONE line per message request
 * to a JSONL file with the SHAPE of the exchange and no text: the request's field names and the values of its `thinking`, `output_config` and `max_tokens`
 * fields, the number of blocks of each type the response returned (a block that carries thinking is `thinking`), the number of characters in those blocks
 * (thinking text is only returned when the request asks for a summary) and the output tokens the response reports.
 *
 * It also counts the fold notes ("Call recall with T<n>") in the history of each request, lists the names of the tools offered, and logs a marker for each
 * model-list request (how a first-party run begins), so that a log can be cut into runs.
 *
 * Environment: H2H_OBSERVE_LOG (the JSONL file, required), H2H_OBSERVE_PORT (default 8800), H2H_PORT (the proxy's port, default 8799).
 */
import { appendFileSync } from "node:fs";
import http from "node:http";

const logFile = process.env.H2H_OBSERVE_LOG ?? "";
const port = Number(process.env.H2H_OBSERVE_PORT ?? 8800);
const proxyPort = Number(process.env.H2H_PORT ?? 8799);

if (logFile === "") {
    console.error("H2H_OBSERVE_LOG is required");
    process.exit(2);
}

const requestShape = (text) => {
    try {
        const json = JSON.parse(text);

        return {
            // How many fold notes the history sent carries (each says "Call recall with T<n> ...") and the names of the tools offered: counts and names, no text.
            fold_notes: (text.match(/Call recall with T\d+/gu) ?? []).length,
            fields: Object.keys(json).sort(),
            max_tokens: json.max_tokens,
            model: json.model,
            output_config: json.output_config,
            thinking: json.thinking,
            tool_names: Array.isArray(json.tools) ? json.tools.map((tool) => tool.name).sort() : [],
        };
    } catch {
        return { fields: [] };
    }
};

/** Counts the blocks of a streamed answer by type, and the characters they carry, from its SSE events; it keeps no text. */
const responseReader = () => {
    const blocks = {};
    const chars = {};
    const types = new Map();
    let output = 0;
    let buffer = "";

    return {
        chunk: (text) => {
            buffer += text;
            let at = buffer.indexOf("\n");

            while (at !== -1) {
                const line = buffer.slice(0, at).trim();

                buffer = buffer.slice(at + 1);
                at = buffer.indexOf("\n");

                if (!line.startsWith("data:")) {
                    continue;
                }

                try {
                    const event = JSON.parse(line.slice(5));

                    if (event.type === "content_block_start" && event.content_block !== undefined) {
                        types.set(event.index, event.content_block.type);
                        blocks[event.content_block.type] = (blocks[event.content_block.type] ?? 0) + 1;
                    } else if (event.type === "content_block_delta" && event.delta !== undefined) {
                        const kind = types.get(event.index) ?? "unknown";
                        const piece = event.delta.thinking ?? event.delta.text ?? event.delta.partial_json ?? "";

                        chars[kind] = (chars[kind] ?? 0) + String(piece).length;
                    } else if (event.type === "message_delta" && event.usage !== undefined) {
                        output = event.usage.output_tokens ?? output;
                    }
                } catch {
                    // not JSON
                }
            }
        },
        done: () => ({ blocks, chars, output_tokens: output }),
    };
};

http.createServer((req, res) => {
    const parts = [];

    req.on("data", (chunk) => parts.push(chunk));
    req.on("end", () => {
        const body = Buffer.concat(parts);
        const shape = req.method === "POST" ? requestShape(body.toString("utf8")) : undefined;
        const out = http.request(
            { headers: { ...req.headers, host: `127.0.0.1:${proxyPort}` }, hostname: "127.0.0.1", method: req.method, path: req.url, port: proxyPort },
            (back) => {
                const reading = responseReader();

                res.writeHead(back.statusCode ?? 502, back.headers);
                back.setEncoding("utf8");
                back.on("data", (text) => {
                    reading.chunk(text);
                    res.write(text);
                });
                back.on("end", () => {
                    // A model-list request is how a first-party run begins: it is logged as a marker that cuts the log into runs.
                    if (req.method === "GET" && req.url.includes("/v1/models")) {
                        appendFileSync(logFile, `${JSON.stringify({ marker: "models", tag: req.url.split("/")[2], t: new Date().toISOString() })}\n`);
                    }

                    if (shape !== undefined) {
                        appendFileSync(
                            logFile,
                            `${JSON.stringify({ tag: req.url.split("/")[2], status: back.statusCode, ...shape, ...reading.done(), t: new Date().toISOString() })}\n`,
                        );
                    }

                    res.end();
                });
            },
        );

        out.on("error", () => {
            res.writeHead(502);
            res.end();
        });
        out.end(body);
    });
}).listen(port, "127.0.0.1", () => {
    console.error(`h2h observer on 127.0.0.1:${port}, forwarding to the proxy on ${proxyPort}`);
});
