/**
 * The ticket for the files view of a coding thread (`issueTicket`): the owner's alone, for an open session on one of their own computers
 * that reports protocol 8 with this folder's switch on, signed under its own domain with the device's secret, five minutes, ids and times
 * only. Each refusal is judged in the same mutation as the signing, and nothing of the thread, folder or device is logged but a count.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FILES_TICKET_LIFETIME_MS, MIN_FILES_PROTOCOL } from "../devices/lib/constants";
import { signedIn } from "../../test/signed-in";

const { impersonation, sessionFrom } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: null as string | null };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, isAdmin: false, userId: context.auth.userId }
                : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const devices = await import("../devices/functions");
const { signDevicePayload, verifyDevicePayload } = await import("../devices/lib/signing");
const { applyHostEvents } = await import("./ingest");
const { checkRateLimit } = await import("../lib/rate-limiter");
const files = await import("./files");

registerModule(registry, "acp_calls", await import("./calls"));
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore-private-folder" };
const NOT_FOUND = /not found/u;
const RUST_LIFETIME = /pub const FILES_TICKET_LIFETIME_MS: u64 = (\d+) \* 60 \* 1000;/u;
const byName = (a: string, b: string): number => a.localeCompare(b);

const as = (userId: string) => harness.withIdentity({ userId } as never);

const insertUser = async () =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

interface Device {
    deviceId: string;
    secret: string;
}

/** A paired computer whose signed manifest reports `protocol` and the folders whose files switch is on. */
const reportManifest = async (userId: string, device: Device, protocol: number | null, filesFolders: string[] | null, issuedAt = Date.now() + 1) => {
    const payload = JSON.stringify({
        acpOffers: [OFFER],
        deviceId: device.deviceId,
        issuedAt,
        kind: "manifest",
        ...(protocol !== null && { protocol }),
        ...(filesFolders !== null && { filesFolders }),
        tools: [],
        v: 1,
    });

    await as(userId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "manifest", payload) } as never,
    );
};

const pairedDevice = async (userId: string, protocol: number | null = MIN_FILES_PROTOCOL, filesFolders: string[] | null = ["f1"]): Promise<Device> => {
    const device = (await signedIn(harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop-of-the-owner", platform: "linux" } as never,
    )) as Device;

    await reportManifest(userId, device, protocol, filesFolders);

    return device;
};

const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;

const readySession = async (protocol: number | null = MIN_FILES_PROTOCOL, filesFolders: string[] | null = ["f1"]) => {
    const device = await pairedDevice(ownerId, protocol, filesFolders);
    const opened = await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [{ ...OFFER, kind: "session_open" }], sessionId: "host-s1" }),
    );

    return { device, threadId: opened.threadId as string };
};

const patchSession = async (threadId: string, fields: Row) =>
    await run(async (ctx) => {
        const session = await ctx.db.acpSessions.findFirst({ where: { threadId: threadId as never } });

        await ctx.db.patch("acpSessions", session?._id as never, fields);
    });

const ask = async (threadId: string, userId = ownerId) => (await as(userId).mutation(files.issueTicket as never, { threadId } as never)) as Row;

interface Ticket {
    deviceId: string;
    expiresAt: number;
    folderId: string;
    issuedAt: number;
    kind: string;
    nonce: string;
    sessionId: string;
    v: number;
    worktreeId?: string;
}

