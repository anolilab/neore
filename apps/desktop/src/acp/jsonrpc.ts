/**
 * JSON-RPC 2.0 over newline-delimited JSON, the transport ACP uses on an agent's stdin and stdout.
 * Codex's own server speaks the same without the `jsonrpc` member in what it sends (`bare`).
 * Small on purpose: the host decides every outgoing frame, so nothing here adds one of its own.
 */
import type { Readable, Writable } from "node:stream";

import { INTERNAL_ERROR, RpcError } from "./rpc-error";

/** An incoming line longer than this ends the connection (the agent is not speaking the protocol). */
const MAX_LINE_BYTES = 32 * 1024 * 1024;

export interface RpcHandlers {
    /**
     * An answer to a request of the host's arrived. Told as it is read: whoever awaits the request hears of it only after what the agent wrote behind it in the
     * same piece was handled.
     */
    answered?: (method: string, params: unknown, result: unknown) => void;
    /** An agent → host notification. */
    notification: (method: string, params: unknown) => void;
    /** An agent → host request, with the id the agent gave it (a later `$/cancel_request` names it). Throw an `RpcError` to answer with an error. */
    request: (method: string, params: unknown, requestId: number | string) => Promise<unknown>;
}

interface Pending {
    method: string;
    params: unknown;
    reject: (error: Error) => void;
    resolve: (value: unknown) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A write to a dead child's stdin fails with EPIPE: the agent exited before it read its input. */
const exitedBeforeInput = (error: Error): Error =>
    (error as NodeJS.ErrnoException).code === "EPIPE" ? new Error("the agent exited before reading its input", { cause: error }) : error;

export class JsonRpcConnection {
    private readonly pending = new Map<number, Pending>();

    private nextId = 1;

    /** The pieces of the line that has no end yet, joined once when it ends: a line read in many chunks is never rescanned or copied per chunk. */
    private partial: string[] = [];

    private partialLength = 0;

    private closed: Error | undefined;

    private readonly stopReading: () => void;

    public constructor(
        input: Readable,
        private readonly output: Writable,
        private readonly handlers: RpcHandlers,
        private readonly options: { bare?: boolean } = {},
    ) {
        const onData = (chunk: string): void => this.onData(chunk);

        input.setEncoding("utf8");
        input.on("data", onData);
        this.stopReading = () => {
            input.off("data", onData);
        };
        input.on("end", () => this.close(new Error("the agent closed its output")));
        input.on("error", (error) => this.close(error));
        // A write to a dead child's stdin is an EPIPE: the exit is reported through `close`, not thrown here. The pipe error
        // says the agent exited before reading its input, rather than naming a raw system error.
        output.on("error", (error) => this.close(exitedBeforeInput(error)));
    }

    public request<Result = unknown>(method: string, params: unknown): Promise<Result> {
        if (this.closed !== undefined) {
            return Promise.reject(this.closed);
        }

        const id = this.nextId;

        this.nextId += 1;

        return new Promise<Result>((resolve, reject) => {
            this.pending.set(id, { method, params, reject, resolve: (value) => resolve(value as Result) });
            this.write({ id, jsonrpc: "2.0", method, params });
        });
    }

    public notify(method: string, params: unknown): void {
        if (this.closed === undefined) {
            this.write({ jsonrpc: "2.0", method, params });
        }
    }

    /** Rejects every request still waiting. Idempotent; the first reason wins. */
    public close(reason: Error): void {
        if (this.closed !== undefined) {
            return;
        }

        this.closed = reason;
        // Nothing the agent sends from now on is read, so a runaway line cannot keep growing in memory.
        this.partial = [];
        this.partialLength = 0;
        this.stopReading();

        for (const waiter of this.pending.values()) {
            waiter.reject(reason);
        }

        this.pending.clear();
    }

    private onData(chunk: string): void {
        if (this.closed !== undefined) {
            return;
        }

        let start = 0;
        let newline = chunk.indexOf("\n");

        // Only the new chunk is searched: what an unfinished line already holds was searched when it came.
        while (newline !== -1 && this.closed === undefined) {
            const piece = chunk.slice(start, newline);

            if (this.partialLength + piece.length > MAX_LINE_BYTES) {
                this.close(new Error("the agent sent a message that is too large"));

                return;
            }

            const line = (this.partial.length === 0 ? piece : [...this.partial, piece].join("")).trim();

            this.partial = [];
            this.partialLength = 0;
            start = newline + 1;

            if (line !== "") {
                this.onLine(line);
            }

            newline = chunk.indexOf("\n", start);
        }

        if (this.closed !== undefined) {
            return;
        }

        const tail = start === 0 ? chunk : chunk.slice(start);

        if (tail === "") {
            return;
        }

        this.partialLength += tail.length;

        if (this.partialLength > MAX_LINE_BYTES) {
            this.close(new Error("the agent sent a message that is too large"));

            return;
        }

        this.partial.push(tail);
    }

    private onLine(line: string): void {
        let message: unknown;

        try {
            message = JSON.parse(line);
        } catch {
            // Some agents print log lines on stdout. They are not frames, and their content is not ours to log.
            return;
        }

        if (!isRecord(message) || (message.jsonrpc !== "2.0" && !(this.options.bare === true && message.jsonrpc === undefined))) {
            return;
        }

        const { id, method } = message;

        if (typeof method !== "string") {
            this.onResponse(id, message);
        } else if (typeof id === "number" || typeof id === "string") {
            void this.answer(id, method, message.params);
        } else {
            this.handlers.notification(method, message.params);
        }
    }

    private onResponse(id: unknown, message: Record<string, unknown>): void {
        const waiter = typeof id === "number" ? this.pending.get(id) : undefined;

        if (waiter === undefined || typeof id !== "number") {
            return;
        }

        this.pending.delete(id);

        if (isRecord(message.error)) {
            const { code, data, message: text } = message.error;

            waiter.reject(new RpcError(typeof code === "number" ? code : INTERNAL_ERROR, typeof text === "string" ? text : "the agent reported an error", data));
        } else {
            this.handlers.answered?.(waiter.method, waiter.params, message.result);
            waiter.resolve(message.result);
        }
    }

    private async answer(id: number | string, method: string, params: unknown): Promise<void> {
        try {
            const result = await this.handlers.request(method, params, id);

            this.respond({ id, jsonrpc: "2.0", result: result ?? null });
        } catch (error) {
            const code = error instanceof RpcError ? error.code : INTERNAL_ERROR;
            const text = error instanceof RpcError ? error.message : "the host could not handle the request";

            this.respond({ error: { code, message: text }, id, jsonrpc: "2.0" });
        }
    }

    private respond(message: Record<string, unknown>): void {
        if (this.closed === undefined) {
            this.write(message);
        }
    }

    private write(message: Record<string, unknown>): void {
        this.output.write(`${JSON.stringify(message)}\n`);
    }
}
