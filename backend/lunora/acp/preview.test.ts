/**
 * A dev server shared with its owner's other devices (`acp/preview.ts`, `POST /hosts/preview`): who may begin one, who gets a ticket, and everything that
 * ends it. The relay itself is a fake here (`services/preview-relay` has its own suite); the tickets are the real ones.
 */
import { createShareId, readTicket } from "@neore/preview-wire/tickets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { action, as, httpContext, type Row, run, setup, setupAt, state, teardown } from "../../test/gateway-token-fixtures";

const caller = vi.hoisted(() => {
    return {
        duringOpen: undefined as (() => Promise<void>) | undefined,
        impersonatedBy: undefined as string | undefined,
        orders: [] as { body: Record<string, unknown>; path: string }[],
        relayStatus: 200,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const signedInAs = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId
            ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: caller.impersonatedBy, isAdmin: false, userId: context.auth.userId }
            : null;

    return { ...(await importOriginal<object>()), getSessionUser: signedInAs, getSessionUserForQuery: signedInAs, getSessionUserForQueryLite: signedInAs };
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return await fixtures.internalMock(await importOriginal());
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.jobQueueMock(await importOriginal());
});
vi.mock("../lib/cross-shard", async () => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.crossShardMock();
});
vi.mock("../lib/services", async (importOriginal) => {
    return {
        ...(await importOriginal<object>()),
        isServiceBound: () => caller.relayStatus !== 0,
        serviceFetch: () => async (input: string, init: RequestInit) => {
            caller.orders.push({ body: JSON.parse(String(init.body)) as Record<string, unknown>, path: new URL(input).pathname });

            await caller.duringOpen?.();
            caller.duringOpen = undefined;

            return Response.json({}, { status: caller.relayStatus });
        },
    };
});

const { patchById } = await import("../lib/patch");
const { signDevicePayload } = await import("../devices/lib/signing");
const { fakes, pair, registerModules, seedSession } = await import("../../test/gateway-token-fixtures");
const preview = await import("./preview");
const { hostPreviewHttpAction } = await import("./preview-http");
const { resetFloodGuard, resetOwnerCache } = await import("./http");
const { MAX_PREVIEW_SHARES, PREVIEW_SHARE_MS } = await import("./lib/preview");
const { endSessionRow } = await import("./lib/sessions");

const KEY = "k".repeat(40);
const DOMAIN = "previews.example";
const HEX_64 = /^[\da-f]{64}$/u;
const CLOSE_JOB = "acp_preview:closeAtRelay";

interface Device {
    deviceId: string;
    secret: string;
}

let counter = 0;
const nextId = (): string => {
    counter += 1;

    return counter.toString(16).padStart(32, "0");
};

const session = async (sessionId: string): Promise<Row> =>
    await run(async (ctx) => (await ctx.db.acpSessions.findFirst({ where: { hostSessionId: sessionId } })) as Row);

const previewOf = async (sessionId: string): Promise<Row | undefined> => {
    const { preview: kept } = await session(sessionId);

    return kept as Row | undefined;
};

const post = async (device: Device, fields: Row, options: { domain?: "preview" | "turn"; secret?: string } = {}) => {
    const payload = JSON.stringify({ deviceId: device.deviceId, issuedAt: Date.now(), kind: "preview", v: 1, ...fields });
    const signature = await signDevicePayload(options.secret ?? device.secret, options.domain ?? "preview", payload);
    const response = await hostPreviewHttpAction(
        httpContext(),
        new Request("https://example.test/hosts/preview", { body: JSON.stringify({ payload, signature }), method: "POST" }),
    );

    return { cache: response.headers.get("cache-control"), json: (await response.json()) as Row, status: response.status };
};

const patchSession = async (sessionId: string, change: Row): Promise<void> => {
    const { _id: id } = await session(sessionId);

    await run(async (ctx) => await ctx.db.patch("acpSessions", id, change));
};

