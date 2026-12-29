/**
 * `POST /hosts/service` (`service-http.ts`, `service.ts`) against the in-memory harness: a machine paired by code comes online, takes the calls
 * signed for it and answers them; what is forged, replayed, stale, of another device or kind, or sent after a revoke is one and the same 401.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionOf, signedIn } from "../../test/signed-in";

const { crossings, impersonation, sessionFrom, switched } = vi.hoisted(() => {
    // Set while a test acts as an admin impersonating the signed-in user.
    const state = { by: null as string | null };

    return {
        /** The kind of every function run on the owner's shard. */
        crossings: [] as string[],
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, isAdmin: false, userId: context.auth.userId }
                : null,
        switched: { on: true },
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

vi.mock("../env", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../env")>()),
        get HEADLESS_HOST_SERVICE() {
            return switched.on;
        },
    };
});

// As the shared harness crosses (`test/setup-harness.ts`), noting what kind of function each crossing runs.
vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: { kind: string }, args: unknown) => {
            crossings.push(reference.kind);

            return await inHarness(async (ctx) => await (reference.kind === "mutation" ? ctx.runMutation(reference, args) : ctx.runQuery(reference, args)));
        },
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
const functions = await import("./functions");
const internals = await import("./internal");
const { resetFloodGuard, resetOwnerCache } = await import("../acp/http");
const { isDeviceOnline } = await import("./lib/state");
const { signDevicePayload } = await import("./lib/signing");
const { DEVICE_CLAIM_WINDOW_MS, DEVICE_SIGNATURE_WINDOW_MS } = await import("./lib/constants");
const { hostServiceHttpAction } = await import("./service-http");

registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));
registerModule(registry, "devices_internal", internals);
registerModule(registry, "devices_service", await import("./service"));

const MINUTE_MS = 60_000;
const WHILE_IMPERSONATING = /while impersonating/u;
const TOOLS = [{ description: "Read a file", inputSchema: { properties: {}, type: "object" }, kind: "fs", name: "fs_read", readOnly: true }];

interface Machine {
    deviceId: string;
    secret: string;
}

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const inHarness = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;
const deviceRow = async (deviceId: string) => await inHarness(async (ctx) => await ctx.db.get("devices", deviceId));
const callRow = async (callId: string) => await inHarness(async (ctx) => await ctx.db.get("deviceCalls", callId));

const insertUser = async (): Promise<string> =>
    await inHarness(
        async (ctx) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    );

let codes = 0;

/** A machine paired by code, its tools offered in any chat (a new one starts with none). */
const pairMachine = async (userId: string): Promise<Machine> => {
    codes += 1;

    const approvedSessionId = await sessionOf(harness, userId);
    const machine = await inHarness<Machine>(
        async (ctx) =>
            await ctx.runMutation(internals.registerHeadlessDevice, {
                approvedSessionId,
                codeId: `code-${String(codes)}`,
                name: "build-box",
                platform: "linux",
                userId,
            }),
    );

    await as(userId).mutation(functions.setDeviceProjectScope as never, { deviceId: machine.deviceId, scope: { kind: "any" } } as never);

    return machine;
};

