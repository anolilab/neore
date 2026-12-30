/**
 * The Diagnostics page on another device, against the in-memory harness: who may ask which computer, what is signed, that the answer reaches the one
 * who asked, and that no table holds any of it once it was read, or a minute later.
 */
import { lunoraTest } from "@lunora/testing";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { default: schema } = await import("../schema");
const functions = await import("./functions");
const usage = await import("./usage");
const gdpr = await import("./gdpr");
const { checkAcpCall } = await import("../acp/calls");
const { signDevicePayload } = await import("./lib/signing");
const { MIN_USAGE_PROTOCOL, USAGE_ANSWER_KEPT_MS } = await import("./lib/constants");

const LUNORA = join(dirname(fileURLToPath(import.meta.url)), "..");
const STRANGER = "stranger";
/** A name no table may hold. */
const PROGRAM = "chrome-headless-shell";
const ANSWER = JSON.stringify({ kind: "now", sessions: [{ id: "s-1", programs: [{ name: PROGRAM }] }] });

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;
let issued = 0;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const pair = async (protocol: null | number = MIN_USAGE_PROTOCOL) => {
    const { deviceId, secret } = (await signedIn(harness, ownerId).mutation(
        functions.registerDevice as never,
        { name: "Laptop", platform: "macos" } as never,
    )) as { deviceId: string; secret: string };

    issued += 1;

    const payload = JSON.stringify({
        deviceId,
        issuedAt: Date.now() + issued,
        kind: "manifest",
        tools: [],
        v: 1,
        ...(protocol !== null && { protocol }),
    });

    await as(ownerId).mutation(
        functions.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );

    return { deviceId, secret };
};

const ask = async (deviceId: string, view = "now", userId = ownerId) => {
    const { callId } = (await as(userId).mutation(usage.askUsage as never, { deviceId, view } as never)) as { callId: string };

    return callId;
};
const stop = async (deviceId: string, request: { force: boolean; sessionId?: string }, userId = ownerId) => {
    const { callId } = (await as(userId).mutation(usage.stopUsage as never, { deviceId, ...request } as never)) as { callId: string };

    return callId;
};
const read = async (callId: string, userId = ownerId) => await as(userId).query(usage.getUsageAnswer as never, { callId } as never);
const drop = async (callId: string, userId = ownerId) => await as(userId).mutation(usage.dropUsageAnswer as never, { callId } as never);

/** The computer's signed answer to a call it took. */
const answer = async (deviceId: string, secret: string, callId: string, result: { error?: string; output?: string }) => {
    await as(ownerId).mutation(functions.claimDeviceCall as never, { callId, claimId: "w1", deviceId } as never);

    const payload = JSON.stringify({ callId, deviceId, kind: "result", status: result.error === undefined ? "completed" : "failed", v: 1, ...result });

    return await as(ownerId).mutation(
        functions.completeDeviceCall as never,
        { callId, claimId: "w1", deviceId, payload, signature: await signDevicePayload(secret, "result", payload) } as never,
    );
};

/** The tables that hold `text` anywhere in a row. */
const tablesHolding = async (text: string): Promise<string[]> =>
    (await harness.run(async (ctx: any) => {
        const found: string[] = [];

        for (const table of Object.keys((schema as unknown as { tables: Record<string, unknown> }).tables)) {
            const { page } = await ctx.db[table].findMany({ limit: 200 });

            if (JSON.stringify(page).includes(text)) {
                found.push(table);
            }
        }

        return found;
    })) as string[];

const callRow = async (callId: string) =>
    (await harness.run(async (ctx: any) => await ctx.db.deviceCalls.findFirst({ where: { _id: callId } }))) as Record<string, unknown> | null;