/** A chat whose computer shares its server. */
const shared = async (sessionId = "s1", owner = state.owner) => {
    const device = (await pair(owner)) as Device;
    const { threadId } = await seedSession(device as never, sessionId);
    const previewId = nextId();
    const answer = await post(device, { op: "share", port: 5173, previewId, sessionId });
    const kept = await previewOf(sessionId);

    return { answer, device, previewId, share: kept?.share as string, threadId };
};

const view = async (userId: string, threadId: string) => (await as(userId).query(preview.getPreviewShare as never, { threadId } as never)) as Row | null;
const open = async (userId: string, threadId: string) => (await as(userId).mutation(preview.openPreviewView as never, { threadId } as never)) as Row;
const stop = async (userId: string, threadId: string) => await as(userId).mutation(preview.stopPreviewShare as never, { threadId } as never);

beforeEach(async () => {
    await setup();
    await registerModules({ acp_preview: preview });
    vi.stubEnv("PREVIEW_DOMAIN", DOMAIN);
    vi.stubEnv("PREVIEW_TICKET_KEY", KEY);
    Object.assign(caller, { duringOpen: undefined, impersonatedBy: undefined, relayStatus: 200 });
    caller.orders.length = 0;
    resetFloodGuard();
    resetOwnerCache();
});

afterEach(teardown);

describe("a share begun by a request that has run for a while", () => {
    // `ctx.now` of a mutation an action calls is the action's start, years back here; the wall clock is ten minutes on.
    const STARTED = 1_700_000_000_000;
    const LATER = STARTED + 10 * 60_000;

    it("stamps a share with the clock, not with the time the action started", async () => {
        teardown();
        await setupAt(STARTED);
        await registerModules({ acp_preview: preview });
        vi.useFakeTimers({ now: LATER, toFake: ["Date"] });

        await shared();

        expect(await previewOf("s1")).toMatchObject({ openedAt: LATER, seenAt: LATER });
        expect(await session("s1")).toMatchObject({ previewUntil: LATER + PREVIEW_SHARE_MS });
    });
});

