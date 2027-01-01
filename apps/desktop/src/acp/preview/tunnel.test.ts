import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import type { AnswerHead, Frame, FrameType, OpenHead } from "@neore/preview-wire/frames";
import { creditPayload, decodeFrame, encodeFrame, headPayload, INITIAL_CREDIT, messagePieces, readAnswer, readNumber, RESET } from "@neore/preview-wire/frames";
import { MAX_REQUEST_BYTES } from "@neore/preview-wire/limits";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { ENDED, webSocketLink } from "./link";
import type { Tunnel } from "./tunnel";
import { localHeaders, localPath, openTunnel } from "./tunnel";

const ORIGIN = "https://abc.previews.example";
/** Patient, because the machines that run this are busy. */
const eventually = <Value>(read: () => Value) => expect.poll(read, { timeout: 10_000 });
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The relay's end, with everything the computer sent, stream by stream. */
class Relay {
    public readonly frames: Frame[] = [];

    private next = 1;

    public constructor(public readonly socket: WebSocket) {
        socket.on("message", (data) => {
            const frame = decodeFrame(data as Buffer);

            if (frame === undefined) {
                return;
            }

            this.frames.push({ ...frame, payload: Uint8Array.from(frame.payload) });

            if (frame.type === "data") {
                this.send("credit", frame.stream, creditPayload(frame.payload.length));
            }
        });
    }

    public send(type: FrameType, stream: number, payload?: Uint8Array): void {
        this.socket.send(encodeFrame(type, stream, payload));
    }

    public open(open: Partial<OpenHead>): number {
        const stream = this.next;

        this.next += 1;
        this.send("open", stream, headPayload({ body: false, headers: [], kind: "http", method: "GET", path: "/", ...open }));

        return stream;
    }

    public of(stream: number, type: FrameType): Frame[] {
        return this.frames.filter((frame) => frame.stream === stream && frame.type === type);
    }

    public async ended(stream: number): Promise<{ body: string; head: AnswerHead | undefined; reset: number | undefined }> {
        await eventually(() => this.of(stream, "end").length + this.of(stream, "reset").length).toBeGreaterThan(0);

        const [head] = this.of(stream, "head");
        const [reset] = this.of(stream, "reset");

        return {
            body: decoder.decode(Buffer.concat(this.of(stream, "data").map(({ payload }) => payload))),
            head: head === undefined ? undefined : readAnswer(head.payload),
            reset: reset === undefined ? undefined : readNumber(reset.payload),
        };
    }
}

interface Seen {
    body: string;
    headers: http.IncomingHttpHeaders;
    method: string | undefined;
    url: string | undefined;
}

let answer: (request: http.IncomingMessage, response: http.ServerResponse) => void;
let tunnel: Tunnel;
let relay: Relay;
let port = 0;
/** The server's end of a WebSocket it floods. */
let flooding: WebSocket | undefined;
/** What the flooding server has handed to its socket. */
let flooded = 0;
/** More than any system keeps between two sockets of one computer: a flood that gets this far was read without a limit. */
const FLOOD_LIMIT = 64_000_000;
const seen: Seen[] = [];
const servers: { close: () => void }[] = [];
const stillServes = vi.fn(async () => true);
const onOver = vi.fn();
const socketsSeen: { headers: http.IncomingHttpHeaders; url: string | undefined }[] = [];

