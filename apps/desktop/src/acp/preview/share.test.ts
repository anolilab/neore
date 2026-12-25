/* eslint-disable sonarjs/no-hardcoded-ip -- addresses on private networks are what is under test */
import { EventEmitter, once } from "node:events";
import type { AddressInfo } from "node:net";
import net from "node:net";

import { encodeFrame, headPayload } from "@neore/preview-wire/frames";
import { createShareId } from "@neore/preview-wire/tickets";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";

import { ENDED } from "./link";
import type { ShareSubject } from "./share";
import { BEAT_MS, MAX_MISSES, SHARE_REASON, ShareController } from "./share";

const HOUR = 3_600_000;

const CONNECT_ID = /^[\da-f]{32}$/u;

// eslint-disable-next-line unicorn/prefer-event-target -- `ws` gives its sockets this interface
class FakeSocket extends EventEmitter {
    public readonly OPEN = 1;

    public bufferedAmount = 0;

    public readyState = 0;

    public readonly send = vi.fn();

    public readonly terminate = vi.fn();

    public opened(): void {
        this.readyState = 1;
        this.emit("open");
    }
}

const now = { clock: 1_000_000 };
const sockets: { socket: FakeSocket; ticket: string; url: string }[] = [];
const posts: Record<string, unknown>[] = [];
const answers: (Error | { body: unknown; status: number })[] = [];
const beats: { ms: number; run: () => void }[] = [];
const confirm = vi.fn(async (_port: number) => true);
const onChange = vi.fn();
const share = createShareId();

/** Where this computer listens for the person's others, and whether it still does. */
const direct = { isOn: true, links: [] as ((link: never) => void)[], listeners: [] as { close: ReturnType<typeof vi.fn>; key: Uint8Array; share: string }[], places: [{ address: "192.168.1.4", port: 40_000 }] };

const createController = () =>
    new ShareController({
        confirm,
        connect: (url, ticket) => {
            const socket = new FakeSocket();

            sockets.push({ socket, ticket, url: url.href });

            return socket as unknown as WebSocket;
        },
        domain: "previews.example",
        isDirectOn: () => direct.isOn,
        listen: ({ key, onLink, share: name }) => {
            const close = vi.fn();

            direct.links.push(onLink);
            direct.listeners.push({ close, key, share: name });

            return { close, places: () => direct.places, refresh: async () => await undefined };
        },
        log: () => {},
        now: () => now.clock,
        onChange,
        post: async (claims) => {
            posts.push(claims);

            const answer = answers.shift() ?? { body: { stopped: true }, status: 200 };

            if (answer instanceof Error) {
                throw answer;
            }

            return await answer;
        },
        repeat: (run, ms) => {
            const beat = { ms, run };

            beats.push(beat);

            return () => beats.splice(beats.indexOf(beat), 1);
        },
    });

const subject = (): ShareSubject & { onShared: ReturnType<typeof vi.fn<(isShared: boolean) => void>> } => {
    return { onShared: vi.fn<(isShared: boolean) => void>(), stillServes: async () => true, target: { address: "127.0.0.1", port: 5173 } };
};
const yes = (over: object = {}) => {
    return { body: { origin: `https://${share}.previews.example`, ticket: "t.1", tunnel: "wss://evil.example/", until: now.clock + HOUR, ...over }, status: 200 };
};
const beat = async (): Promise<void> => {
    for (const { run } of beats) {
        run();
    }

    await vi.waitFor(() => expect(answers).toEqual([]));
    await new Promise((resolve) => {
        setImmediate(resolve);
    });
};

/** A preview that is shared and connected. */
const shared = async () => {
    const controller = createController();
    const preview = subject();

    answers.push(yes());
    await controller.start("s1", preview, () => true);
    sockets[0]?.socket.opened();

    return { controller, preview };
};

