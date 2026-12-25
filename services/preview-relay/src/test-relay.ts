/** The relay as built, running in workerd, with a stand-in for the computer that speaks the frames of `@neore/preview-wire`. Tests only. */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

import type { AnswerHead, Frame, FrameType, OpenHead } from "@neore/preview-wire/frames";
import { creditPayload, decodeFrame, encodeFrame, headPayload, readOpen } from "@neore/preview-wire/frames";
import { createShareId, mintTicket } from "@neore/preview-wire/tickets";
import { build } from "esbuild";
import type { Response as RelayResponse, WebSocket as RelaySocket } from "miniflare";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

export const KEY = "k".repeat(40);
export const DOMAIN = "preview.test";
export const SITE = "https://app.example";
export const OWNER = "ownerhash";
export const DEVICE = "dev1";

const SET_UP = { PREVIEW_DOMAIN: DOMAIN, PREVIEW_TICKET_KEY: KEY, SITE_URL: `${SITE}/` };

/** The relay with two doors more: what a share has stored, and its clock set to where nobody has looked at it for long. */
const WITH_SPY = `
export { default, RelayControl } from "./index";
import { PreviewShare as Share } from "./index";
export class PreviewShare extends Share {
    async lastLook() { return this.lastSeen; }
    async sleepUntilIdle() { this.lastSeen = 0; await this.alarm(); }
    async storedKeys() { return [...(await this.ctx.storage.list()).keys()]; }
}`;

export interface Seen {
    open: OpenHead;
    stream: number;
}

/** The computer's end of the tunnel. */
export class Computer {
    public readonly closed: Promise<number>;

    /** Every frame that came in, but for credit. */
    public readonly frames: Frame[] = [];

    public readonly opened: Seen[] = [];

    public onFrame: ((frame: Frame) => void) | undefined;

    /** Answers a request; without one it says 200 with the path. */
    public onOpen: ((seen: Seen) => void) | undefined;

    public constructor(private readonly socket: RelaySocket) {
        this.closed = new Promise((resolve) => {
            socket.addEventListener("close", ({ code }) => resolve(code));
        });
        socket.addEventListener("message", ({ data }) => {
            const frame = decodeFrame(data);

            if (frame === undefined) {
                return;
            }

            if (frame.type === "data") {
                this.send("credit", frame.stream, creditPayload(frame.payload.length));
            }

            if (frame.type === "open") {
                const seen = { open: readOpen(frame.payload) as OpenHead, stream: frame.stream };

                this.opened.push(seen);

                if (this.onOpen === undefined) {
                    this.answer(seen.stream, { headers: [["content-type", "text/plain"]], status: 200 }, seen.open.path);
                } else {
                    this.onOpen(seen);
                }
            } else if (frame.type !== "credit") {
                this.frames.push(frame);
            }

            this.onFrame?.(frame);
        });
        socket.accept();
    }

    public send(type: FrameType, stream: number, payload?: Uint8Array): void {
        this.socket.send(encodeFrame(type, stream, payload));
    }

    public raw(bytes: Uint8Array): void {
        this.socket.send(bytes);
    }

    public answer(stream: number, head: AnswerHead, body = ""): void {
        this.send("head", stream, headPayload(head));

        if (body !== "") {
            this.send("data", stream, new TextEncoder().encode(body));
        }

        this.send("end", stream);
    }
}

interface Control {
    fetch: (url: string, init: { body: string; method: string }) => Promise<Response>;
}

export class TestRelay {
    public static async start(variables: Record<string, string> = SET_UP): Promise<TestRelay> {
        const { outputFiles } = await build({
            bundle: true,
            external: ["cloudflare:workers"],
            format: "esm",
            stdin: { contents: WITH_SPY, loader: "ts", resolveDir: fileURLToPath(new URL(".", import.meta.url)) },
            target: "esnext",
            write: false,
        });
        const compatibility = { compatibilityDate: "2026-09-01", compatibilityFlags: ["enable_request_signal"] };

        return new TestRelay(
            new Miniflare(
                convertV4MiniflareOptions({
                    workers: [
                        {
                            ...compatibility,
                            bindings: variables,
                            durableObjects: { PREVIEW_SHARE: { className: "PreviewShare", useSQLite: true } },
                            modules: [{ contents: outputFiles[0]?.text ?? "", path: "index.js", type: "ESModule" }],
                            name: "relay",
                        },
                        {
                            ...compatibility,
                            modules: [{ contents: "export default { fetch: () => new Response() }", path: "backend.js", type: "ESModule" }],
                            name: "backend",
                            serviceBindings: { RELAY: { entrypoint: "RelayControl", name: "relay" } },
                        },
                    ],
                }),
            ),
        );
    }

