/**
 * The client half of ACP version 1 over a line pipe: one JSON object per line, requests matched to answers by id.
 * It knows nothing about processes or terminals: text goes in through `receiveText`, lines come out through `send`.
 * Its sibling in the desktop is `apps/desktop/src/acp/jsonrpc.ts`; the close rules (nothing is read once the connection
 * is closed, a runaway line is dropped rather than buffered) are the same, so keep the two in step.
 */

/** A line longer than this is not a frame the agent would send: the connection closes. The desktop's limit is the same. */
const MAX_LINE_CHARS = 32 * 1024 * 1024;

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export class AcpError extends Error {
    public readonly code: number;

    public constructor(code: number, message: string) {
        super(message);
        this.name = "AcpError";
        this.code = code;
    }
}

export interface AcpHandlers {
    /** A notification from the agent. */
    onNotification: (method: string, params: unknown) => void;
    /** A request from the agent. Throw an `AcpError` to answer with an error. */
    onRequest: (method: string, params: unknown) => Promise<unknown>;
}

interface Pending {
    reject: (error: Error) => void;
    resolve: (value: unknown) => void;
}

const answerRequest = async (handlers: AcpHandlers, reply: (body: Record<string, unknown>) => void, method: string, params: unknown): Promise<void> => {
    try {
        reply({ result: (await handlers.onRequest(method, params)) ?? null });
    } catch (error) {
        reply({ error: error instanceof AcpError ? { code: error.code, message: error.message } : { code: -32_603, message: "The client could not answer." } });
    }
};

/** The JSON object a line holds, or nothing: a line that is not one is dropped, never printed. */
const frameOf = (line: string): Record<string, unknown> | undefined => {
    try {
        const frame: unknown = JSON.parse(line);

        return isRecord(frame) ? frame : undefined;
    } catch {
        return undefined;
    }
};

export class AcpConnection {
    private closedBy: Error | undefined;

    private nextId = 1;

    private readonly pending = new Map<number, Pending>();

    private partial = "";

    public constructor(
        private readonly send: (line: string) => void,
        private readonly handlers: AcpHandlers,
    ) {}

    public request(method: string, params: unknown): Promise<unknown> {
        if (this.closedBy) {
            return Promise.reject(this.closedBy);
        }

        const id = this.nextId;

        this.nextId += 1;

        return new Promise((resolve, reject) => {
            this.pending.set(id, { reject, resolve });
            this.send(`${JSON.stringify({ id, jsonrpc: "2.0", method, params })}\n`);
        });
    }

    public notify(method: string, params: unknown): void {
        if (!this.closedBy) {
            this.send(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
        }
    }

    /** Fails every request still waiting with `reason` and ignores whatever the agent sends from now on. The first reason wins. */
    public close(reason: Error): void {
        if (this.closedBy) {
            return;
        }

        this.closedBy = reason;
        this.partial = "";

        for (const [id, waiting] of this.pending) {
            this.pending.delete(id);
            waiting.reject(reason);
        }
    }

    /** A piece of the agent's standard output. */
    public receiveText(chunk: string): void {
        if (this.closedBy) {
            return;
        }

        this.partial += chunk;

        if (this.partial.length > MAX_LINE_CHARS) {
            this.close(new Error("The agent sent a message that is too large."));

            return;
        }

        const lines = this.partial.split("\n");

        this.partial = lines.pop() ?? "";

        for (const line of lines) {
            const frame = line.trim() === "" ? undefined : frameOf(line);

            if (frame) {
                this.dispatch(frame);
            }
        }
    }

    /** One decoded frame: an answer to a request, a request, or a notification. Called by `receiveText`. */
    public dispatch(frame: Record<string, unknown>): void {
        const { error, id, method } = frame;

        if (typeof method === "string") {
            if (id === undefined || id === null) {
                this.handlers.onNotification(method, frame["params"]);
            } else if (typeof id === "number" || typeof id === "string") {
                answerRequest(
                    this.handlers,
                    (body) => {
                        if (!this.closedBy) {
                            this.send(`${JSON.stringify({ id, jsonrpc: "2.0", ...body })}\n`);
                        }
                    },
                    method,
                    frame["params"],
                ).catch(() => {});
            }

            return;
        }

        const waiting = typeof id === "number" ? this.pending.get(id) : undefined;

        if (typeof id !== "number" || !waiting) {
            return;
        }

        this.pending.delete(id);

        if (isRecord(error)) {
            waiting.reject(
                new AcpError(
                    typeof error["code"] === "number" ? error["code"] : -32_603,
                    typeof error["message"] === "string" ? error["message"] : "The agent reported an error.",
                ),
            );
        } else {
            waiting.resolve(frame["result"]);
        }
    }
}