beforeEach(() => {
    now.clock = 1_000_000;

    direct.isOn = true;
    direct.places = [{ address: "192.168.1.4", port: 40_000 }];

    for (const list of [sockets, posts, answers, beats, direct.links, direct.listeners]) {
        list.length = 0;
    }

    confirm.mockReset().mockResolvedValue(true);
    onChange.mockReset();
});

describe("beginning a share", () => {
    it("asks the person, then the backend, and connects to this build's relay whatever the answer names", async () => {
        const { controller, preview } = await shared();

        expect(confirm).toHaveBeenCalledWith(5173);
        expect(posts).toMatchObject([{ op: "share", port: 5173, sessionId: "s1" }]);
        expect(sockets).toMatchObject([{ ticket: "t.1", url: `wss://tunnel.previews.example/t/${share}` }]);
        expect(preview.onShared).toHaveBeenCalledWith(true);
        expect(controller.mark("s1")).toEqual({ connected: true, state: "shared", until: now.clock + HOUR });
    });

    it("tells nobody anything when the person says no", async () => {
        const controller = createController();

        confirm.mockResolvedValue(false);
        await expect(controller.start("s1", subject(), () => true)).resolves.toEqual({ reason: SHARE_REASON.declined, shared: false });
        expect(posts).toEqual([]);
        expect(sockets).toEqual([]);
    });

    it("comes to nothing when the preview is closed meanwhile, and says so to the backend", async () => {
        const controller = createController();
        const isOpen = vi.fn(() => true).mockReturnValueOnce(true).mockReturnValueOnce(false);

        answers.push(yes());
        await expect(controller.start("s1", subject(), isOpen)).resolves.toMatchObject({ shared: false });
        expect(posts.map(({ op }) => op)).toEqual(["share", "stop"]);
        expect(sockets).toEqual([]);
        expect(controller.mark("s1")).toBeUndefined();
    });

    it.each([
        ["a refusal it knows", { body: { error: "too_many" }, status: 403 }, SHARE_REASON.too_many, ["share"]],
        ["words it does not know, which it does not repeat", { body: { error: "<b>x</b>" }, status: 403 }, SHARE_REASON.unavailable, ["share"]],
        ["a word every object knows", { body: { error: "constructor" }, status: 403 }, SHARE_REASON.unavailable, ["share"]],
        ["a name that is none", { body: { origin: "https://evil.example", ticket: "t", until: 1 }, status: 200 }, SHARE_REASON.unavailable, ["share", "stop"]],
        ["a ticket that would break a header", { body: { origin: `https://${share}.previews.example`, ticket: "a.b\nc", until: 1 }, status: 200 }, SHARE_REASON.unavailable, ["share", "stop"]],
        ["no answer: it may have begun all the same", new Error("offline"), SHARE_REASON.unavailable, ["share", "stop"]],
    ])("gives up on %s", async (_name, answer, reason, told) => {
        const controller = createController();

        answers.push(answer);
        await expect(controller.start("s1", subject(), () => true)).resolves.toEqual({ reason, shared: false });
        expect(posts.map(({ op }) => op)).toEqual(told);
        expect(sockets).toEqual([]);
    });

    it("comes to nothing when everything ended meanwhile, as with an unpair", async () => {
        const controller = createController();

        answers.push(yes());

        const starting = controller.start("s1", subject(), () => true);

        controller.stopAll(SHARE_REASON.unpaired);
        await expect(starting).resolves.toMatchObject({ shared: false });
        expect(sockets).toEqual([]);
    });

    it("lasts an hour at most, whatever it is told", async () => {
        const controller = createController();

        answers.push(yes({ until: now.clock + 24 * HOUR }));
        await controller.start("s1", subject(), () => true);
        expect(controller.mark("s1")).toMatchObject({ until: now.clock + HOUR });
        now.clock += HOUR;
        await beat();
        expect(controller.mark("s1")).toEqual({ reason: SHARE_REASON.ended, state: "unshared" });
        expect(posts.at(-1)).toMatchObject({ op: "stop" });
    });
});