beforeEach(async () => {
    harness = lunoraTest(schema as never, { functions: { "devices/usage:dropLeftAnswer": usage.dropLeftAnswer } } as never);
    ownerId = (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;
});

afterEach(() => {
    impersonation.by = null;
    harness.close();
});

describe("askUsage and stopUsage", () => {
    it("sign a view, or a session and never a process, and name no chat", async () => {
        const { deviceId } = await pair();

        await ask(deviceId, "week");
        await stop(deviceId, { force: false, sessionId: "s-1" });
        await stop(deviceId, { force: true });

        const calls = (await as(ownerId).query(functions.listPendingDeviceCalls as never, { deviceId } as never)) as { envelope: string }[];
        const envelopes = calls.map(({ envelope }) => JSON.parse(envelope) as Record<string, unknown>);

        expect(envelopes.map(({ input, tool }) => [tool, input])).toStrictEqual([
            ["acp_usage_read", { view: "week" }],
            ["acp_usage_stop", { force: false, sessionId: "s-1" }],
            ["acp_usage_stop", { force: true }],
        ]);

        for (const envelope of envelopes) {
            expect(envelope).not.toHaveProperty("threadId");
            expect(envelope).toMatchObject({ taintedBy: [], threadTitle: "" });
        }

        // A process is no session, and there is no field for one.
        await expect(as(ownerId).mutation(usage.stopUsage as never, { deviceId, force: true, sessionId: 4711 } as never)).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
        });
        await expect(ask(deviceId, "year")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    });

    it("are for the owner's own desktop, never for somebody acting as them", async () => {
        const { deviceId } = await pair();

        for (const call of [
            async (userId?: string) => await ask(deviceId, "now", userId),
            async (userId?: string) => await stop(deviceId, { force: false }, userId),
        ]) {
            await expect(call(STRANGER)).rejects.toMatchObject({ code: "NOT_FOUND" });

            impersonation.by = "admin";
            await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
            impersonation.by = null;

            for (const fields of [{ transport: "headless" }, { transport: "ssh", viaDeviceId: deviceId }]) {
                await harness.run(async (ctx: any) => await ctx.db.patch("devices", deviceId, fields));
                await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
                await harness.run(async (ctx: any) => await ctx.db.patch("devices", deviceId, { transport: null, viaDeviceId: null }));
            }
        }

        await expect(tablesHolding("acp_usage")).resolves.toStrictEqual([]);
    });

    it("tell an older app to update and a computer that is away from one that is there", async () => {
        for (const protocol of [MIN_USAGE_PROTOCOL - 1, null]) {
            const older = await pair(protocol);

            await expect(ask(older.deviceId)).rejects.toMatchObject({ data: { code: "DEVICE_OUTDATED" } });
            await expect(stop(older.deviceId, { force: false })).rejects.toMatchObject({ data: { code: "DEVICE_OUTDATED" } });
        }

        const { deviceId } = await pair();

        await harness.run(async (ctx: any) => await ctx.db.patch("devices", deviceId, { lastSeenAt: 1 }));
        await expect(ask(deviceId)).rejects.toMatchObject({ data: { code: "DEVICE_OFFLINE" } });
    });

    it("hold no more questions than a phone and a browser ask, and let a stop through beside them", async () => {
        const { deviceId } = await pair();

        for (let asked = 0; asked < 4; asked += 1) {
            await ask(deviceId);
        }

        await expect(ask(deviceId)).rejects.toMatchObject({ data: { code: "DEVICE_BUSY" } });
        await expect(stop(deviceId, { force: false })).resolves.toEqual(expect.any(String));
    });
});