beforeEach(async () => {
    seen.length = 0;
    socketsSeen.length = 0;
    stillServes.mockReset().mockResolvedValue(true);
    onOver.mockReset();
    answer = (_request, response) => response.end("ok");

    const server = http.createServer(async (request, response) => {
        const parts: Buffer[] = [];

        try {
            for await (const part of request) {
                parts.push(part as Buffer);
            }
        } catch {
            // The request was given up.
            return;
        }

        seen.push({ body: Buffer.concat(parts).toString(), headers: request.headers, method: request.method, url: request.url });
        answer(request, response);
    });
    const sockets = new WebSocketServer({
        handleProtocols: (protocols) => (protocols.has("vite-hmr") ? "vite-hmr" : false),
        server,
        verifyClient: ({ req }: { req: http.IncomingMessage }) => req.url !== "/refused",
    });

    sockets.on("connection", (socket, request) => {
        socketsSeen.push({ headers: request.headers, url: request.url });

        if (request.url === "/flood") {
            const message = "x".repeat(100);
            /** A megabyte, and the next one once the system took it: how much the system keeps differs from machine to machine. */
            const flood = (): void => {
                for (let sent = 0; sent < 1_000_000; sent += message.length) {
                    socket.send(message);
                }

                flooded += 1_000_000;

                if (flooded < FLOOD_LIMIT) {
                    socket.send(message, (error) => {
                        if (!(error instanceof Error)) {
                            flood();
                        }
                    });
                }
            };

            flooding = socket;
            flooded = 0;
            flood();
        }

        socket.on("message", (data, isBinary) => {
            socket.send(isBinary ? data : `echo ${(data as Buffer).toString()}`, { binary: isBinary });
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    ({ port } = server.address() as AddressInfo);

    const relayServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });

    await once(relayServer, "listening");

    const connected = once(relayServer, "connection");

    const { port: relayPort } = relayServer.address() as AddressInfo;

    const link = webSocketLink(new WebSocket(`ws://127.0.0.1:${String(relayPort)}/`));

    tunnel = openTunnel(link, {
        log: () => {},
        onOver,
        origin: ORIGIN,
        stillServes,
        target: { address: "127.0.0.1", port },
    });

    const [socket] = (await connected) as [WebSocket];

    relay = new Relay(socket);
    servers.push(server, relayServer);
});

afterEach(() => {
    tunnel.close();

    for (const server of servers) {
        server.close();
    }

    servers.length = 0;
});

describe("what floods the tunnel", () => {
    it("leaves what a server sends with the server until the relay has room, however many messages come at once", async () => {
        const stream = relay.open({ kind: "ws", path: "/flood" });

        await eventually(() => relay.of(stream, "text").length).toBeGreaterThan(1000);

        const sent = (): number => relay.of(stream, "text").reduce((sum, { payload }) => sum + payload.length, 0);
        let before = "";

        // Until nothing more comes and the server can hand over nothing more: no credit was given back.
        await expect
            .poll(
                () => {
                    const now = `${String(sent())} ${String(flooded)}`;
                    const isStill = before === now;

                    before = now;

                    return isStill;
                },
                { interval: 200, timeout: 10_000 },
            )
            .toBe(true);
        expect(sent()).toBeLessThanOrEqual(INITIAL_CREDIT);
        // The rest is still the server's: it was never read into this process a second time.
        expect(flooding?.bufferedAmount).toBeGreaterThan(0);
        expect(flooded).toBeLessThan(FLOOD_LIMIT);
    });

    it("ends the connection when what arrives before a request has begun is more than may be sent unasked", async () => {
        stillServes.mockReturnValue(new Promise(() => {}));

        const stream = relay.open({ body: true, method: "POST" });

        for (let sent = 0; sent <= 4; sent += 1) {
            relay.send("data", stream, new Uint8Array(64 * 1024));
        }

        await eventually(() => onOver.mock.calls.length).toBe(1);
        expect(seen).toEqual([]);
    });
});

describe("a request through the tunnel", () => {
    it("turns a status the relay cannot pass on into the server's own mistake", async () => {
        answer = (_request, response) => {
            response.writeHead(999);
            response.end("odd");
        };

        const { body, head } = await relay.ended(relay.open({}));

        expect(head?.status).toBe(502);
        expect(body).toBe("odd");
        expect(onOver).not.toHaveBeenCalled();
    });

    it("asks nothing of the server for a page of another site", async () => {
        const { reset } = await relay.ended(relay.open({ headers: [["origin", "https://evil.example"]] }));

        expect(reset).toBe(RESET.failed);
        expect(seen).toEqual([]);
    });

    it("reaches the one server as if it came from this computer, and brings its answer back", async () => {
        answer = (_request, response) => {
            response.writeHead(302, { Location: `http://localhost:${String(port)}/next?a=1#b`, "Set-Cookie": ["a=1", "b=2"], "X-App": "yes" });
            response.end("moved");
        };

        const stream = relay.open({
            body: true,
            headers: [
                ["origin", ORIGIN],
                ["referer", `${ORIGIN}/from?x=1`],
                ["cookie", "sid=1"],
                ["host", "evil.example"],
                ["transfer-encoding", "chunked"],
            ],
            method: "POST",
            path: "/form?q=%20x",
        });

        relay.send("data", stream, encoder.encode("a=1&"));
        relay.send("data", stream, encoder.encode("b=2"));
        relay.send("end", stream);

        const { body, head } = await relay.ended(stream);

        expect(seen).toMatchObject([
            {
                body: "a=1&b=2",
                headers: { cookie: "sid=1", host: `127.0.0.1:${String(port)}`, origin: `http://127.0.0.1:${String(port)}`, referer: `http://127.0.0.1:${String(port)}/from?x=1` },
                method: "POST",
                url: "/form?q=%20x",
            },
        ]);
        expect(body).toBe("moved");
        expect(head?.status).toBe(302);
        expect(head?.headers).toContainEqual(["Location", "/next?a=1#b"]);
        expect(head?.headers.filter(([name]) => name.toLowerCase() === "set-cookie")).toEqual([
            ["Set-Cookie", "a=1"],
            ["Set-Cookie", "b=2"],
        ]);
    });

    it("cannot name another server, whatever the frame says", async () => {
        // Not an opening at all (`readOpen` takes a path of one server): the peer is broken, and the connection ends.
        relay.send("open", 1, encoder.encode('{"body":false,"headers":[],"kind":"http","method":"GET","path":"https://evil.example/"}'));
        await eventually(() => onOver.mock.calls.length).toBe(1);

        expect(seen).toEqual([]);
    });

    it("is not sent once the server is another one", async () => {
        stillServes.mockResolvedValue(false);

        const { reset } = await relay.ended(relay.open({}));

        expect(reset).toBe(RESET.gone);
        expect(seen).toEqual([]);
    });

    it("waits for credit with a long answer, and stops at once when nobody wants the rest", async () => {
        const bytes = 2 * 1024 * 1024;

        answer = (_request, response) => response.end(Buffer.alloc(bytes, 7));

        const whole = relay.open({});

        await relay.ended(whole);
        expect(relay.of(whole, "data").reduce((sum, { payload }) => sum + payload.length, 0)).toBe(bytes);

        let isClosed = false;

        answer = (_request, response) => {
            response.write("first");
            response.on("close", () => {
                isClosed = true;
            });
        };

        const cut = relay.open({});

        await eventually(() => relay.of(cut, "data").length).toBe(1);
        relay.send("reset", cut, creditPayload(RESET.gone));
        await eventually(() => isClosed).toBe(true);
    });

    it("refuses a body that is too large, and says so when the server hangs up", async () => {
        const large = relay.open({ body: true, method: "POST" });
        const part = new Uint8Array(64 * 1024);
        let sent = 0;
        const pump = setInterval(() => {
            // As much as there is credit for.
            const credit = 256 * 1024 + relay.of(large, "credit").reduce((sum, { payload }) => sum + (readNumber(payload) ?? 0), 0);

            while (sent + part.length <= credit && sent <= MAX_REQUEST_BYTES) {
                relay.send("data", large, part);
                sent += part.length;
            }
        }, 0);

        await expect(relay.ended(large)).resolves.toMatchObject({ reset: RESET.tooLarge });
        clearInterval(pump);

        answer = (request) => request.socket.destroy();
        await expect(relay.ended(relay.open({}))).resolves.toMatchObject({ reset: RESET.failed });
    });
});

describe("a WebSocket through the tunnel", () => {
    it("carries messages both ways, with the server's own idea of where it comes from", async () => {
        const stream = relay.open({
            headers: [
                ["origin", ORIGIN],
                ["sec-websocket-protocol", "vite-hmr"],
            ],
            kind: "ws",
            path: "/hmr?token=1",
        });

        await eventually(() => relay.of(stream, "head").length).toBe(1);

        const [head] = relay.of(stream, "head");

        expect(readAnswer(head?.payload ?? new Uint8Array())).toEqual({ headers: [["sec-websocket-protocol", "vite-hmr"]], status: 101 });
        expect(socketsSeen).toMatchObject([{ headers: { host: `127.0.0.1:${String(port)}`, origin: `http://127.0.0.1:${String(port)}` }, url: "/hmr?token=1" }]);

        const long = "x".repeat(150_000);

        const pieces = messagePieces(encoder.encode(long));

        for (const piece of pieces) {
            relay.send("text", stream, piece);
        }

        await eventually(() => relay.of(stream, "text").at(-1)?.payload[0]).toBe(1);
        const answered = Buffer.concat(relay.of(stream, "text").map(({ payload }) => payload.subarray(1)));

        expect(decoder.decode(answered)).toBe(`echo ${long}`);
    });

    it("tells the relay when the server refuses it", async () => {
        const stream = relay.open({ kind: "ws", path: "/refused" });

        await eventually(() => relay.of(stream, "head").length).toBe(1);

        const [head] = relay.of(stream, "head");

        expect(readAnswer(head?.payload ?? new Uint8Array())?.status).toBe(401);
    });
});

describe("the end of the connection", () => {
    it("is told once, with the relay's code, and ends what was under way", async () => {
        let isClosed = false;

        answer = (_request, response) => {
            response.write("on and on");
            response.on("close", () => {
                isClosed = true;
            });
        };
        relay.open({});
        await eventually(() => seen.length).toBe(1);
        relay.socket.close(ENDED, "ended");
        await eventually(() => onOver.mock.calls).toEqual([[ENDED]]);
        await eventually(() => isClosed).toBe(true);
        expect(onOver).toHaveBeenCalledTimes(1);
    });

    it("comes for a relay that sends what is no frame", async () => {
        relay.socket.send(new Uint8Array([99, 1, 2]));
        await eventually(() => onOver.mock.calls.length).toBe(1);
        expect(seen).toEqual([]);
    });
});

describe("what the server is told, and what it says of itself", () => {
    const target = { address: "::1", port: 5173 };

    it("turns only the share's own origin into the server's", () => {
        const headers = localHeaders(
            [
                ["Origin", "https://evil.example"],
                ["Referer", "https://abc.previews.example.evil/x"],
                ["Accept", "a"],
                ["Accept", "b"],
                ["Sec-WebSocket-Key", "x"],
            ],
            target,
            ORIGIN,
        );

        expect(headers).toEqual({ accept: ["a", "b"], host: "[::1]:5173" });
    });

    it.each([
        ["http://[::1]:5173/a", "/a"],
        ["http://localhost:5173/a?b", "/a?b"],
        ["/a", "/a"],
        ["http://localhost:3000/a", "http://localhost:3000/a"],
        ["https://example.com/a", "https://example.com/a"],
        ["//example.com/a", "//example.com/a"],
    ])("sends a viewer from %s to %s", (location, expected) => {
        expect(localPath(location, target)).toBe(expected);
    });

    it("reaches nothing of the app: the wire, the link, Node's client and the WebSocket are all it imports", () => {
        const source = readFileSync(fileURLToPath(new URL("tunnel.ts", import.meta.url)), "utf8");
        const imported = Array.from(source.matchAll(/from "([^"]+)"/gu), ([, name]) => name);

        expect(new Set(imported)).toEqual(new Set(["./link", "@neore/preview-wire/frames", "@neore/preview-wire/limits", "node:http", "ws"]));
    });
});