describe("the person's other computers, directly", () => {
    const KEY = "0a".repeat(32);

    it("are told where this one listens, with the key of this share, and no longer once it is over", async () => {
        const controller = createController();

        answers.push(yes({ direct: KEY }), { body: { continue: true }, status: 200 });
        await controller.start("s1", subject(), () => true);
        await vi.waitFor(() => expect(posts.at(-1)).toMatchObject({ op: "beat", places: direct.places }));
        expect(direct.listeners).toMatchObject([{ key: Buffer.from(KEY, "hex"), share }]);

        // The computer has moved to another network.
        direct.places = [{ address: "10.0.0.7", port: 40_001 }];
        answers.push({ body: { continue: true }, status: 200 });
        await beat();
        expect(posts.at(-1)).toMatchObject({ places: [{ address: "10.0.0.7", port: 40_001 }] });
        expect(direct.listeners).toHaveLength(1);

        controller.stop("s1");
        expect(direct.listeners[0]?.close).toHaveBeenCalledWith();
    });

    it("are not let in when the person has switched that off, also in the middle of a share", async () => {
        const controller = createController();

        direct.isOn = false;
        answers.push(yes({ direct: KEY }));
        await controller.start("s1", subject(), () => true);
        expect(direct.listeners).toEqual([]);

        direct.isOn = true;
        answers.push({ body: { continue: true }, status: 200 });
        await beat();
        await vi.waitFor(() => expect(posts.at(-1)).toMatchObject({ places: direct.places }));

        direct.isOn = false;
        answers.push({ body: { continue: true }, status: 200 });
        // Not with the next beat: at once.
        controller.directChanged();
        await vi.waitFor(() => expect(posts.at(-1)).toMatchObject({ places: [] }));
        expect(direct.listeners[0]?.close).toHaveBeenCalledWith();
    });

    it("lose what they had open at the server with the share, not when the connection is found dead", async () => {
        const server = net.createServer();
        const accepted = once(server, "connection");

        server.listen(0, "127.0.0.1");
        await once(server, "listening");

        const { port } = server.address() as AddressInfo;
        const controller = createController();

        answers.push(yes({ direct: KEY }), { body: { continue: true }, status: 200 });
        await controller.start("s1", { ...subject(), target: { address: "127.0.0.1", port } }, () => true);
        await vi.waitFor(() => expect(direct.links).toHaveLength(1));

        const link = { bufferedAmount: 0, close: vi.fn(), isOpen: true, onClose: () => {}, onMessage: vi.fn(), onOpen: (listener: () => void) => listener(), send: vi.fn() };

        direct.links[0]?.(link as never);
        link.onMessage.mock.calls[0]?.[0](encodeFrame("open", 1, headPayload({ body: false, headers: [], kind: "http", method: "GET", path: "/events" })));

        const [socket] = (await accepted) as [net.Socket];
        const closed = once(socket, "close");

        socket.on("error", () => {});
        socket.resume();
        controller.stop("s1");
        await closed;
        expect(link.close).toHaveBeenCalledWith();
        server.close();
    });

    it("are not listened for with a key that is none", async () => {
        const controller = createController();

        answers.push(yes({ direct: "short" }));
        await controller.start("s1", subject(), () => true);
        expect(direct.listeners).toEqual([]);
        expect(posts.map(({ op }) => op)).toEqual(["share"]);
    });
});