const insertThread = async (userId: string): Promise<string> =>
    await inHarness(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Build", userId }));

/** What a run started by the owner themselves says of itself. */
const OWN_TURN = { impersonated: false };

/** A call as a run asks for it: the owner's own turn, unless `fields` say otherwise. */
const askForCall = async (deviceId: string, threadId: string, fields: Record<string, unknown> = OWN_TURN) =>
    await inHarness<{ callId?: string; error?: string }>(
        async (ctx) =>
            await ctx.runMutation(internals.createDeviceCall, {
                deviceId,
                input: '{"path":"a.txt"}',
                taintedBy: [],
                threadId,
                toolName: "fs_read",
                userId: ownerId,
                ...fields,
            }),
    );

const createCall = async (deviceId: string, threadId: string): Promise<string> => {
    const created = await askForCall(deviceId, threadId);

    expect(created.error).toBeUndefined();

    return created.callId!;
};

const httpContext = () => {
    const runners = {
        runAction: async () => {
            throw new Error("no actions here");
        },
        runMutation: async (ref: never, args: never) => await inHarness(async (ctx) => await ctx.runMutation(ref, args)),
        runQuery: async (ref: never, args: never) => await inHarness(async (ctx) => await ctx.runQuery(ref, args)),
    };

    return { ...runners, auth: { getIdentity: async () => null, userId: null }, forShard: () => runners } as never;
};

interface Signed {
    payload: string;
    signature: string;
}

const signed = async (
    machine: Machine,
    kind: "call" | "manifest" | "progress" | "result" | "service" | "turn",
    fields: Record<string, unknown>,
): Promise<Signed> => {
    const payload = JSON.stringify({ deviceId: machine.deviceId, kind, v: 1, ...fields });

    return { payload, signature: await signDevicePayload(machine.secret, kind, payload) };
};

const nonce = (): string => crypto.randomUUID().replaceAll("-", "");

/** A request body as `neore-host` sends it. */
const bodyOf = async (machine: Machine, fields: Record<string, unknown>, inner?: Signed): Promise<Record<string, unknown>> => {
    return {
        ...(await signed(machine, "service", { issuedAt: Date.now(), nonce: nonce(), ...(inner && { inner: inner.signature }), ...fields })),
        ...(inner && { inner }),
    };
};

const post = async (body: unknown): Promise<{ json: any; status: number }> => {
    const response = await hostServiceHttpAction(
        httpContext(),
        new Request("https://backend.example.test/hosts/service", { body: JSON.stringify(body), method: "POST" }),
    );

    return { json: await response.json(), status: response.status };
};

const SYNC = { op: "sync", running: [] };
const manifestOf = async (machine: Machine, issuedAt = Date.now()): Promise<Signed> => await signed(machine, "manifest", { issuedAt, tools: TOOLS });
const syncOf = async (machine: Machine, fields: Record<string, unknown> = {}, inner?: Signed) =>
    await post(await bodyOf(machine, { ...SYNC, ...fields }, inner));
/** What a poll of the machine is answered. */
const syncJson = async (machine: Machine, fields: Record<string, unknown> = {}): Promise<any> => {
    const { json } = await syncOf(machine, fields);

    return json;
};
const answerTo = async (machine: Machine, fields: Record<string, unknown>, inner?: Signed): Promise<any> => {
    const { json } = await post(await bodyOf(machine, fields, inner));

    return json;
};
const statusOf = async (body: unknown): Promise<number> => {
    const { status } = await post(body);

    return status;
};
const callStatus = async (callId: string): Promise<string> => {
    const { status } = await callRow(callId);

    return status as string;
};
const lastSeen = async (deviceId: string): Promise<number> => {
    const { lastSeenAt } = await deviceRow(deviceId);

    return lastSeenAt as number;
};
const resultOf = async (machine: Machine, callId: string, fields: Record<string, unknown> = {}): Promise<Signed> =>
    await signed(machine, "result", { callId, decision: "rule", output: "file body", status: "completed", ...fields });

/** A machine that is online with its tools, and a chat of its owner. */
const onlineMachine = async (): Promise<Machine & { threadId: string }> => {
    const machine = await pairMachine(ownerId);
    const { json, status } = await syncOf(machine, {}, await manifestOf(machine));

    expect(status).toBe(200);
    expect(json.manifestStored).toBe(true);

    return { ...machine, threadId: await insertThread(ownerId) };
};

beforeEach(async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
    impersonation.by = null;
    switched.on = true;
    resetFloodGuard();
    resetOwnerCache();
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("a machine paired by code", () => {
    it("is offline until it asks, then online with the tools its manifest lists", async () => {
        const machine = await pairMachine(ownerId);

        expect(isDeviceOnline(await deviceRow(machine.deviceId), Date.now())).toBe(false);

        const { json, status } = await syncOf(machine, {}, await manifestOf(machine));

        expect(status).toBe(200);
        expect(json).toMatchObject({ calls: [], ended: [], manifestStored: true, pollMs: 5000 });

        const row = await deviceRow(machine.deviceId);

        expect(isDeviceOnline(row, Date.now())).toBe(true);
        expect(row.manifest.map((tool: { name: string }) => tool.name)).toEqual(["fs_read"]);
    });

    it("stays online by asking, and its row is not written on every poll", async () => {
        const machine = await onlineMachine();
        const { lastSeenAt } = await deviceRow(machine.deviceId);

        vi.advanceTimersByTime(5000);
        await syncOf(machine);
        expect(await lastSeen(machine.deviceId)).toBe(lastSeenAt);

        vi.advanceTimersByTime(30_000);
        await syncOf(machine);
        expect(await lastSeen(machine.deviceId)).toBe(Date.now());
    });

    it("keeps the stored manifest when an older one arrives, and says after which time to sign", async () => {
        const machine = await onlineMachine();
        const { manifestIssuedAt } = await deviceRow(machine.deviceId);
        const { json, status } = await syncOf(machine, {}, await manifestOf(machine, manifestIssuedAt - 1000));

        expect(status).toBe(200);
        expect(json).toMatchObject({ manifestIssuedAt, manifestStored: false });
    });

    it("takes a call once, reports it running and answers it", async () => {
        const { threadId, ...machine } = await onlineMachine();
        const callId = await createCall(machine.deviceId, threadId);
        const taken = await syncOf(machine);
        const row = await callRow(callId);

        expect(taken.json).toMatchObject({ calls: [{ again: false, callId, envelope: row.envelope, signature: row.signature }], pollMs: 2000 });
        expect(row.status).toBe("claimed");

        const progress = await signed(machine, "progress", { callId, issuedAt: Date.now(), phase: "running" });

        expect(await post(await bodyOf(machine, { callId, op: "progress" }, progress))).toEqual({ json: { accepted: true }, status: 200 });
        expect(await callRow(callId)).toMatchObject({ phase: "running" });

        expect(await syncJson(machine, { running: [callId] })).toMatchObject({ calls: [], ended: [] });

        const result = await resultOf(machine, callId);

        expect(await post(await bodyOf(machine, { callId, op: "result" }, result))).toEqual({ json: { accepted: true }, status: 200 });
        expect(await callRow(callId)).toMatchObject({ decision: "rule", output: "file body", status: "completed" });

        // The same result once more, in a request of its own: the finished call is not rewritten.
        expect(await post(await bodyOf(machine, { callId, op: "result" }, result))).toEqual({ json: { accepted: false }, status: 200 });
    });

    it("hands a call out again when the machine does not report it, marked as such", async () => {
        const { threadId, ...machine } = await onlineMachine();
        const callId = await createCall(machine.deviceId, threadId);

        expect(await syncJson(machine)).toMatchObject({ calls: [{ again: false, callId }] });
        expect(await syncJson(machine)).toMatchObject({ calls: [{ again: true, callId }] });

        vi.advanceTimersByTime(6 * MINUTE_MS);
        expect(await syncJson(machine)).toMatchObject({ calls: [] });
    });

    it("hands out nothing to a machine that is full, and nothing past the claim window", async () => {
        const { threadId, ...machine } = await onlineMachine();
        const first = await createCall(machine.deviceId, threadId);

        expect(await syncJson(machine, { running: ["a", "b", "c"] })).toMatchObject({ calls: [] });
        expect(await callStatus(first)).toBe("pending");

        vi.advanceTimersByTime(DEVICE_CLAIM_WINDOW_MS + 1);
        expect(await syncJson(machine)).toMatchObject({ calls: [] });
        expect(await callStatus(first)).toBe("pending");
    });

    it("is told which running call is over, so it can end it", async () => {
        const { threadId, ...machine } = await onlineMachine();
        const callId = await createCall(machine.deviceId, threadId);

        await syncOf(machine);
        await inHarness(async (ctx) => await ctx.runMutation(internals.expireDeviceCall, { callId, reason: "The run was stopped." }));

        expect(await syncJson(machine, { running: [callId, "not-a-call"] })).toMatchObject({ ended: [callId, "not-a-call"] });
    });

    it("gives a call back with a reason, which fails it at once", async () => {
        const { threadId, ...machine } = await onlineMachine();
        const callId = await createCall(machine.deviceId, threadId);

        // Not taken yet: there is nothing to give back.
        expect(await answerTo(machine, { callId, op: "release", reason: "no" })).toEqual({ accepted: false });

        await syncOf(machine);

        expect(await answerTo(machine, { callId, op: "release", reason: "the request has expired" })).toEqual({ accepted: true });
        expect(await callRow(callId)).toMatchObject({ error: "The device refused the request: the request has expired", status: "failed" });
    });
});

describe("a request that is not the machine's own", () => {
    /** The one refusal there is, whatever was wrong. */
    const refusal = () => {
        return { json: { error: "unauthorized", now: Date.now() }, status: 401 };
    };

    it("is refused alike for an unknown device, a revoked one, a foreign secret, another domain and a stale time", async () => {
        const machine = await onlineMachine();
        const revoked = await onlineMachine();

        await as(ownerId).mutation(functions.revokeDevice as never, { deviceId: revoked.deviceId } as never);

        expect(await post(await bodyOf({ deviceId: "nobody", secret: machine.secret }, SYNC))).toEqual(refusal());
        // Once while the route is still remembered in this isolate, and once after it was looked up again.
        expect(await post(await bodyOf(revoked, SYNC))).toEqual(refusal());
        resetOwnerCache();
        expect(await post(await bodyOf(revoked, SYNC))).toEqual(refusal());
        expect(await post(await bodyOf({ ...machine, secret: revoked.secret }, SYNC))).toEqual(refusal());
        expect(await post(await signed(machine, "turn", { ...SYNC, issuedAt: Date.now(), nonce: nonce() }))).toEqual(refusal());
        expect(await post(await bodyOf(machine, { ...SYNC, issuedAt: Date.now() - DEVICE_SIGNATURE_WINDOW_MS - 1 }))).toEqual(refusal());
        expect(await post(await bodyOf(machine, { ...SYNC, nonce: "short" }))).toEqual(refusal());
        expect(await post({ payload: "{}", signature: "x" })).toEqual(refusal());
    });

    it("is refused when it is replayed, and the replay takes no call", async () => {
        const { threadId, ...machine } = await onlineMachine();
        const body = await bodyOf(machine, SYNC);

        expect(await statusOf(body)).toBe(200);

        const callId = await createCall(machine.deviceId, threadId);

        expect(await post(body)).toEqual(refusal());
        expect(await callStatus(callId)).toBe("pending");
        // The other end of the window: still remembered.
        vi.advanceTimersByTime(DEVICE_SIGNATURE_WINDOW_MS - 1000);
        expect(await post(body)).toEqual(refusal());
    });

    it("is refused with an inner document other than the one it was signed with", async () => {
        const { threadId, ...machine } = await onlineMachine();
        const callId = await createCall(machine.deviceId, threadId);

        await syncOf(machine);

        const body = await bodyOf(machine, { callId, op: "result" }, await resultOf(machine, callId));

        expect(await post({ ...body, inner: await resultOf(machine, callId, { output: "another" }) })).toEqual(refusal());
        expect(await post({ payload: body.payload, signature: body.signature })).toEqual(refusal());
        expect(await callStatus(callId)).toBe("claimed");
    });

    it("is refused from a desktop, whose calls go through its page", async () => {
        const desktop = (await signedIn(harness, ownerId).mutation(
            functions.registerDevice as never,
            { name: "Laptop", platform: "linux" } as never,
        )) as Machine;

        expect(await post(await bodyOf(desktop, SYNC))).toEqual(refusal());
    });

    it("cannot answer another machine's call", async () => {
        const first = await onlineMachine();
        const second = await onlineMachine();
        const callId = await createCall(first.deviceId, first.threadId);

        await syncOf(first);

        expect(await syncJson(second)).toMatchObject({ calls: [] });
        expect(await answerTo(second, { callId, op: "result" }, await resultOf(second, callId))).toEqual({ accepted: false });
        expect(await answerTo(second, { callId, op: "release", reason: "x" })).toEqual({ accepted: false });
        expect(await callStatus(callId)).toBe("claimed");
    });
});

describe("who may use a machine nobody sits at", () => {
    const offeredTo = async (threadId: string, fields: Record<string, unknown>) => {
        const context = await inHarness<{ devices: { deviceId: string }[] } | null>(
            async (ctx) => await ctx.runQuery(internals.getDeviceToolContext, { now: Date.now(), threadId, userId: ownerId, ...fields }),
        );

        return context?.devices.map((device) => device.deviceId);
    };

    it("offers its tools to the owner's own turn only, and creates no call for another", async () => {
        const { threadId, ...machine } = await onlineMachine();

        expect(await offeredTo(threadId, OWN_TURN)).toEqual([machine.deviceId]);

        // An admin's or a browser extension's turn, and one that does not say whose it is.
        for (const fields of [{ impersonated: true }, {}]) {
            expect(await offeredTo(threadId, fields)).toEqual([]);
            expect(await askForCall(machine.deviceId, threadId, fields)).toEqual({ error: "ineligible" });
        }

        expect(await askForCall(machine.deviceId, threadId)).toMatchObject({ callId: expect.any(String) });
    });

    it("leaves a desktop as it was: its person decides on each call", async () => {
        const desktop = (await signedIn(harness, ownerId).mutation(
            functions.registerDevice as never,
            { name: "Laptop", platform: "linux" } as never,
        )) as Machine;
        const threadId = await insertThread(ownerId);

        await as(ownerId).mutation(functions.updateDeviceManifest as never, { deviceId: desktop.deviceId, ...(await manifestOf(desktop)) } as never);

        for (const fields of [{ impersonated: true }, {}]) {
            expect(await offeredTo(threadId, fields)).toEqual([desktop.deviceId]);
            expect(await askForCall(desktop.deviceId, threadId, fields)).toMatchObject({ callId: expect.any(String) });
        }
    });

    it("signs a taint into a call from a chat whose earlier rows are folded away or handed over", async () => {
        const { threadId, ...machine } = await onlineMachine();
        const taintOfNext = async () => {
            const { callId } = await askForCall(machine.deviceId, threadId);
            const { envelope } = await callRow(callId!);
            const { taintedBy } = JSON.parse(envelope) as { taintedBy: string[] };

            return taintedBy;
        };

        expect(await taintOfNext()).toEqual([]);

        // A summary that recorded nothing untrusted still lost who wrote what it folded.
        await inHarness(async (ctx) => {
            const coveredUpToMessageId = await ctx.db.insert("messages", {
                message: { content: "hi", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                threadId,
                tool: false,
                userId: ownerId,
            });

            await ctx.db.insert("threadContextSummaries", {
                coveredCount: 1,
                coveredUpToMessageId,
                createdAt: 1,
                summary: "notes",
                taintedBy: [],
                threadId,
                userId: ownerId,
            });
        });
        expect(await taintOfNext()).toEqual(["files"]);

        const handedOver = await insertThread(ownerId);

        await inHarness(async (ctx) => await ctx.db.patch("threads", handedOver, { hasHandoff: true }));

        const { callId } = await askForCall(machine.deviceId, handedOver);

        expect(await callRow(callId!)).toMatchObject({ taintedBy: ["files"] });
    });

    it("lets no admin acting as the owner say which chats may use it", async () => {
        const machine = await pairMachine(ownerId);

        impersonation.by = "admin-1";

        await expect(
            as(ownerId).mutation(
                functions.setDeviceProjectScope as never,
                { deviceId: machine.deviceId, scope: { kind: "projects", projectIds: [] } } as never,
            ),
        ).rejects.toThrow(WHILE_IMPERSONATING);

        const { projectIds } = await deviceRow(machine.deviceId);

        expect(projectIds).toBeUndefined();
    });
});

describe("the route's limits", () => {
    it("checks a signature in a query, so a forged request opens no write transaction", async () => {
        const machine = await onlineMachine();

        crossings.length = 0;

        for (const forged of [
            await bodyOf({ ...machine, secret: "f".repeat(64) }, SYNC),
            await bodyOf(machine, { ...SYNC, issuedAt: Date.now() - DEVICE_SIGNATURE_WINDOW_MS - 1 }),
        ]) {
            expect(await statusOf(forged)).toBe(401);
        }

        expect(crossings).toEqual(["query", "query"]);
        expect(await statusOf(await bodyOf(machine, SYNC))).toBe(200);
        expect(crossings).toContain("mutation");
    });

    it("answers 404 before it reads anything while the switch is off", async () => {
        const machine = await onlineMachine();
        const { lastSeenAt } = await deviceRow(machine.deviceId);

        switched.on = false;
        vi.advanceTimersByTime(MINUTE_MS);

        expect(await syncOf(machine)).toEqual({ json: { error: "not_available" }, status: 404 });
        expect(await lastSeen(machine.deviceId)).toBe(lastSeenAt);
    });

    it("refuses malformed operations and a result the machine did not sign as one", async () => {
        const { threadId, ...machine } = await onlineMachine();
        const callId = await createCall(machine.deviceId, threadId);

        await syncOf(machine);

        for (const fields of [
            { op: "nothing" },
            { op: "sync" },
            { ...SYNC, running: ["a", "b", "c", "d"] },
            { callId, op: "result" },
            { callId, op: "release" },
        ]) {
            expect(await statusOf(await bodyOf(machine, fields))).toBe(400);
        }

        // Signed by the machine, but as a progress report.
        const progress = await signed(machine, "progress", { callId, issuedAt: Date.now(), phase: "running" });

        expect(await statusOf(await bodyOf(machine, { callId, op: "result" }, progress))).toBe(400);
        expect(await callStatus(callId)).toBe("claimed");
    });

    it("limits a machine per minute, and a replay does not spend its budget", async () => {
        const machine = await onlineMachine();
        const body = await bodyOf(machine, SYNC);
        const statuses: number[] = [await statusOf(body)];

        for (let sent = 0; sent < 20; sent += 1) {
            expect(await statusOf(body)).toBe(401);
        }

        for (let sent = 0; sent < 180; sent += 1) {
            resetFloodGuard();
            statuses.push(await statusOf(await bodyOf(machine, SYNC)));
        }

        expect(statuses.slice(0, 150).every((status) => status === 200)).toBe(true);
        expect(statuses.at(-1)).toBe(429);
    });
});
