import { EventEmitter } from "node:events";
import type { Server, Socket } from "node:net";
import net from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PROBE_REFUSAL, PROBE_TIMEOUT_MS, probeHttp } from "./probe";

const servers: Server[] = [];

afterEach(() => {
    vi.useRealTimers();

    for (const server of servers) {
        server.close();
    }

    servers.length = 0;
});

/** A loopback server that runs `onRequest` for each connection once the client's request has arrived. */
const listen = async (onRequest: (socket: Socket, request: string) => void): Promise<number> => {
    const server = net.createServer((socket) => {
        socket.on("error", () => undefined);
        socket.once("data", (data) => onRequest(socket, data.toString("latin1")));
    });

    servers.push(server);
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });

    return (server.address() as net.AddressInfo).port;
};

const target = (port: number) => {
    return { address: "127.0.0.1", host: `127.0.0.1:${String(port)}`, port };
};

describe("the plain HTTP probe", () => {
    it("accepts an answer that begins with HTTP/1. and sends the literal address as the Host", async () => {
        let seen = "";
        const port = await listen((socket, request) => {
            seen = request;
            socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi");
        });

        expect(await probeHttp(target(port))).toEqual({ ok: true });
        expect(seen.startsWith("GET / HTTP/1.1\r\nHost: 127.0.0.1:")).toBe(true);
        expect(seen).toContain(`Host: 127.0.0.1:${String(port)}\r\n`);
    });

    it("does not follow a redirect: the answer is judged as it is", async () => {
        let followed = false;
        const elsewhere = await listen(() => {
            followed = true;
        });
        const port = await listen((socket) => {
            socket.end(`HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:${String(elsewhere)}/\r\nContent-Length: 0\r\n\r\n`);
        });

        expect(await probeHttp(target(port))).toEqual({ ok: true });
        expect(followed).toBe(false);
    });

    it("cuts a body that never ends instead of reading it", async () => {
        let closedByProbe: Promise<void> | undefined;
        const port = await listen((socket) => {
            closedByProbe = new Promise<void>((resolve) => {
                socket.once("close", () => {
                    resolve();
                });
            });
            socket.write(`HTTP/1.1 200 OK\r\n\r\n${"x".repeat(256 * 1024)}`);
        });

        expect(await probeHttp(target(port))).toEqual({ ok: true });
        await closedByProbe;
    });

    it("refuses an answer that is not HTTP", async () => {
        const port = await listen((socket) => socket.end("SSH-2.0-OpenSSH_9.6\r\n"));

        expect(await probeHttp(target(port))).toEqual({ ok: false, reason: PROBE_REFUSAL.notHttp });
    });

    it("refuses a server that closes without answering", async () => {
        const port = await listen((socket) => socket.end());

        expect(await probeHttp(target(port))).toEqual({ ok: false, reason: PROBE_REFUSAL.unreachable });
    });

    it("refuses a port nothing listens on", async () => {
        const server = net.createServer();

        await new Promise<void>((resolve) => {
            server.listen(0, "127.0.0.1", resolve);
        });

        const { port } = server.address() as net.AddressInfo;

        await new Promise<void>((resolve) => {
            server.close(() => {
                resolve();
            });
        });

        expect(await probeHttp(target(port))).toEqual({ ok: false, reason: PROBE_REFUSAL.unreachable });
    });
});

describe("the probe's own limits, on a fake socket", () => {
    // eslint-disable-next-line unicorn/prefer-event-target -- stands in for `net.Socket`, which is an EventEmitter
    class FakeSocket extends EventEmitter {
        public destroyed = false;

        public written = "";

        public write(text: string): boolean {
            this.written += text;

            return true;
        }

        public destroy(): void {
            this.destroyed = true;
        }
    }

    it("gives up on a socket that stays silent after the timeout, and closes it", async () => {
        vi.useFakeTimers();

        const socket = new FakeSocket();
        const result = probeHttp({ address: "::1", host: "[::1]:5173", port: 5173 }, () => socket as unknown as Socket);

        socket.emit("connect");
        expect(socket.written).toContain("Host: [::1]:5173\r\n");

        await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);

        expect(await result).toEqual({ ok: false, reason: PROBE_REFUSAL.timeout });
        expect(socket.destroyed).toBe(true);
    });

    it("reads the status line even when it arrives in pieces", async () => {
        const socket = new FakeSocket();
        const result = probeHttp(target(5173), () => socket as unknown as Socket);

        socket.emit("data", Buffer.from("HTT"));
        socket.emit("data", Buffer.from("P/1.0 200"));

        expect(await result).toEqual({ ok: true });
    });
});