describe("the computer begins a share", () => {
    it("is told where to connect, with a ticket for this computer and this share alone", async () => {
        const { answer, device, share } = await shared();

        expect(answer).toMatchObject({ cache: "no-store", status: 200 });
        expect(answer.json).toMatchObject({ origin: `https://${share}.${DOMAIN}`, tunnel: `wss://tunnel.${DOMAIN}/t/${share}` });
        expect(answer.json.until).toBeLessThanOrEqual(Date.now() + PREVIEW_SHARE_MS);
        await expect(readTicket(KEY, answer.json.ticket, { kind: "tunnel", share }, Date.now())).resolves.toMatchObject({ subject: device.deviceId });

        // The relay learns the device's id, a hash and a time: no name, no account, no port.
        expect(caller.orders).toEqual([
            { body: { device: device.deviceId, owner: expect.stringMatching(HEX_64), share, until: answer.json.until }, path: "/open" },
        ]);
        expect(JSON.stringify(caller.orders)).not.toContain(state.owner);
    });

    it("begins one share per request, however often it is sent", async () => {
        const { device, previewId } = await shared();

        await expect(post(device, { op: "share", port: 5173, previewId, sessionId: "s1" })).resolves.toMatchObject({
            json: { error: "replayed" },
            status: 403,
        });
    });

    it("ends the session's earlier share, and allows two of a person at once", async () => {
        const { device, share } = await shared();

        await post(device, { op: "share", port: 3000, previewId: nextId(), sessionId: "s1" });
        expect(fakes.jobs).toContainEqual({ args: { share }, ref: CLOSE_JOB });

        for (let index = 1; index <= MAX_PREVIEW_SHARES; index += 1) {
            await seedSession(device as never, `more-${String(index)}`);
        }

        await expect(post(device, { op: "share", port: 3000, previewId: nextId(), sessionId: "more-1" })).resolves.toMatchObject({ status: 200 });
        await expect(post(device, { op: "share", port: 3000, previewId: nextId(), sessionId: "more-2" })).resolves.toMatchObject({
            json: { error: "too_many" },
            status: 403,
        });
    });

    it("does not count the shares of computers that fell silent, and ends them", async () => {
        const silent = [await shared("s1"), await shared("s2")];

        for (const sessionId of ["s1", "s2"]) {
            await patchSession(sessionId, { preview: { ...(await previewOf(sessionId)), seenAt: Date.now() - 600_000 } });
        }

        await expect(shared("s3")).resolves.toMatchObject({ answer: { status: 200 } });

        for (const { device, previewId, share } of silent) {
            expect(fakes.jobs).toContainEqual({ args: { share }, ref: CLOSE_JOB });
            await expect(post(device, { op: "beat", previewId, sessionId: "s1" })).resolves.toMatchObject({ json: { continue: false } });
        }
    });

    it("is not opened behind a stop that came while the relay was asked", async () => {
        const device = (await pair(state.owner)) as Device;
        const { threadId } = await seedSession(device as never, "s1");

        caller.duringOpen = async () => {
            await stop(state.owner, threadId as string);
        };
        await expect(post(device, { op: "share", port: 5173, previewId: nextId(), sessionId: "s1" })).resolves.toMatchObject({
            json: { error: "ended" },
            status: 403,
        });
        // The end the stop queued may have come before there was anything to end, so there is another.
        const share = caller.orders[0]?.body.share;

        expect(fakes.jobs.filter(({ args, ref }) => ref === CLOSE_JOB && (args as { share?: unknown }).share === share)).toHaveLength(2);
    });

    it("is only of the chat's newest session, which is the one the app shows and stops", async () => {
        const device = (await pair(state.owner)) as Device;
        const { threadId } = await seedSession(device as never, "s1");

        // A later moment: the newest is told by its creation time.
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        await seedSession(device as never, "s2");
        await patchSession("s2", { threadId });
        await expect(post(device, { op: "share", port: 5173, previewId: nextId(), sessionId: "s1" })).resolves.toMatchObject({
            json: { error: "unknown_session" },
        });
    });

    it("leaves nothing behind when the relay does not answer, and is off without a domain", async () => {
        const device = (await pair(state.owner)) as Device;

        await seedSession(device as never, "s1");
        caller.relayStatus = 500;
        await expect(post(device, { op: "share", port: 5173, previewId: nextId(), sessionId: "s1" })).resolves.toMatchObject({
            json: { error: "unavailable" },
            status: 503,
        });
        await expect(previewOf("s1")).resolves.toBeUndefined();

        // A key somebody typed in by hand: too short to sign with, so off from the start.
        vi.stubEnv("PREVIEW_TICKET_KEY", "short");
        caller.orders.length = 0;
        await expect(post(device, { op: "share", port: 5173, previewId: nextId(), sessionId: "s1" })).resolves.toMatchObject({
            json: { error: "off" },
            status: 403,
        });
        vi.stubEnv("PREVIEW_TICKET_KEY", KEY);
        vi.stubEnv("PREVIEW_DOMAIN", "");
        await expect(post(device, { op: "share", port: 5173, previewId: nextId(), sessionId: "s1" })).resolves.toMatchObject({
            json: { error: "off" },
            status: 403,
        });
        expect(caller.orders).toEqual([]);
    });

    it.each([
        ["a locked chat", async (threadId: string) => await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 })), "locked"],
        [
            "a chat in the trash",
            async (threadId: string) => await run(async (ctx) => await ctx.db.patch("threads", threadId, { deleted: true })),
            "unknown_session",
        ],
        [
            "a cloud chat",
            async (threadId: string) => await run(async (ctx) => await patchById(ctx.db, "threads", threadId as never, { runner: undefined })),
            "unknown_session",
        ],
        ["an ended session", async () => await patchSession("s1", { status: "ended" }), "ended"],
    ] as const)("refuses %s", async (_name, change, reason) => {
        const device = (await pair(state.owner)) as Device;
        const { threadId } = await seedSession(device as never, "s1");

        await change(threadId as string);
        await expect(post(device, { op: "share", port: 5173, previewId: nextId(), sessionId: "s1" })).resolves.toMatchObject({
            json: { error: reason },
            status: 403,
        });
        expect(caller.orders).toEqual([]);
    });

    it("knows only the sessions this computer reported, and only its own signature", async () => {
        const { device, previewId } = await shared();
        const other = (await pair(state.other)) as Device;
        const named = { op: "beat", previewId, sessionId: "s1" };

        await expect(post(other, { op: "share", port: 5173, previewId: nextId(), sessionId: "s1" })).resolves.toMatchObject({
            json: { error: "unknown_session" },
        });
        await expect(post(other, named)).resolves.toMatchObject({ json: { continue: false }, status: 200 });
        await expect(post(device, named, { domain: "turn" })).resolves.toMatchObject({ status: 401 });
        await expect(post(device, named, { secret: other.secret })).resolves.toMatchObject({ status: 401 });
        await expect(post(device, { ...named, issuedAt: Date.now() - 86_400_000 })).resolves.toMatchObject({ status: 401 });

        for (const wrong of [{ port: 80 }, { port: 70_000 }, { port: "5173" }, { previewId: "../x" }, { sessionId: "" }, { op: "open" }]) {
            await expect(post(device, { op: "share", port: 5173, previewId: nextId(), sessionId: "s1", ...wrong })).resolves.toMatchObject({ status: 400 });
        }
    });
});

