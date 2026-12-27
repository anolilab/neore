/* eslint-disable sonarjs/no-hardcoded-ip -- addresses on private networks are what is under test */
/** Two computers of one person, for real but for the network between them: a dev server, the sharing side with its listener and tunnel, and a window's door. */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import type { Link } from "../link";
import type { Tunnel } from "../tunnel";
import { openTunnel } from "../tunnel";
import type { DirectListener } from "./listener";
import { listenDirect, placesToListen } from "./listener";
import { initiate } from "./noise";
import { connectDirect, prologueOf } from "./secure-link";
import type { ViewerDependencies } from "./viewer";
import { CONNECT_MS, openViewer } from "./viewer";

const REFUSED = /^HTTP\/1\.1 400 /u;
const KEY = randomBytes(32);
const SHARE = "abc";
const HOST = "abc.previews.example";
const THERE = `https://${HOST}`;
const closing: (() => void)[] = [];
const seen: { body: string; headers: http.IncomingHttpHeaders; method: string | undefined; url: string | undefined }[] = [];
let answer: (request: http.IncomingMessage, response: http.ServerResponse) => void;
let port = 0;
let listener: DirectListener;
const tunnels: Tunnel[] = [];

const listening = async (server: http.Server | net.Server): Promise<number> => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    closing.push(() => {
        server.close();
        (server as http.Server).closeAllConnections?.();
    });

    return (server.address() as AddressInfo).port;
};

beforeEach(async () => {
    seen.length = 0;
    answer = (_request, response) => response.end("ok");

    const server = http.createServer(async (request, response) => {
        const parts: Buffer[] = [];

        try {
            for await (const part of request) {
                parts.push(part as Buffer);
            }
        } catch {
            return;
        }

        seen.push({ body: Buffer.concat(parts).toString("latin1"), headers: request.headers, method: request.method, url: request.url });
        answer(request, response);
    });
    const sockets = new WebSocketServer({ handleProtocols: (protocols) => (protocols.has("vite-hmr") ? "vite-hmr" : false), server, verifyClient: ({ req }: { req: http.IncomingMessage }) => req.url !== "/refused" });

    sockets.on("connection", (socket) => {
        socket.on("message", (data, isBinary) => socket.send(isBinary ? data : `echo ${(data as Buffer).toString()}`, { binary: isBinary }));
    });
    port = await listening(server);
    listener = listenDirect({
        addresses: () => ["127.0.0.1"],
        key: KEY,
        log: () => {},
        onLink: (link) => {
            tunnels.push(openTunnel(link, { log: () => {}, onOver: () => {}, origin: THERE, stillServes: async () => true, target: { address: "127.0.0.1", port } }));
        },
        share: SHARE,
    });
    await listener.refresh();
});

afterEach(() => {
    listener.close();

    for (const close of closing) {
        close();
    }

    for (const tunnel of tunnels) {
        tunnel.close();
    }

    closing.length = 0;
    tunnels.length = 0;
});

const routes: (string | undefined)[] = [];
const onEnded = vi.fn();
const stay = vi.fn(async () => true);

/** The relay let the window in, and is not there afterwards. */
const NO_RELAY = { cookie: "a=b", host: "127.0.0.1:9", isPlain: true };
const direct = { isOn: true };
const onRoute = (name: string | undefined): void => {
    routes.push(name);
};

const view = async (over: Partial<ViewerDependencies> = {}, places = listener.places(), key: Uint8Array = KEY) => {
    routes.length = 0;

    const viewer = await openViewer(
        { direct: { key, places }, host: HOST, share: SHARE },
        { connect: connectDirect, enter: async () => await NO_RELAY, isDirectOn: () => direct.isOn, log: () => {}, onEnded, onRoute, stay, ...over },
    );

    if (viewer !== undefined) {
        closing.push(viewer.close);
    }

    return viewer;
};

