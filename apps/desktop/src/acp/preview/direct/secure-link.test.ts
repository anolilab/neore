import { once } from "node:events";
import type { AddressInfo, Socket } from "node:net";
import net from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Link } from "../link";
import { LOST } from "../link";
import { acceptDirect, connectDirect } from "./secure-link";

const KEY = Buffer.alloc(32, 5);
const SHARE = "abc";
const sockets: Socket[] = [];
let server: net.Server;
let port = 0;

beforeEach(async () => {
    server = net.createServer({ pauseOnConnect: true });
    server.on("connection", (socket) => {
        sockets.push(socket);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    ({ port } = server.address() as AddressInfo);
});

afterEach(() => {
    for (const socket of sockets) {
        socket.destroy();
    }

    sockets.length = 0;
    server.close();
});

const signal = (): AbortSignal => new AbortController().signal;
const connect = async (over: object = {}): Promise<Link> => await connectDirect({ address: "127.0.0.1", key: KEY, port, share: SHARE, ...over }, signal());
/** What the sharing side makes of the next one who connects. */
const accept = async (): Promise<Link> => {
    const [socket] = (await once(server, "connection")) as [Socket];

    return await acceptDirect(socket, { key: KEY, share: SHARE });
};
const pair = async (): Promise<[Link, Link]> => await Promise.all([connect(), accept()]);
const gather = (link: Link): string[] => {
    const got: string[] = [];

    link.onMessage((message) => {
        got.push(Buffer.from(message).toString("latin1"));
    });

    return got;
};

describe("a direct connection", () => {
    it("carries messages both ways, empty and larger than a record, in their order", async () => {
        const [near, far] = await pair();
        const [atNear, atFar] = [gather(near), gather(far)];
        const large = "x".repeat(200_000);

        near.send(Buffer.from("one"));
        near.send(new Uint8Array());
        near.send(Buffer.from(large));
        near.send(Buffer.from("two"));
        far.send(Buffer.from("back"));
        await expect.poll(() => atFar).toEqual(["one", "", large, "two"]);
        await expect.poll(() => atNear).toEqual(["back"]);
    });

    it("keeps what comes before anybody listens", async () => {
        const [near, far] = await pair();

        near.send(Buffer.from("early"));
        await new Promise((resolve) => {
            setTimeout(resolve, 50);
        });

        const got = gather(far);

        await expect.poll(() => got).toEqual(["early"]);
    });

    it("is not given up any more once it is there", async () => {
        const attempt = new AbortController();
        const accepted = accept();
        const near = await connectDirect({ address: "127.0.0.1", key: KEY, port, share: SHARE }, attempt.signal);
        const got = gather(await accepted);

        attempt.abort();
        near.send(Buffer.from("still here"));
        await expect.poll(() => got).toEqual(["still here"]);

        const gone = expect(accept()).rejects.toThrow("direct: no connection");

        await expect(connectDirect({ address: "127.0.0.1", key: KEY, port, share: SHARE }, AbortSignal.abort())).rejects.toThrow("direct: no connection");
        server.emit("connection", net.connect(port, "127.0.0.1").destroy());
        await gone;
    });

    it("shows nothing of what it carries on the wire", async () => {
        const write = vi.spyOn(net.Socket.prototype, "write");
        const [near] = await pair();

        near.send(Buffer.from("the person's page"));

        const wire = Buffer.concat(write.mock.calls.map(([bytes]) => Buffer.from(bytes)));

        write.mockRestore();
        // Two messages of the handshake, the proof of the one who connected, and one record.
        expect(wire).toHaveLength(2 * (2 + 48) + (2 + 1 + 16) + (2 + 1 + 17 + 16));
        expect(wire.toString("latin1")).not.toContain("page");
    });

    it("does not come about without the key, and the one who has it says nothing", async () => {
        const said: Buffer[] = [];
        const refused = expect(accept()).rejects.toThrow("Unsupported state or unable to authenticate data");
        const stranger = net.connect(port, "127.0.0.1");

        stranger.on("data", (bytes) => {
            said.push(bytes as Buffer);
        });
        // As long as a first message is, and nothing.
        stranger.write(Buffer.concat([Buffer.from([0, 48]), Buffer.alloc(48, 1)]));
        await refused;
        await once(stranger, "close");
        expect(said).toEqual([]);

        const other = expect(accept()).rejects.toThrow("Unsupported state or unable to authenticate data");

        await expect(connect({ key: Buffer.alloc(32, 6) })).rejects.toThrow("direct: no connection");
        await other;

        const another = expect(accept()).rejects.toThrow("Unsupported state or unable to authenticate data");

        await expect(connect({ share: "other" })).rejects.toThrow("direct: no connection");
        await another;
    });

    it("refuses more than a first message at once, before it is held", async () => {
        const refused = expect(accept()).rejects.toThrow("too long");
        const stranger = net.connect(port, "127.0.0.1");

        stranger.on("error", () => {});
        stranger.write(Buffer.from([0xFF, 0xFF]));
        await refused;
    });

    it("gives a silent one five seconds", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });

        try {
            const refused = expect(accept()).rejects.toThrow("no connection");

            net.connect(port, "127.0.0.1");
            await once(server, "connection");
            await vi.advanceTimersByTimeAsync(5000);
            await refused;
        } finally {
            vi.useRealTimers();
        }
    });

    it("is over with the first record that is not the next one of the other side", async () => {
        const [near, far] = await pair();
        const over = vi.fn();
        const got = gather(far);

        far.onClose(over);
        near.send(Buffer.from("good"));
        await expect.poll(() => got).toEqual(["good"]);

        // Somebody on the way puts something in.
        sockets[0]?.emit("data", Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20)]));
        expect(over).toHaveBeenCalledExactlyOnceWith(LOST);
        expect(far.isOpen).toBe(false);
        expect(got).toEqual(["good"]);
    });

    it("is over for both when one leaves, and says so once", async () => {
        const [near, far] = await pair();
        const [nearOver, farOver] = [vi.fn(), vi.fn()];

        near.onClose(nearOver);
        far.onClose(farOver);
        near.close();
        await expect.poll(() => farOver.mock.calls).toEqual([[LOST]]);
        // The one who leaves knows.
        expect(nearOver).not.toHaveBeenCalled();
        far.send(Buffer.from("nobody"));
    });

    it("lets the app have its turn while thousands of messages arrive", async () => {
        const [near, far] = await pair();
        let turns = 0;
        let count = 0;
        const turn = setInterval(() => {
            turns += 1;
        }, 0);

        far.onMessage(() => {
            count += 1;
        });

        for (let sent = 0; sent < 20_000; sent += 1) {
            near.send(Buffer.from("x"));
        }

        turns = 0;
        await expect.poll(() => count, { timeout: 20_000 }).toBe(20_000);
        clearInterval(turn);
        expect(turns).toBeGreaterThan(20);
    }, 30_000);
});