describe("the share goes on", () => {
    it("with every beat of the computer, and a new ticket once for each connection it lost", async () => {
        const { device, previewId, share } = await shared();
        const beat = await post(device, { op: "beat", previewId, sessionId: "s1" });

        // A recorded beat works for minutes: it brings nobody a ticket.
        expect(beat).toMatchObject({ cache: "no-store", json: { continue: true, until: expect.any(Number) }, status: 200 });
        expect(beat.json).not.toHaveProperty("ticket");

        const connect = { connectId: nextId(), op: "connect", previewId, sessionId: "s1" };
        const { json } = await post(device, connect);

        await expect(readTicket(KEY, json.ticket, { kind: "tunnel", share }, Date.now())).resolves.toMatchObject({ subject: device.deviceId });
        await expect(post(device, connect)).resolves.toMatchObject({ json: { error: "replayed" }, status: 403 });
        await expect(post(device, { ...connect, connectId: undefined })).resolves.toMatchObject({ status: 400 });
        await expect(post(device, { ...connect, op: "beat" })).resolves.toMatchObject({ status: 400 });
        // A beat of another share, begun and replaced before.
        await expect(post(device, { op: "beat", previewId: nextId(), sessionId: "s1" })).resolves.toMatchObject({ json: { continue: false } });
    });

    it.each([
        ["its chat was locked", { lockedAt: 1 }],
        ["its chat was deleted", { deleted: true }],
    ])("until %s", async (_name, change) => {
        const { device, previewId, share, threadId } = await shared();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, change));
        await expect(post(device, { op: "beat", previewId, sessionId: "s1" })).resolves.toMatchObject({ json: { continue: false } });
        await expect(previewOf("s1")).resolves.toBeUndefined();
        expect(fakes.jobs).toContainEqual({ args: { share }, ref: CLOSE_JOB });
    });

    it("until its session ends, its time is over, or the computer says so", async () => {
        const first = await shared("s1");

        await run(async (ctx) => await endSessionRow(ctx, await ctx.db.acpSessions.findFirst({ where: { hostSessionId: "s1" } }), Date.now()));
        expect(fakes.jobs).toContainEqual({ args: { share: first.share }, ref: CLOSE_JOB });
        await expect(view(state.owner, first.threadId as string)).resolves.toBeNull();

        const second = await shared("s2");

        await post(second.device, { op: "stop", previewId: nextId(), sessionId: "s2" });
        await expect(view(state.owner, second.threadId as string)).resolves.not.toBeNull();
        await post(second.device, { op: "stop", previewId: second.previewId, sessionId: "s2" });
        await expect(view(state.owner, second.threadId as string)).resolves.toBeNull();

        const third = await shared("s3");

        await patchSession("s3", { previewUntil: Date.now() - 1 });
        await expect(post(third.device, { op: "beat", previewId: third.previewId, sessionId: "s3" })).resolves.toMatchObject({ json: { continue: false } });
        // Nothing of it stays in the row.
        await expect(previewOf("s3")).resolves.toBeUndefined();
        await expect(open(state.owner, third.threadId as string)).resolves.toEqual({ open: false });
    });

    it("ends also when the queue is down: the end of a session is not undone by it", async () => {
        await shared();
        fakes.rejectQueue = true;
        await run(async (ctx) => await endSessionRow(ctx, await ctx.db.acpSessions.findFirst({ where: { hostSessionId: "s1" } }), Date.now()));
        expect(await session("s1")).toMatchObject({ status: "ended" });
        await expect(previewOf("s1")).resolves.toBeUndefined();
    });

    it("tells the relay again until it has answered, and nobody once the feature was taken out", async () => {
        const close = async () => await action(async (ctx) => await ctx.runAction(preview.closeAtRelay, { share: createShareId() }));

        caller.relayStatus = 500;
        await expect(close()).rejects.toThrow("did not end");
        caller.relayStatus = 200;
        await expect(close()).resolves.toBeNull();
        vi.stubEnv("PREVIEW_DOMAIN", "");
        caller.relayStatus = 0;
        await expect(close()).resolves.toBeNull();
    });
});