    private constructor(private readonly runtime: Miniflare) {}

    public async stop(): Promise<void> {
        await this.runtime.dispose();
    }

    public async control(path: string, body: unknown): Promise<number> {
        const { RELAY } = await this.runtime.getBindings<{ RELAY: Control }>("backend");
        const { status } = await RELAY.fetch(`https://relay.internal${path}`, { body: JSON.stringify(body), method: "POST" });

        return status;
    }

    /** A viewer's WebSocket that takes nothing in: a plain connection that is never read after the handshake. What it returns ends it. */
    public async deafSocket(host: string, cookie: string): Promise<() => void> {
        const { hostname, port } = await this.runtime.ready;
        const socket = connect({ host: hostname, port: Number(port) });
        const head = [
            "GET /hmr HTTP/1.1",
            `Host: ${new URL(host).host}`,
            `MF-Original-URL: ${host}/hmr`,
            "Connection: Upgrade",
            "Upgrade: websocket",
            "Sec-WebSocket-Version: 13",
            `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
            `Origin: ${host}`,
            `Cookie: ${cookie}`,
        ];

        socket.write(`${head.join("\r\n")}\r\n\r\n`);

        const [answer] = (await once(socket, "data")) as [Buffer];

        socket.pause();

        if (!answer.toString().startsWith("HTTP/1.1 101")) {
            throw new Error(`no socket: ${answer.toString().slice(0, 200)}`);
        }

        return () => socket.destroy();
    }

    /** The share's object, by the doors of `WITH_SPY`. */
    public async object(share: string): Promise<{ lastLook: () => Promise<number>; sleepUntilIdle: () => Promise<void>; storedKeys: () => Promise<string[]> }> {
        const shares = await this.runtime.getDurableObjectNamespace("PREVIEW_SHARE", "relay");

        return shares.get(shares.idFromName(share)) as unknown as Awaited<ReturnType<TestRelay["object"]>>;
    }

    public async fetch(url: string, init: Parameters<Miniflare["dispatchFetch"]>[1] = {}): Promise<RelayResponse> {
        return await this.runtime.dispatchFetch(url, { redirect: "manual", ...init });
    }

    /** A share that is open, with the computer connected. */
    public async share(until = Date.now() + 3_600_000): Promise<{ computer: Computer; host: string; id: string }> {
        const id = createShareId();

        await this.control("/open", { device: DEVICE, owner: OWNER, share: id, until });

        return { computer: await this.connect(id), host: `https://${id}.${DOMAIN}`, id };
    }

    public async connect(share: string): Promise<Computer> {
        const ticket = await mintTicket(KEY, { kind: "tunnel", share, subject: DEVICE }, Date.now());
        const { status, webSocket } = await this.fetch(`https://tunnel.${DOMAIN}/t/${share}`, {
            headers: { Authorization: `Bearer ${ticket}`, Upgrade: "websocket" },
        });

        if (webSocket === null) {
            throw new Error(`the tunnel was refused: ${String(status)}`);
        }

        return new Computer(webSocket);
    }

    /** The form the app posts. */
    public async post(share: string, ticket: string, headers: Record<string, string> = {}): Promise<RelayResponse> {
        return await this.fetch(`https://${share}.${DOMAIN}/__neore/enter`, {
            body: new URLSearchParams({ ticket }).toString(),
            headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: SITE, "Sec-Fetch-Site": "cross-site", ...headers },
            method: "POST",
        });
    }

    /** The owner's browser enters; what it returns is its cookie. */
    public async enter(share: string): Promise<string> {
        const { headers } = await this.post(share, await mintTicket(KEY, { kind: "viewer", share, subject: OWNER }, Date.now()));

        return (headers.get("set-cookie") ?? "").split(";", 1)[0] ?? "";
    }
}
