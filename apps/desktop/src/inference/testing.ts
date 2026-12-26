/** A model server on loopback for tests: real HTTP, so connection errors, headers and streams are the ones the code meets. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { guarded } from "../guarded.js";

export interface TestServer {
    baseUrl: string;
    close: () => Promise<void>;
    port: number;
    requests: { body: string; headers: IncomingMessage["headers"]; method: string; url: string }[];
}

export type TestHandler = (request: { body: string; headers: IncomingMessage["headers"]; url: string }, response: ServerResponse) => Promise<void> | void;

export const startServer = async (handler: TestHandler, port = 0): Promise<TestServer> => {
    const requests: TestServer["requests"] = [];
    const server = createServer(guarded(async (request: IncomingMessage, response: ServerResponse) => {
        const chunks: Buffer[] = [];

        for await (const chunk of request) {
            chunks.push(chunk as Buffer);
        }

        const seen = { body: Buffer.concat(chunks).toString("utf8"), headers: request.headers, method: request.method ?? "", url: request.url ?? "" };

        requests.push(seen);
        await handler(seen, response);
    }));

    await new Promise<void>((resolve) => {
        server.listen(port, "127.0.0.1", resolve);
    });

    const { port: bound } = server.address() as AddressInfo;

    return {
        baseUrl: `http://127.0.0.1:${String(bound)}/v1`,
        close: async () => {
            server.closeAllConnections();
            await new Promise((resolve) => {
                server.close(resolve);
            });
        },
        port: bound,
        requests,
    };
};

/** Answers these paths with JSON (or text for a string) and every other one with 404. */
export const routes =
    (bodies: Readonly<Record<string, unknown>>): TestHandler =>
    ({ url }, response) => {
        const body = bodies[url];

        response.statusCode = body === undefined ? 404 : 200;
        response.end(typeof body === "string" ? body : JSON.stringify(body ?? { error: { message: "not found" } }));
    };