/* eslint-disable sonarjs/no-hardcoded-ip -- which addresses are taken is what is under test */
describe("the owner's computers find each other directly", () => {
    const PLACES = [
        { address: "192.168.1.4", port: 40_000 },
        { address: "100.101.102.103", port: 40_000 },
        // NetBird's, from the same range.
        { address: "100.90.1.2", port: 40_000 },
        { address: "fd7a:115c:a1e0::1", port: 40_000 },
    ];
    const openDirect = async (threadId: unknown, direct?: boolean) =>
        (await as(state.owner).mutation(preview.openPreviewView as never, { direct, threadId } as never)) as Row;

    it("with a key of the share's own, and where the computer said it listens", async () => {
        const { answer, device, previewId, share, threadId } = await shared();
        const beat = { op: "beat", previewId, sessionId: "s1" };

        expect(answer.json.direct).toMatch(HEX_64);
        // Before the computer has said where, there is nothing to tell.
        await expect(openDirect(threadId, true)).resolves.not.toHaveProperty("direct");

        await expect(post(device, { ...beat, places: PLACES })).resolves.toMatchObject({ json: { continue: true } });
        await expect(openDirect(threadId, true)).resolves.toMatchObject({ direct: { key: answer.json.direct, places: PLACES } });
        // A beat that says nothing changes nothing; one that says "nowhere" does, and so does a new connection.
        await post(device, beat);
        await expect(previewOf("s1")).resolves.toMatchObject({ places: PLACES, share });
        await post(device, { ...beat, connectId: nextId(), op: "connect", places: PLACES.slice(0, 1) });
        await expect(previewOf("s1")).resolves.toMatchObject({ places: PLACES.slice(0, 1) });
        await post(device, { ...beat, places: [] });
        await expect(openDirect(threadId, true)).resolves.not.toHaveProperty("direct");

        const other = await shared("s2");

        expect(other.answer.json.direct).not.toBe(answer.json.direct);
    });

    it("and nobody is told the key or an address who did not ask to go directly, nor by the card's own reads", async () => {
        const { answer, device, previewId, threadId } = await shared();

        await post(device, { op: "beat", places: PLACES, previewId, sessionId: "s1" });

        const told = JSON.stringify([await openDirect(threadId), await openDirect(threadId, false), await view(state.owner, threadId as string)]);

        expect(told).not.toContain(answer.json.direct as string);
        expect(told).not.toContain("192.168.1.4");
        // The key is worked out whenever it is needed, and never written down.
        expect(JSON.stringify(await session("s1"))).not.toContain(answer.json.direct as string);
        await expect(as(state.other).mutation(preview.openPreviewView as never, { direct: true, threadId } as never)).rejects.toThrow("not found");
    });

    it.each([
        ["an address on the internet", [{ address: "8.8.8.8", port: 40_000 }]],
        ["the viewer's own computer", [{ address: "127.0.0.1", port: 40_000 }]],
        ["the address cloud machines are configured from", [{ address: "169.254.169.254", port: 40_000 }]],
        ["just past a private range", [{ address: "172.32.0.1", port: 40_000 }]],
        ["an address written another way", [{ address: "010.0.0.1", port: 40_000 }]],
        ["a part of an address that is too large", [{ address: "10.0.0.256", port: 40_000 }]],
        ["an address on the internet, the longer kind", [{ address: "2a02::1", port: 40_000 }]],
        ["a name", [{ address: "host.example", port: 40_000 }]],
        ["more than an address", [{ address: "fd7a:115c::1]/x", port: 40_000 }]],
        ["a port of the system", [{ address: "10.0.0.1", port: 22 }]],
        ["a port that is none", [{ address: "10.0.0.1", port: "40000" }]],
        ["more places than a computer has", [...PLACES, ...PLACES, PLACES[0]]],
        ["no list", "10.0.0.1"],
        ["nothing in the list", [null]],
    ])("but a computer cannot say %s", async (_name, places) => {
        const { device, previewId } = await shared();

        await expect(post(device, { op: "beat", places, previewId, sessionId: "s1" })).resolves.toMatchObject({ status: 400 });
        await expect(previewOf("s1")).resolves.not.toHaveProperty("places");
    });
});
/* eslint-enable sonarjs/no-hardcoded-ip */