describe("an answer", () => {
    it("is for the one who asked, and gone from every table once it was read", async () => {
        const { deviceId, secret } = await pair();
        const callId = await ask(deviceId);

        await expect(read(callId)).resolves.toBeNull();
        await expect(answer(deviceId, secret, callId, { output: ANSWER })).resolves.toStrictEqual({ accepted: true });

        // The only place it is in.
        await expect(tablesHolding(PROGRAM)).resolves.toStrictEqual(["deviceUsageAnswers"]);
        await expect(read(callId, STRANGER)).resolves.toBeNull();

        impersonation.by = "admin";
        await expect(read(callId)).rejects.toMatchObject({ code: "FORBIDDEN" });
        impersonation.by = null;

        await drop(callId, STRANGER);
        await expect(read(callId)).resolves.toStrictEqual({ answer: ANSWER });

        await drop(callId);
        await expect(read(callId)).resolves.toBeNull();
        await expect(tablesHolding(PROGRAM)).resolves.toStrictEqual([]);
        // The list of calls would hold little else after an hour.
        await expect(callRow(callId)).resolves.toBeNull();
    });

    it("that nobody read is in no table a minute later", async () => {
        const { deviceId, secret } = await pair();
        const callId = await ask(deviceId);

        await answer(deviceId, secret, callId, { output: ANSWER });

        const job = harness.scheduler.list().find(({ functionPath }) => functionPath?.includes("dropLeftAnswer") === true);

        expect(job).toMatchObject({ args: { answerId: expect.any(String) } });
        expect(Number(job?.scheduledFor) - Date.now()).toBeLessThanOrEqual(USAGE_ANSWER_KEPT_MS);
        expect(USAGE_ANSWER_KEPT_MS).toBeLessThanOrEqual(60_000);

        await harness.run(async (ctx: any) => await ctx.runMutation(usage.dropLeftAnswer, job?.args));
        await expect(tablesHolding(PROGRAM)).resolves.toStrictEqual([]);
        // An answer that was read already leaves the job nothing to do.
        await harness.run(async (ctx: any) => await ctx.runMutation(usage.dropLeftAnswer, job?.args));
    });

    it("is in no change log, which would hold a deleted row: the Worker does not turn one on", () => {
        expect(readFileSync(join(LUNORA, "../src/server.ts"), "utf8")).not.toContain(".cdc(");
    });

    it("to a stop leaves the call in the person's list, without what it said", async () => {
        const { deviceId, secret } = await pair();
        const callId = await stop(deviceId, { force: true, sessionId: "s-1" });
        const said = JSON.stringify({ kind: "stop", outcome: "ended" });

        await answer(deviceId, secret, callId, { output: said });

        await expect(read(callId)).resolves.toStrictEqual({ answer: said });

        const row = await callRow(callId);

        expect(row).toMatchObject({ envelope: "", input: "", status: "completed", toolName: "acp_usage_stop" });
        expect(row?.output).toBeUndefined();
    });

    it("that never comes says so, whether the computer refused or was not reached", async () => {
        const { deviceId, secret } = await pair();
        const refused = await ask(deviceId);

        await answer(deviceId, secret, refused, { error: "refused: failed" });
        await expect(read(refused)).resolves.toStrictEqual({ problem: "refused" });

        const lost = await ask(deviceId);

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("deviceCalls", lost, { deadline: Date.now() - 1 });
            await ctx.runMutation(checkAcpCall, { callId: lost });
        });
        await expect(read(lost)).resolves.toStrictEqual({ problem: "unreachable" });
        await expect(callRow(lost)).resolves.toBeNull();
    });

    it("goes with the computer and with the account, and is in no export", async () => {
        const { deviceId, secret } = await pair();
        const waiting = async (id: string, key: string) => {
            await answer(id, key, await ask(id), { output: ANSWER });
        };

        await waiting(deviceId, secret);

        const exported = await harness.run(async (ctx: any) => await ctx.runQuery(gdpr.collectDevicesForExport, { userId: ownerId }));

        expect(JSON.stringify(exported)).not.toContain(PROGRAM);

        await as(ownerId).mutation(functions.revokeDevice as never, { deviceId } as never);
        await expect(tablesHolding(PROGRAM)).resolves.toStrictEqual([]);

        const second = await pair();

        await waiting(second.deviceId, second.secret);
        await harness.run(async (ctx: any) => await ctx.runMutation(gdpr.deleteUserDevices, { userId: ownerId }));
        await expect(tablesHolding(PROGRAM)).resolves.toStrictEqual([]);
    });
});