describe("while it lasts", () => {
    it("goes on with every yes, and ends with a no from another device", async () => {
        const { controller, preview } = await shared();

        answers.push({ body: { continue: true, until: 1 }, status: 200 });
        await beat();
        expect(controller.mark("s1")).toMatchObject({ connected: true, state: "shared" });

        answers.push({ body: { continue: false }, status: 200 });
        await beat();
        expect(controller.mark("s1")).toEqual({ reason: SHARE_REASON.ended, state: "unshared" });
        expect(sockets[0]?.socket.terminate).toHaveBeenCalledWith();
        expect(preview.onShared).toHaveBeenLastCalledWith(false);
        expect(beats).toEqual([]);
    });

    it("ends when this computer was removed from the account, and when nobody could stop it any more", async () => {
        const first = await shared();

        answers.push({ body: { error: "unauthorized" }, status: 401 });
        await beat();
        expect(first.controller.mark("s1")).toMatchObject({ state: "unshared" });

        sockets.length = 0;

        const second = await shared();

        for (let miss = 1; miss <= MAX_MISSES; miss += 1) {
            expect(second.controller.mark("s1")).toMatchObject({ state: "shared" });
            answers.push(new Error("offline"));
            // eslint-disable-next-line no-await-in-loop -- one beat after another, as the timer runs them
            await beat();
        }

        expect(second.controller.mark("s1")).toEqual({ reason: SHARE_REASON.lost, state: "unshared" });
    });

    it("connects again with a new ticket, asked for once by an id of its own", async () => {
        const { controller } = await shared();

        now.clock += BEAT_MS;
        answers.push({ body: { continue: true, ticket: "t.2" }, status: 200 });
        sockets[0]?.socket.emit("close", 1006, Buffer.alloc(0));
        await vi.waitFor(() => expect(sockets).toHaveLength(2));
        expect(posts.at(-1)).toMatchObject({ connectId: expect.stringMatching(CONNECT_ID), op: "connect" });
        expect(sockets[1]?.ticket).toBe("t.2");
        expect(controller.mark("s1")).toMatchObject({ connected: false, state: "shared" });
        sockets[1]?.socket.opened();
        expect(controller.mark("s1")).toMatchObject({ connected: true });
    });

    it("waits for the next beat when a connection did not last, or a relay that takes nobody would be asked without a pause", async () => {
        const { controller } = await shared();
        const asked = posts.length;

        sockets[0]?.socket.emit("error", new Error("refused"));
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
        expect(posts).toHaveLength(asked);
        expect(controller.mark("s1")).toMatchObject({ connected: false, state: "shared" });

        answers.push({ body: { continue: true, ticket: "t.2" }, status: 200 });
        await beat();
        expect(sockets).toHaveLength(2);
    });

    it("ends when the relay refuses a fresh ticket: it no longer has the share", async () => {
        const { controller } = await shared();

        sockets[0]?.socket.emit("unexpected-response", {}, { statusCode: 401 });
        expect(controller.mark("s1")).toEqual({ reason: SHARE_REASON.ended, state: "unshared" });
        await vi.waitFor(() => expect(posts.at(-1)).toMatchObject({ op: "stop" }));
    });

    it("ends with the relay's word that nobody looked for a while, and tells the backend, which does not know", async () => {
        const { controller } = await shared();

        sockets[0]?.socket.emit("close", ENDED, Buffer.alloc(0));
        expect(controller.mark("s1")).toEqual({ reason: SHARE_REASON.ended, state: "unshared" });
        await vi.waitFor(() => expect(posts.at(-1)).toMatchObject({ op: "stop" }));
    });

    it("ends at once when the person stops it, without a word of explanation, and can begin again", async () => {
        const { controller } = await shared();

        controller.stop("s1");
        expect(sockets[0]?.socket.terminate).toHaveBeenCalledWith();
        expect(controller.mark("s1")).toBeUndefined();
        expect(posts.at(-1)).toMatchObject({ op: "stop", previewId: posts[0]?.previewId });

        answers.push(yes());
        await expect(controller.start("s1", subject(), () => true)).resolves.toEqual({ shared: true });
        // A name of its own: the backend takes each once.
        expect(posts.at(-1)?.previewId).not.toBe(posts[0]?.previewId);
    });
});