/** A request as the window's session sends it. */
const ask = async (door: { header: string; origin: string }, path: string, init: RequestInit & { word?: string } = {}): Promise<Response> =>
    await fetch(`${door.origin}${path}`, { redirect: "manual", ...init, headers: { ...(init.headers as Record<string, string>), "x-neore-door": init.word ?? door.header } });

const textOf = async (door: { header: string; origin: string }): Promise<string> => {
    const response = await ask(door, "/");

    return await response.text();
};

describe("a shared page straight from the other computer", () => {
    it("is asked for as if on that computer, and answered to the window here", async () => {
        answer = (_request, response) => {
            response.writeHead(302, {
                Location: `http://127.0.0.1:${String(port)}/next`,
                "Set-Cookie": ["a=1; Domain=localhost; Path=/; Secure; SameSite=None", "b=2; HttpOnly"],
                "Strict-Transport-Security": "max-age=1",
                "X-App": "yes",
            });
            response.end("moved");
        };

        const viewer = await view();
        const door = viewer?.door as NonNullable<typeof viewer>["door"];
        const response = await ask(door, "/form?a=1", { body: "x=1", headers: { cookie: "sid=1", origin: door.origin, referer: `${door.origin}/from` }, method: "POST" });

        expect(routes.at(-1)).toBe("direct");
        expect(response.status).toBe(302);
        await expect(response.text()).resolves.toBe("moved");
        expect(Object.fromEntries(response.headers)).toMatchObject({ location: "/next", "x-app": "yes" });
        expect(response.headers.has("strict-transport-security")).toBe(false);
        expect(response.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; HttpOnly"]);

        const local = `http://127.0.0.1:${String(port)}`;

        expect(seen).toMatchObject([{ body: "x=1", headers: { cookie: "sid=1", host: `127.0.0.1:${String(port)}`, origin: local, referer: `${local}/from` }, method: "POST", url: "/form?a=1" }]);
        expect(JSON.stringify(seen)).not.toContain(door.header);
    });

    it("carries large bodies both ways", async () => {
        const large = Buffer.alloc(3_000_000, "a");

        answer = (_request, response) => response.end(large);

        const viewer = await view();
        const response = await ask(viewer?.door as never, "/", { body: large, method: "PUT" });

        await expect(response.arrayBuffer()).resolves.toHaveProperty("byteLength", large.length);
        expect(seen[0]?.body.length).toBe(large.length);
    });

    it("gets the answer to an upload the server did not want to the end", async () => {
        const server = http.createServer((_request, response) => {
            response.writeHead(413);
            response.end("too large");
        });

        port = await listening(server);

        const viewer = await view();
        const answers = [];

        for (let count = 0; count < 20; count += 1) {
            // eslint-disable-next-line no-await-in-loop -- one after the other, or the server is only busy
            const response = await ask(viewer?.door as never, "/", { body: "x".repeat(3_000_000), method: "POST" });

            // eslint-disable-next-line no-await-in-loop -- as above
            answers.push(`${String(response.status)} ${await response.text()}`);
        }

        expect(new Set(answers)).toEqual(new Set(["413 too large"]));
    });

    it.each([
        ["an address with two slashes at its start", "GET //double/slash HTTP/1.1"],
        ["a whole address", "GET http://127.0.0.1:1/ HTTP/1.1"],
        ["a very long address", `GET /${"a".repeat(9000)} HTTP/1.1`],
        ["a method that is not one of a page", "M-SEARCH / HTTP/1.1"],
    ])("refuses %s here, and the connection goes on", async (_name, line) => {
        const viewer = await view();
        const { header, origin } = (viewer as NonNullable<typeof viewer>).door;
        const { host, port: at } = new URL(origin);
        const socket = net.connect({ host: "127.0.0.1", port: Number(at) });
        const said: Buffer[] = [];

        socket.on("data", (bytes) => {
            said.push(bytes as Buffer);
        });
        socket.write(`${line}\r\nHost: ${host}\r\nx-neore-door: ${header}\r\nConnection: close\r\n\r\n`);
        await once(socket, "close");
        expect(Buffer.concat(said).toString()).toMatch(REFUSED);
        await expect(textOf({ header, origin })).resolves.toBe("ok");
        expect(routes).not.toContain("relay");
    });

    it("passes on no more headers than the other side takes", async () => {
        const viewer = await view();
        const headers = Object.fromEntries(Array.from({ length: 250 }, (_value, index) => [`x-${String(index)}`, "1"]));
        const response = await ask(viewer?.door as never, "/", { headers });

        await expect(response.text()).resolves.toBe("ok");
        expect(routes).not.toContain("relay");
    });

    it("bridges a WebSocket with its protocol, and closes it as the server does", async () => {
        const viewer = await view();
        const { header, origin } = (viewer as NonNullable<typeof viewer>).door;
        const socket = new WebSocket(`${origin.replace("http", "ws")}/hmr?token=1`, ["vite-hmr"], { headers: { "x-neore-door": header }, origin });
        const got: string[] = [];

        socket.on("message", (data) => {
            got.push((data as Buffer).toString());
        });
        await once(socket, "open");
        expect(socket.protocol).toBe("vite-hmr");

        const long = "x".repeat(200_000);

        socket.send("one");
        socket.send(long);
        await expect.poll(() => got, { timeout: 5000 }).toEqual(["echo one", `echo ${long}`]);
        socket.close(1000);
        await once(socket, "close");

        const refused = new WebSocket(`${origin.replace("http", "ws")}/refused`, { headers: { "x-neore-door": header } });
        const [, response] = (await once(refused, "unexpected-response")) as [unknown, http.IncomingMessage];

        expect(response.statusCode).toBe(401);
    });

    it("is not for another program or page of this computer, which does not know the word", async () => {
        const viewer = await view();
        const { door } = viewer as NonNullable<typeof viewer>;

        await expect(ask(door, "/", { word: "0".repeat(64) })).resolves.toMatchObject({ status: 403 });
        await expect(fetch(door.origin)).resolves.toMatchObject({ status: 403 });

        // The right word under another name, as a page that points a name of its own here would have it.
        const call = http.get(door.origin, { headers: { host: "evil.example", "x-neore-door": door.header } });
        const [response] = (await once(call, "response")) as [http.IncomingMessage];

        expect(response.statusCode).toBe(403);

        const socket = new WebSocket(door.origin.replace("http", "ws"));

        await expect(once(socket, "open")).rejects.toMatchObject({ code: "ECONNRESET" });
        expect(seen).toEqual([]);
    });
});

describe("the way to the other computer", () => {
    /** A relay as far as a window goes by it: another server that answers for the same page. */
    const relay = async (): Promise<ViewerDependencies["enter"]> => {
        const server = http.createServer((request, response) => {
            response.writeHead(200, { "Set-Cookie": "c=3; Secure; SameSite=None; Partitioned" });
            response.end(`relay ${request.url ?? ""} ${request.headers.cookie ?? ""} ${request.headers.origin ?? ""}`);
        });
        const sockets = new WebSocketServer({ server });

        sockets.on("connection", (socket) => {
            socket.send("first");
            socket.on("message", (data) => socket.send(`relayed ${(data as Buffer).toString()}`));
        });

        const at = await listening(server);

        return async () => await { cookie: "__Host-neore_pv=v", host: `127.0.0.1:${String(at)}`, isPlain: true };
    };

    it("is the relay when the computers do not reach each other, and none when there is neither", async () => {
        const viewer = await view({ enter: await relay() }, [{ address: "127.0.0.1", port: 9 }]);
        const { door } = viewer as NonNullable<typeof viewer>;
        const response = await ask(door, "/x", { headers: { cookie: "sid=1", origin: door.origin }, method: "POST" });

        expect(routes.at(-1)).toBe("relay");
        await expect(response.text()).resolves.toBe(`relay /x sid=1; __Host-neore_pv=v ${THERE}`);
        expect(response.headers.getSetCookie()).toEqual(["c=3"]);

        const socket = new WebSocket(door.origin.replace("http", "ws"), { headers: { "x-neore-door": door.header } });
        const got: string[] = [];

        socket.on("message", (data) => {
            got.push((data as Buffer).toString());
        });
        await once(socket, "open");
        socket.send("a");
        await expect.poll(() => got).toEqual(["first", "relayed a"]);
        socket.close();

        await expect(view({ enter: async () => await undefined }, [])).resolves.toBeUndefined();
    });

    it("is not one to somebody who answers there without the key", async () => {
        await view({}, listener.places(), randomBytes(32));
        expect(routes).toEqual(["relay"]);
    });

    it("tells the site nothing about the network: it is not touched without the relay's yes, and a place that fails takes as long as any other", async () => {
        const connect = vi.fn(async () => {
            throw new Error("refused at once");
        });

        await expect(view({ connect, enter: async () => await undefined })).resolves.toBeUndefined();
        expect(connect).not.toHaveBeenCalled();

        const before = performance.now();

        await view({ connect });
        expect(connect).toHaveBeenCalledTimes(1);
        // A timer may be early by a millisecond.
        expect(performance.now() - before).toBeGreaterThan(CONNECT_MS - 5);
    });

    it("changes at once when the person switches direct connections off, and back on", async () => {
        const viewer = await view({ enter: await relay() });

        expect(routes.at(-1)).toBe("direct");
        direct.isOn = false;
        viewer?.directChanged();
        expect(routes.at(-1)).toBe("relay");
        await expect(textOf(viewer?.door as never)).resolves.toContain("relay / ");
        direct.isOn = true;
        viewer?.directChanged();
        await expect.poll(() => routes.at(-1)).toBe("direct");
    });

    it("stays while the other computer is there though the relay forgot this window, and is given up when there has been none for minutes", async () => {
        vi.useFakeTimers({ toFake: ["setInterval"] });
        onEnded.mockClear();
        stay.mockReset().mockResolvedValue(false);

        try {
            const viewer = await view();

            await vi.advanceTimersByTimeAsync(60_000);
            expect(stay).toHaveBeenCalledTimes(1);
            await expect(textOf(viewer?.door as never)).resolves.toBe("ok");
            expect(onEnded).not.toHaveBeenCalled();
            listener.close();
            await expect.poll(() => routes.at(-1)).toBeUndefined();

            for (let tries = 0; tries < 4; tries += 1) {
                // eslint-disable-next-line no-await-in-loop -- one try after the other
                await vi.advanceTimersByTimeAsync(30_000);
            }

            expect(onEnded).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(30_000);
            expect(onEnded).toHaveBeenCalled();
        } finally {
            stay.mockReset().mockResolvedValue(true);
            vi.useRealTimers();
        }
    });

    it("is left within seconds when the network goes without a word", async () => {
        vi.useFakeTimers({ toFake: ["Date", "setInterval"] });

        try {
            const quiet: Link = { bufferedAmount: 0, close: vi.fn(), isOpen: true, onClose: () => {}, onMessage: () => {}, onOpen: () => {}, send: vi.fn() };
            const viewer = await view({ connect: async () => await quiet, enter: await relay() });
            const response = ask(viewer?.door as never, "/");

            await expect.poll(() => vi.mocked(quiet.send).mock.calls.length).toBe(1);
            await vi.advanceTimersByTimeAsync(12_000);
            await expect(response).resolves.toMatchObject({ status: 502 });
            expect(routes.at(-1)).toBe("relay");
        } finally {
            vi.useRealTimers();
        }
    });

    it("is not left for a silence while only an open WebSocket is there", async () => {
        const viewer = await view({ enter: await relay() });
        const { header, origin } = (viewer as NonNullable<typeof viewer>).door;
        const socket = new WebSocket(`${origin.replace("http", "ws")}/hmr`, { headers: { "x-neore-door": header } });

        await once(socket, "open");

        const start = Date.now();

        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            vi.setSystemTime(start + 20_000);
            // Long enough for the watch to have looked.
            await delay(2100);
            vi.setSystemTime(start + 30_000);
            await delay(2100);
            expect(routes).not.toContain("relay");
        } finally {
            vi.useRealTimers();
            socket.close();
        }
    });

    it("is not left for a server that takes its time", async () => {
        vi.useFakeTimers({ toFake: ["Date", "setInterval"] });

        try {
            let answerNow = (): void => {};

            answer = (_request, response) => {
                answerNow = () => response.end("late");
            };

            const viewer = await view();
            const response = ask(viewer?.door as never, "/");

            await expect.poll(() => seen).toHaveLength(1);

            for (let seconds = 0; seconds < 30; seconds += 2) {
                // eslint-disable-next-line no-await-in-loop -- time passes, and the other side has its turn
                await vi.advanceTimersByTimeAsync(2000);
                // eslint-disable-next-line no-await-in-loop -- as above
                await delay(5);
            }

            answerNow();
            const late = await response;

            await expect(late.text()).resolves.toBe("late");
        } finally {
            vi.useRealTimers();
        }
    });

    it("changes to the relay when the direct one breaks off, and back, while the page keeps its address", async () => {
        vi.useFakeTimers({ toFake: ["setInterval"] });

        try {
            const viewer = await view({ enter: await relay() });
            const { door } = viewer as NonNullable<typeof viewer>;

            await expect(textOf(door)).resolves.toBe("ok");
            // The cable is pulled.
            tunnels[0]?.close();
            await expect.poll(() => routes.at(-1)).toBe("relay");
            await expect(textOf(door)).resolves.toContain("relay / ");
            await vi.advanceTimersByTimeAsync(30_000);
            await expect.poll(() => routes.at(-1)).toBe("direct");
            await expect(textOf(door)).resolves.toBe("ok");
        } finally {
            vi.useRealTimers();
        }
    });

    it("is told to the relay while somebody looks, and is over when the relay no longer has the share", async () => {
        vi.useFakeTimers({ toFake: ["setInterval"] });
        onEnded.mockClear();
        stay.mockReset().mockResolvedValue(true);

        try {
            await view({ enter: await relay() });
            await vi.advanceTimersByTimeAsync(60_000);
            expect(stay).toHaveBeenCalledTimes(1);
            expect(onEnded).not.toHaveBeenCalled();
            stay.mockRejectedValueOnce(new Error("offline"));
            await vi.advanceTimersByTimeAsync(60_000);
            expect(onEnded).not.toHaveBeenCalled();
            // The other computer hangs up because the share has ended.
            stay.mockResolvedValue(false);
            tunnels[0]?.close();
            await expect.poll(() => onEnded.mock.calls.length).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("breaks an answer off that was on its way, rather than end it short", async () => {
        answer = (_request, response) => {
            response.writeHead(200, { "content-length": "1000" });
            response.write("half");
        };

        const viewer = await view();
        const response = await ask(viewer?.door as never, "/");

        tunnels[0]?.close();
        await expect(response.text()).rejects.toThrow("terminated");
    });
});

describe("where the sharing computer listens", () => {
    const face = (address: string, internal = false) => ({ address, internal } as never);

    it("is its private addresses alone, those across a network first", () => {
        expect(
            placesToListen({
                docker0: [face("172.17.0.1")],
                en0: [face("fe80::1"), face("febf::1"), face("2a02:810d::1"), face("fd02::1"), face("192.168.10.4")],
                en1: [face("8.8.8.8"), face("169.254.3.4"), face("::ffff:10.0.0.1")],
                lo: [face("127.0.0.1", true), face("::1", true)],
                utun: [face("100.101.102.103"), face("fd7a:115c::1")],
                "vEthernet (Office)": [face("192.168.10.5")],
                "vEthernet (WSL (Hyper-V firewall))": [face("172.20.0.1")],
            }),
        ).toEqual(["192.168.10.4", "100.101.102.103", "192.168.10.5", "fd02::1", "fd7a:115c::1"]);
    });

    it("lets the person's computer in past any number who say nothing or repeat what they recorded", async () => {
        const at = listener.places()[0]?.port ?? 0;
        // What the person's computer once said first, as somebody on the network recorded it.
        const { first } = initiate(KEY, prologueOf(SHARE));
        const recorded = Buffer.concat([Buffer.from([0, first.length]), first]);
        const crowd = await Promise.all(
            Array.from({ length: 20 }, async (_value, index) => {
                const socket = net.connect({ host: "127.0.0.1", port: at });

                socket.on("error", () => {});
                await once(socket, "connect");

                if (index % 2 === 0) {
                    socket.write(recorded);
                }

                return socket;
            }),
        );

        await delay(50);
        // None of them is served, and none is in the way.
        expect(tunnels).toHaveLength(0);

        const link = await connectDirect({ address: "127.0.0.1", key: KEY, port: at, share: SHARE }, new AbortController().signal);

        await expect.poll(() => tunnels.length).toBe(1);
        link.close();

        for (const socket of crowd) {
            socket.destroy();
        }
    });

    it("finds Tailscale and NetBird by their addresses, whatever the interface is called, and no range of an administrator's that is public", () => {
        expect(placesToListen({ tailscale0: [face("100.101.102.103"), face("fd7a:115c:a1e0::1")] })).toEqual(["100.101.102.103", "fd7a:115c:a1e0::1"]);
        // On Linux and Windows, and on a Mac.
        expect(placesToListen({ wt0: [face("100.90.1.2")] })).toEqual(["100.90.1.2"]);
        expect(placesToListen({ utun100: [face("100.127.255.254")] })).toEqual(["100.127.255.254"]);
        expect(placesToListen({ wt0: [face("100.128.0.1"), face("100.63.0.1"), face("203.0.113.7")] })).toEqual([]);
    });

    it("follows the networks, and lets everybody go when the share ends", async () => {
        const now = { addresses: ["127.0.0.1"] };
        const own = listenDirect({ addresses: () => now.addresses, key: KEY, log: () => {}, onLink: () => {}, share: SHARE });

        await own.refresh();

        const [place] = own.places();

        expect(place?.address).toBe("127.0.0.1");
        await own.refresh();
        expect(own.places()).toEqual([place]);
        now.addresses = [];
        await own.refresh();
        expect(own.places()).toEqual([]);

        now.addresses = ["127.0.0.1"];
        await own.refresh();

        const [again] = own.places();
        const link = await connectDirect({ address: "127.0.0.1", key: KEY, port: again?.port ?? 0, share: SHARE }, new AbortController().signal);
        const over = vi.fn();

        link.onClose(over);
        link.onMessage(() => {});
        own.close();
        await expect.poll(() => over.mock.calls.length).toBe(1);
        await own.refresh();
        expect(own.places()).toEqual([]);
    });

    it("hears no more than a few strangers at once", async () => {
        const [place] = listener.places();
        const strangers = Array.from({ length: 12 }, () => net.connect(place?.port ?? 0, "127.0.0.1"));
        let closed = 0;

        for (const stranger of strangers) {
            stranger.on("error", () => {});
            stranger.on("close", () => {
                closed += 1;
            });
        }

        await expect.poll(() => closed).toBe(4);

        for (const stranger of strangers) {
            stranger.destroy();
        }
    });
});
