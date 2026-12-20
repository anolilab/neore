/**
 * The one plain HTTP read made before a preview opens: `GET /` to the literal loopback address, and the answer must
 * begin with `HTTP/1.`. A raw socket, so no redirect is followed and no name is resolved; the `Host` sent is the
 * literal address. Only those first bytes are read, whatever the server goes on to send. A port that answers anything
 * else (a database, a debugger, a silent socket) is never opened.
 */
import type { Socket } from "node:net";
import net from "node:net";

export const PROBE_TIMEOUT_MS = 2000;

export const PROBE_REFUSAL = {
    notHttp: "it did not answer as a web server",
    timeout: "it did not answer in time",
    unreachable: "it could not be reached",
} as const;

export type ProbeResult = { ok: true } | { ok: false; reason: string };

export interface ProbeTarget {
    address: string;
    host: string;
    port: number;
}

/** How the socket is made; a test replaces it. */
export type Connect = (options: { host: string; port: number }) => Socket;

const STATUS_PREFIX = Buffer.from("HTTP/1.");

export const probeHttp = async (target: ProbeTarget, connect: Connect = (options) => net.connect(options)): Promise<ProbeResult> =>
    await new Promise((resolve) => {
        const socket = connect({ host: target.address, port: target.port });
        let head = Buffer.alloc(0);
        let settled = false;

        const finish = (result: ProbeResult): void => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(result);
        };
        const timer = setTimeout(finish, PROBE_TIMEOUT_MS, { ok: false, reason: PROBE_REFUSAL.timeout });

        socket.on("connect", () => {
            socket.write(`GET / HTTP/1.1\r\nHost: ${target.host}\r\nAccept: text/html\r\nConnection: close\r\n\r\n`);
        });
        socket.on("data", (chunk: Buffer) => {
            head = Buffer.concat([head, chunk]).subarray(0, STATUS_PREFIX.length);

            // Judged on the first bytes: the rest of a page is never read, and a server that streams forever is cut here.
            if (head.length === STATUS_PREFIX.length) {
                finish(head.equals(STATUS_PREFIX) ? { ok: true } : { ok: false, reason: PROBE_REFUSAL.notHttp });
            }
        });
        socket.on("error", () => finish({ ok: false, reason: PROBE_REFUSAL.unreachable }));
        socket.on("close", () => finish({ ok: false, reason: head.length === 0 ? PROBE_REFUSAL.unreachable : PROBE_REFUSAL.notHttp }));
    });