describe("who may look", () => {
    it("the owner, with a ticket the app posts to the share's own host", async () => {
        const { share, threadId } = await shared();

        await expect(view(state.owner, threadId as string)).resolves.toMatchObject({ port: 5173, seenAt: expect.any(Number) });
        // The name of the share is what a ticket is made for: nobody is told it before they have one.
        expect(JSON.stringify(await view(state.owner, threadId as string))).not.toContain(share);

        const { action: address, open: isOpen, ticket } = await open(state.owner, threadId as string);

        expect(isOpen).toBe(true);
        expect(address).toBe(`https://${share}.${DOMAIN}/__neore/enter`);
        await expect(readTicket(KEY, ticket, { kind: "viewer", share }, Date.now())).resolves.toMatchObject({ subject: caller.orders[0]?.body.owner });
    });

    it("nobody else: not another account, an admin acting as the owner, nor anyone once the chat is locked", async () => {
        const { threadId } = await shared();

        await expect(view(state.other, threadId as string)).resolves.toBeNull();
        await expect(open(state.other, threadId as string)).rejects.toThrow("not found");
        await expect(stop(state.other, threadId as string)).rejects.toThrow("not found");

        caller.impersonatedBy = "admin";
        await expect(view(state.owner, threadId as string)).resolves.toBeNull();
        await expect(open(state.owner, threadId as string)).rejects.toThrow("impersonating");
        await expect(stop(state.owner, threadId as string)).rejects.toThrow("impersonating");
        caller.impersonatedBy = undefined;

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        await expect(open(state.owner, threadId as string)).resolves.toEqual({ open: false });
        await expect(view(state.owner, threadId as string)).resolves.toBeNull();
    });

    it("and the owner can end it from any device", async () => {
        const { device, previewId, share, threadId } = await shared();

        await stop(state.owner, threadId as string);
        expect(fakes.jobs).toContainEqual({ args: { share }, ref: CLOSE_JOB });
        await expect(open(state.owner, threadId as string)).resolves.toEqual({ open: false });
        await expect(post(device, { op: "beat", previewId, sessionId: "s1" })).resolves.toMatchObject({ json: { continue: false } });
        // Twice is as good as once.
        await expect(stop(state.owner, threadId as string)).resolves.toBeNull();
    });
});