const ticketOf = (answer: Row): Ticket => JSON.parse(answer.payload as string) as Ticket;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("issueTicket", () => {
    it("signs a five-minute ticket under the files domain with the computer's own secret, naming the open session and its folder", async () => {
        const { device, threadId } = await readySession();
        const answer = await ask(threadId);

        expect(answer).toMatchObject({ issued: true });

        const ticket = ticketOf(answer);

        expect(ticket).toMatchObject({ deviceId: device.deviceId, folderId: "f1", kind: "files", sessionId: "host-s1", v: 1 });
        // The computer refuses a life longer than five minutes, and one that has lapsed.
        // The computer reads the times as unsigned integers and the ids as strings: a string or a fraction here would be refused there.
        expect(Number.isSafeInteger(ticket.issuedAt)).toBe(true);
        expect(Number.isSafeInteger(ticket.expiresAt)).toBe(true);
        expect([ticket.deviceId, ticket.folderId, ticket.kind, ticket.nonce, ticket.sessionId].every((field) => typeof field === "string")).toBe(true);
        expect(ticket.expiresAt - ticket.issuedAt).toBe(FILES_TICKET_LIFETIME_MS);
        expect(answer.expiresAt).toBe(ticket.expiresAt);
        expect(ticket.nonce.length).toBeGreaterThan(0);
        expect(ticket.nonce.length).toBeLessThanOrEqual(128);

        await expect(verifyDevicePayload(device.secret, "files", answer.payload, answer.signature)).resolves.toBe(true);

        // Another domain's signature is not a ticket, and a ticket is not another domain's.
        for (const domain of ["call", "manifest", "progress", "result", "turn", "upload", "worktree_state"] as const) {
            await expect(verifyDevicePayload(device.secret, domain, answer.payload, answer.signature)).resolves.toBe(false);
        }

        await expect(verifyDevicePayload("0".repeat(64), "files", answer.payload, answer.signature)).resolves.toBe(false);
    });

    it("carries ids and times only: no path, name, title, label or content, and not a key the computer's verifier does not read", async () => {
        const { threadId } = await readySession();
        const answer = await ask(threadId);

        expect(Object.keys(ticketOf(answer)).toSorted(byName)).toEqual(["deviceId", "expiresAt", "folderId", "issuedAt", "kind", "nonce", "sessionId", "v"]);

        // Nothing the person named: not the thread's title, the folder's label, the device's name or the agent's label.
        for (const text of ["neore-private-folder", "Laptop-of-the-owner", "Claude Code", "claude"]) {
            expect(answer.payload).not.toContain(text);
        }

        expect(Object.keys(answer).toSorted(byName)).toEqual(["expiresAt", "issued", "payload", "signature"]);
    });

    it("names the thread's worktree when its session holds one, and leaves the key out (never null) when it does not", async () => {
        const plain = await readySession();

        expect(Object.hasOwn(ticketOf(await ask(plain.threadId)), "worktreeId")).toBe(false);

        const inWorktree = await readySession();

        await patchSession(inWorktree.threadId, { worktreeId: "0a1b2c3d" });
        expect(ticketOf(await ask(inWorktree.threadId)).worktreeId).toBe("0a1b2c3d");
    });

    it("is a new ticket each time: its nonce is never reused", async () => {
        const { threadId } = await readySession();
        const first = ticketOf(await ask(threadId));
        const second = ticketOf(await ask(threadId));

        expect(second.nonce).not.toBe(first.nonce);
    });

    it("is the owner's alone: a stranger's thread id and a cloud thread are not found, and nothing is signed", async () => {
        const { threadId } = await readySession();
        const stranger = await insertUser();
        const plain = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Chat", userId: ownerId }));

        await expect(ask(threadId, stranger)).rejects.toThrow(NOT_FOUND);
        await expect(ask(plain)).rejects.toThrow(NOT_FOUND);
    });

    it("refuses a locked chat", async () => {
        const { threadId } = await readySession();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        await expect(ask(threadId)).rejects.toThrow("Unlock this chat");
    });

    it("refuses a session an admin is impersonating", async () => {
        const { threadId } = await readySession();

        impersonation.by = "admin-1";

        try {
            await expect(ask(threadId)).rejects.toThrow("Files cannot be viewed while impersonating");
        } finally {
            impersonation.by = null;
        }

        // The same session, back as the owner, is served: it was the impersonation that refused it.
        expect(await ask(threadId)).toMatchObject({ issued: true });
    });

    it("signs nothing for an ended session or one whose agent has not opened yet", async () => {
        const ended = await readySession();

        await patchSession(ended.threadId, { status: "ended" });
        await expect(ask(ended.threadId)).resolves.toEqual({ issued: false, reason: "ended" });

        const starting = await readySession();

        await patchSession(starting.threadId, { status: "starting" });
        await expect(ask(starting.threadId)).resolves.toEqual({ issued: false, reason: "starting" });
    });

    it("signs nothing for a machine paired by code, a server over SSH, an unpaired computer or one the owner no longer holds", async () => {
        for (const patch of [{ transport: "headless" }, { transport: "ssh" }, { viaDeviceId: "other" }, { encryptedSecret: "" }]) {
            const { device, threadId } = await readySession();

            await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, patch as never));
            await expect(ask(threadId)).resolves.toEqual({ issued: false, reason: "unpaired" });
        }

        const { device, threadId } = await readySession();
        const other = await insertUser();

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { userId: other }));
        await expect(ask(threadId)).resolves.toEqual({ issued: false, reason: "unpaired" });
    });

    it("signs nothing for a computer below protocol 8, or one that reports none: an older build has no ticket check", async () => {
        const older = await readySession(MIN_FILES_PROTOCOL - 1);

        await expect(ask(older.threadId)).resolves.toEqual({ issued: false, reason: "outdated" });

        const silent = await readySession(null);

        await expect(ask(silent.threadId)).resolves.toEqual({ issued: false, reason: "outdated" });
    });

    it("signs nothing while the folder's switch is off: not listed, listed for another folder, or no list at all", async () => {
        for (const folders of [[], ["f2"], null]) {
            const { threadId } = await readySession(MIN_FILES_PROTOCOL, folders);

            await expect(ask(threadId)).resolves.toEqual({ issued: false, reason: "switched_off" });
        }
    });

    it("follows the switch as the computer last reported it: a later manifest that turns it off, or stops reporting it, ends the tickets", async () => {
        const { device, threadId } = await readySession();

        expect(await ask(threadId)).toMatchObject({ issued: true });

        await reportManifest(ownerId, device, MIN_FILES_PROTOCOL, [], Date.now() + 10);
        await expect(ask(threadId)).resolves.toEqual({ issued: false, reason: "switched_off" });

        await reportManifest(ownerId, device, MIN_FILES_PROTOCOL, ["f1"], Date.now() + 20);
        expect(await ask(threadId)).toMatchObject({ issued: true });

        // A build that stops reporting the field is not still "on".
        await reportManifest(ownerId, device, MIN_FILES_PROTOCOL, null, Date.now() + 30);
        await expect(ask(threadId)).resolves.toEqual({ issued: false, reason: "switched_off" });
    });

    it("reads a malformed list in the manifest as every switch off, never on", async () => {
        const { device, threadId } = await readySession();
        const payload = JSON.stringify({
            acpOffers: [OFFER],
            deviceId: device.deviceId,
            filesFolders: ["f1", 7],
            issuedAt: Date.now() + 10,
            kind: "manifest",
            protocol: MIN_FILES_PROTOCOL,
            tools: [],
            v: 1,
        });

        await as(ownerId).mutation(
            devices.updateDeviceManifest as never,
            { deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "manifest", payload) } as never,
        );
        await expect(ask(threadId)).resolves.toEqual({ issued: false, reason: "switched_off" });
    });

    it("refuses a chat outside the projects its computer is limited to", async () => {
        const { device, threadId } = await readySession();

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { projectIds: ["other-project"] as never }));
        await expect(ask(threadId)).rejects.toThrow("not allowed in this project");
    });

    it("is limited to 30 a minute", async () => {
        const { threadId } = await readySession();

        for (let spent = 0; spent < 30; spent += 1) {
            await run(async (ctx) => await checkRateLimit(ctx, "hosts/files:free", { key: ownerId }));
        }

        await expect(ask(threadId)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    });

    it("logs a count and a status, never an id, a folder or a secret", async () => {
        const { device, threadId } = await readySession();
        const event = vi.fn();
        const ticket = await as(ownerId).run(async (ctx: any) => {
            ctx.log.event = event;

            return await ctx.runMutation(files.issueTicket as never, { threadId } as never);
        });

        expect(ticket).toMatchObject({ issued: true });
        expect(event).toHaveBeenCalledExactlyOnceWith("acp.issue_files_ticket", { count: 1, status: "issued" });

        const seen = JSON.stringify(event.mock.calls);

        for (const text of [threadId, device.deviceId, device.secret, "f1", "host-s1"]) {
            expect(seen).not.toContain(text);
        }
    });
});

describe("the ticket and the computer's verifier", () => {
    const SECRET = "0123456789abcdef".repeat(4);
    /** One whole ticket, as `verify_files_ticket` reads it; `envelope.rs` pins the same payload and signature, so a change on either side fails both suites. */
    const PAYLOAD =
        '{"v":1,"kind":"files","deviceId":"dev1","sessionId":"s1","folderId":"f1","worktreeId":"0a1b2c3d","issuedAt":1000,"expiresAt":301000,"nonce":"n1"}';
    const SIGNATURE = "a9bad8abfb00e8397d3e64bb35e60f94b1606151dd71da08197c40b5f116538a";

    it("signs the pinned ticket to the signature the computer pins", async () => {
        await expect(signDevicePayload(SECRET, "files", PAYLOAD)).resolves.toBe(SIGNATURE);
    });

    it("is five minutes in both places", () => {
        const rust = readFileSync(join(import.meta.dirname, "../../../packages/device-core/src/envelope.rs"), "utf8");
        const lifetime = RUST_LIFETIME.exec(rust);

        expect(Number(lifetime?.[1]) * 60_000).toBe(FILES_TICKET_LIFETIME_MS);
    });
});
