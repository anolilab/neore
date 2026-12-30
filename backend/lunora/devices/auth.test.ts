/**
 * Signing a coding agent in from another device, against the in-memory harness: who may ask, what is refused before a call is signed, what a signed
 * answer changes, and that no link, words or login is left behind once an attempt ends (or in the call, the export, or a stale answer).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedIn } from "../../test/signed-in";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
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
const auth = await import("./auth");
const gdpr = await import("./gdpr");
const { signDevicePayload } = await import("./lib/signing");
const { AGENT_SIGN_IN_DEADLINE_MS, MIN_AUTH_PROTOCOL, MIN_CHECKPOINT_PROTOCOL } = await import("./lib/constants");
const { createAcpCall } = await import("./lib/acp-call");

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let ownerId: string;

const STRANGER = "stranger";
const NOT_FOUND = /not found/iu;
const AGENT = "codex";
const LINK = "https://login.example.com/device?state=s3cret";
const WORDS = "Open the page and enter this code: ABCD-1234";

const as = (userId: string) => harness.withIdentity({ userId } as never);

const insertUser = async () =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

const OFFER = { agentKey: AGENT, agentLabel: "Codex", folderId: "f1", folderLabel: "neore" };
const METHODS = [
    { id: "chat-gpt-device-code", kind: "agent", name: "ChatGPT device code", remote: true },
    { id: "chat-gpt", kind: "agent", name: "ChatGPT", remote: false },
    { id: "login", kind: "terminal", name: "Login command", remote: false },
];

let issued = 0;

/** The computer's signed manifest, newer each time. */
const report = async (deviceId: string, secret: string, extra: Record<string, unknown> = {}) => {
    issued += 1;

    const payload = JSON.stringify({
        acpOffers: [OFFER],
        acpSignIn: true,
        deviceId,
        issuedAt: Date.now() + issued,
        kind: "manifest",
        protocol: MIN_AUTH_PROTOCOL,
        tools: [],
        v: 1,
        ...extra,
    });

    await as(ownerId).mutation(
        functions.updateDeviceManifest as never,
        { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) } as never,
    );
};

const pair = async (extra: Record<string, unknown> = {}) => {
    const { deviceId, secret } = (await signedIn(harness, ownerId).mutation(
        functions.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as {
        deviceId: string;
        secret: string;
    };

    await report(deviceId, secret, extra);

    return { deviceId, secret };
};

const claim = async (deviceId: string, callId: string, claimId = "w1") =>
    await as(ownerId).mutation(functions.claimDeviceCall as never, { callId, claimId, deviceId } as never);

/** The computer's signed answer: claimed, then completed with `output` (or a refusal when `error` is given). */
const answer = async (deviceId: string, secret: string, callId: string, output: unknown, error?: string) => {
    await claim(deviceId, callId);

    const payload = JSON.stringify({
        callId,
        deviceId,
        kind: "result",
        v: 1,
        ...(error === undefined
            ? { decision: "once", output: typeof output === "string" ? output : JSON.stringify(output), status: "completed" }
            : { decision: "denied", error, status: "failed" }),
    });

    await as(ownerId).mutation(
        functions.completeDeviceCall as never,
        { callId, claimId: "w1", deviceId, payload, signature: await signDevicePayload(secret, "result", payload) } as never,
    );
};

const status = (state: string, methods: unknown[] = METHODS) => {
    return { canSignOut: true, kind: "status", methods, state };
};
const attempt = (fields: Record<string, unknown> = {}) => {
    return { attemptId: "att1", kind: "attempt", methodName: "ChatGPT device code", revision: 2, state: "waiting", ...fields };
};
const waiting = (fields: Record<string, unknown> = {}) => attempt({ link: LINK, message: WORDS, ...fields });

const readCall = async (callId: string) => (await harness.run(async (ctx: any) => await ctx.db.get("deviceCalls", callId))) as Record<string, unknown>;
const rows = async () =>
    (await harness.run(async (ctx: any) => {
        const found = await ctx.db.agentSignIns.findMany({ limit: 50 });

        return found.page;
    })) as Record<string, unknown>[];

const newestRow = async (): Promise<Record<string, unknown> | undefined> => {
    const all = await rows();

    return all.toSorted((left, right) => Number(right._creationTime) - Number(left._creationTime))[0];
};
const firstOf = async (deviceId: string, list: "agents" | "attempts") => {
    const state = await view(deviceId);

    return state?.[list][0];
};
const stateOfAgent = async (deviceId: string): Promise<string | undefined> => {
    const agent = await firstOf(deviceId, "agents");

    return agent?.state as string | undefined;
};
const view = async (deviceId: string) =>
    (await as(ownerId).query(auth.getAgentAuth as never, { deviceId } as never)) as {
        agents: { agentKey: string; methods: unknown[]; problem?: string; state?: string }[];
        attempts: Record<string, unknown>[];
        remoteAllowed?: boolean;
        updateRequired: boolean;
    } | null;

/** A paired computer whose agent has been asked once: its methods are known. */
const checked = async (state = "signed_out") => {
    const { deviceId, secret } = await pair();
    const { callId } = (await as(ownerId).mutation(auth.checkAgentAuth as never, { agentKey: AGENT, deviceId } as never)) as { callId: string };

    await answer(deviceId, secret, callId, status(state));

    return { deviceId, secret };
};

const start = async (deviceId: string, methodId = "chat-gpt-device-code") =>
    (await as(ownerId).mutation(auth.startAgentSignIn as never, { agentKey: AGENT, deviceId, methodId } as never)) as { callId: string };

/** The backend's own next wait of the newest sign-in row, as the scheduler would run it (the harness does not dispatch scheduled jobs). */
const runChain = async (): Promise<void> => {
    const row = await newestRow();
    const rowId = row?._id;

    await harness.run(async (ctx: any) => await ctx.runMutation(auth.chainAgentSignInWait, { rowId }));
};

/** Sets fields of the newest sign-in row, as a clock that moved would have. */
const patchRow = async (fields: Record<string, unknown>): Promise<void> => {
    const row = await newestRow();
    const rowId = row?._id;

    await harness.run(async (ctx: any) => {
        await ctx.db.patch("agentSignIns", rowId, fields);
    });
};

const toolCalls = async (toolName: string) =>
    (await harness.run(async (ctx: any) => {
        const found = await ctx.db.deviceCalls.findMany({ limit: 50, where: { toolName } });

        return found.page;
    })) as Record<string, unknown>[];

/** The newest sign-in call of the tool that is still waiting to be claimed. */
const lastPending = async (toolName: string): Promise<{ _id: string }> => {
    const calls = await toolCalls(toolName);

    return calls.findLast((call) => call.status === "pending") as { _id: string };
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("who may ask, and what is refused before a call is signed", () => {
    it("refuses a stranger on every procedure, and reads nothing for them", async () => {
        const { deviceId } = await checked();
        const stranger = as(STRANGER);

        await expect(stranger.query(auth.getAgentAuth as never, { deviceId } as never)).resolves.toBeNull();

        for (const [procedure, args] of [
            [auth.checkAgentAuth, { agentKey: AGENT, deviceId }],
            [auth.startAgentSignIn, { agentKey: AGENT, deviceId, methodId: "chat-gpt-device-code" }],
            [auth.cancelAgentSignIn, { agentKey: AGENT, deviceId }],
            [auth.signOutAgent, { agentKey: AGENT, deviceId }],
        ] as const) {
            await expect(stranger.mutation(procedure as never, args as never)).rejects.toThrow(NOT_FOUND);
        }

        expect(await toolCalls("acp_auth_start")).toHaveLength(0);
    });

    it("refuses while the computer's switch is off or unreported, for an agent it does not offer, and for an app that cannot answer", async () => {
        const off = await pair({ acpSignIn: false });
        const unreported = await pair({ acpSignIn: undefined });
        const old = await pair({ protocol: MIN_CHECKPOINT_PROTOCOL });
        const ask = async (deviceId: string, agentKey = AGENT) => await as(ownerId).mutation(auth.checkAgentAuth as never, { agentKey, deviceId } as never);

        await expect(ask(off.deviceId)).rejects.toMatchObject({ data: { code: "SIGN_IN_OFF" } });
        await expect(ask(unreported.deviceId)).rejects.toMatchObject({ data: { code: "SIGN_IN_OFF" } });
        await expect(ask(old.deviceId)).rejects.toMatchObject({ data: { code: "DEVICE_OUTDATED" } });

        const { deviceId } = await pair();

        await expect(ask(deviceId, "gemini")).rejects.toThrow(NOT_FOUND);
        expect(await toolCalls("acp_auth_status")).toHaveLength(0);
    });

    it("starts only a method the computer itself marked as startable from another device, after the agent was checked", async () => {
        const fresh = await pair();

        await expect(start(fresh.deviceId)).rejects.toMatchObject({ data: { code: "AGENT_UNCHECKED" } });

        const { deviceId } = await checked();

        for (const methodId of ["chat-gpt", "login", "unknown"]) {
            await expect(start(deviceId, methodId)).rejects.toMatchObject({ data: { code: "METHOD_NOT_REMOTE" } });
        }

        expect(await toolCalls("acp_auth_start")).toHaveLength(0);
        await expect(start(deviceId)).resolves.toMatchObject({ callId: expect.any(String) });
    });

    it("lets no second sign-in start on a computer while one runs, whichever agent", async () => {
        const { deviceId } = await checked();

        await start(deviceId);
        await expect(start(deviceId)).rejects.toMatchObject({ data: { code: "SIGN_IN_RUNNING" } });
    });

    it("keeps one row per agent: a start removes the earlier, ended attempts, however many there are", async () => {
        const { deviceId, secret } = await checked();

        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 25; index += 1) {
                await ctx.db.insert("agentSignIns", {
                    agentKey: AGENT,
                    attemptId: `old${String(index)}`,
                    callId: (await ctx.db.insert("deviceCalls", {
                        createdAt: 0,
                        deadline: 1,
                        deviceId,
                        deviceName: "Laptop",
                        envelope: "",
                        input: "",
                        signature: "",
                        status: "completed",
                        taintedBy: [],
                        toolName: "acp_auth_start",
                        userId: ownerId,
                    })) as string,
                    deadline: 1,
                    deviceId,
                    error: "timed_out",
                    methodName: "ChatGPT device code",
                    revision: 1,
                    startedAt: 1,
                    state: "failed",
                    updatedAt: 1,
                    userId: ownerId,
                });
            }
        });

        const { callId } = await start(deviceId);

        expect(await rows()).toStrictEqual([expect.objectContaining({ attemptId: "", state: "starting" })]);
        await answer(deviceId, secret, callId, waiting());
        expect(await rows()).toStrictEqual([expect.objectContaining({ attemptId: "att1", link: LINK, state: "waiting" })]);
    });

    it("finds a running sign-in among many ended ones, whatever their number", async () => {
        const { deviceId } = await checked();

        await harness.run(async (ctx: any) => {
            const callId = (await ctx.db.insert("deviceCalls", {
                createdAt: 0,
                deadline: 1,
                deviceId,
                deviceName: "Laptop",
                envelope: "",
                input: "",
                signature: "",
                status: "completed",
                taintedBy: [],
                toolName: "acp_auth_start",
                userId: ownerId,
            })) as string;
            const base = { attemptId: "x", callId, deadline: 1, deviceId, methodName: "Device", revision: 1, startedAt: 1, updatedAt: 1, userId: ownerId };

            for (let index = 0; index < 60; index += 1) {
                await ctx.db.insert("agentSignIns", { ...base, agentKey: `ended${String(index)}`, state: "failed" });
            }

            await ctx.db.insert("agentSignIns", { ...base, agentKey: "other-agent", deadline: Date.now() + 60_000, state: "waiting" });
        });
        await expect(start(deviceId)).rejects.toMatchObject({ data: { code: "SIGN_IN_RUNNING" } });
    });

    it("keeps asking for the next wait while the budget is full, until the attempt's deadline ends it", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, waiting());

        // Two Checks fill the budget: the wait cannot be made yet, which says nothing about the computer.
        await as(ownerId).mutation(auth.checkAgentAuth as never, { agentKey: AGENT, deviceId } as never);
        await as(ownerId).mutation(auth.checkAgentAuth as never, { agentKey: AGENT, deviceId } as never);

        const retries = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("chainAgentSignInWait") === true).length;
        const before = retries();

        for (let round = 0; round < 12; round += 1) {
            await runChain();
        }

        expect(await newestRow()).toMatchObject({ link: LINK, state: "waiting" });
        expect(retries()).toBe(before + 12);

        await patchRow({ deadline: Date.now() - 1 });
        await runChain();
        expect(await newestRow()).toMatchObject({ error: "timed_out", state: "failed" });
    });

    it("keeps a sign-out over a Check asked in the same millisecond, whichever completes last", async () => {
        const { deviceId, secret } = await pair();
        const ask = async () =>
            ((await as(ownerId).mutation(auth.checkAgentAuth as never, { agentKey: AGENT, deviceId } as never)) as { callId: string }).callId;
        const signOut = async () =>
            ((await as(ownerId).mutation(auth.signOutAgent as never, { agentKey: AGENT, deviceId } as never)) as { callId: string }).callId;
        const sameInstant = async (at: number, ...ids: string[]) => {
            await harness.run(async (ctx: any) => {
                for (const id of ids) {
                    await ctx.db.patch("deviceCalls", id, { createdAt: at });
                }
            });
        };

        // The Check completes last.
        const check = await ask();
        const out = await signOut();

        await sameInstant(Date.now() - 1000, check, out);
        await answer(deviceId, secret, out, status("signed_out"));
        await answer(deviceId, secret, check, status("signed_in"));
        expect(await stateOfAgent(deviceId)).toBe("signed_out");

        // The Check completes first.
        const again = await ask();
        const outAgain = await signOut();

        await sameInstant(Date.now() - 500, again, outAgain);
        await answer(deviceId, secret, again, status("signed_in"));
        expect(await stateOfAgent(deviceId)).toBe("signed_in");
        await answer(deviceId, secret, outAgain, status("signed_out"));
        expect(await stateOfAgent(deviceId)).toBe("signed_out");
    });

    it("keeps the newest answer about an account when an older Check completes after it", async () => {
        const { deviceId, secret } = await pair();
        const ask = async () =>
            ((await as(ownerId).mutation(auth.checkAgentAuth as never, { agentKey: AGENT, deviceId } as never)) as { callId: string }).callId;
        const older = await ask();
        const newer = await ask();

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("deviceCalls", older, { createdAt: Date.now() - 5000 });
        });
        await answer(deviceId, secret, newer, status("signed_out"));
        await answer(deviceId, secret, older, status("signed_in"));
        const afterOlder = await firstOf(deviceId, "agents");

        expect(afterOlder?.state).toBe("signed_out");

        // A failure of the older call does not replace it either.
        const failing = await ask();

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("deviceCalls", failing, { createdAt: Date.now() - 9000 });
        });
        await answer(deviceId, secret, failing, "", "refused: sign_in_off");
        expect(await firstOf(deviceId, "agents")).toMatchObject({ state: "signed_out" });
        expect(await firstOf(deviceId, "agents")).not.toHaveProperty("problem");
    });

    it("applies the answers of an attempt the computer kept running under its id after the backend ended it and a second start took it back", async () => {
        const { deviceId, secret } = await checked();
        const first = await start(deviceId);

        await answer(deviceId, secret, first.callId, waiting());
        // The backend ended the first attempt (the computer did not answer a wait), while the computer kept it running.
        await runChain();
        await patchRow({ error: "unreachable", link: null, message: null, state: "failed" });

        const second = await start(deviceId);

        await answer(deviceId, secret, second.callId, waiting({ revision: 3 }));
        await runChain();

        const open = await lastPending("acp_auth_step");

        await answer(deviceId, secret, open._id, attempt({ revision: 4, state: "signed_in" }));

        const all = await rows();
        const states = all.map((row) => String(row.state)).toSorted((left, right) => left.localeCompare(right));

        // The first row went with the second start: the answers have one row to find.
        expect(states).toStrictEqual(["signed_in"]);
        expect(JSON.stringify(await rows())).not.toContain("s3cret");
    });
});

describe("a sign-in call", () => {
    it("belongs to no chat, names an agent and a method and nothing else, and has a budget of its own", async () => {
        const { deviceId } = await checked();
        const { callId } = await start(deviceId);
        const call = await readCall(callId);

        expect(call).toMatchObject({ status: "pending", toolName: "acp_auth_start" });
        expect(call).not.toHaveProperty("threadId");
        expect(JSON.parse(call.input as string)).toStrictEqual({ agentKey: AGENT, methodId: "chat-gpt-device-code" });
        expect(JSON.parse(call.envelope as string)).toMatchObject({ threadTitle: "", tool: "acp_auth_start" });
        expect(JSON.parse(call.envelope as string)).not.toHaveProperty("threadId");

        // Two sign-in calls are open (the status check answered): a second fills the budget, a third is refused, a send still goes through.
        await as(ownerId).mutation(auth.signOutAgent as never, { agentKey: AGENT, deviceId } as never);
        await expect(as(ownerId).mutation(auth.signOutAgent as never, { agentKey: AGENT, deviceId } as never)).rejects.toMatchObject({
            data: { code: "DEVICE_BUSY" },
        });

        const thread = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Build", userId: ownerId }))) as string;
        const send = await harness.run(
            async (ctx: any) =>
                await createAcpCall(
                    ctx,
                    {
                        deviceId: deviceId as never,
                        input: { sessionId: "s1", text: "hi", turnId: "t1" },
                        kind: "acp_send",
                        origin: undefined,
                        threadId: thread as never,
                        userId: ownerId,
                    },
                    Date.now(),
                ),
        );

        expect(send).toMatchObject({ callId: expect.any(String) });
    });

    it("is refused when it names no thread unless it is a sign-in call", async () => {
        const { deviceId } = await checked();
        const result = await harness.run(
            async (ctx: any) =>
                await createAcpCall(
                    ctx,
                    { deviceId: deviceId as never, input: { sessionId: "s1", text: "hi", turnId: "t1" }, kind: "acp_send", origin: undefined, userId: ownerId },
                    Date.now(),
                ),
        );

        expect(result).toStrictEqual({ error: "ineligible" });
    });
});

describe("an answer", () => {
    it("records what the agent said about its account and how it can sign in, and keeps nothing in the call", async () => {
        const { deviceId, secret } = await pair();
        const { callId } = (await as(ownerId).mutation(auth.checkAgentAuth as never, { agentKey: AGENT, deviceId } as never)) as { callId: string };

        await answer(deviceId, secret, callId, status("signed_out"));

        const state = await view(deviceId);

        expect(state?.agents).toStrictEqual([
            { agentKey: AGENT, agentLabel: "Codex", canSignOut: true, checkedAt: expect.any(Number), methods: METHODS, state: "signed_out" },
        ]);
        expect(state).toMatchObject({ remoteAllowed: true, updateRequired: false });
        expect(await readCall(callId)).toMatchObject({ envelope: "", input: "", status: "completed" });
        expect(await readCall(callId)).not.toHaveProperty("output");
    });

    it("shows the link and the agent's words only while the attempt waits, never in the call, and clears them on every end", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, waiting());

        const call = await readCall(callId);

        expect(call).toMatchObject({ envelope: "", input: "", status: "completed" });
        expect(call).not.toHaveProperty("output");
        expect(JSON.stringify(call)).not.toContain("s3cret");
        const shown = await view(deviceId);

        expect(shown?.attempts).toStrictEqual([expect.objectContaining({ attemptId: "att1", link: LINK, message: WORDS, revision: 2, state: "waiting" })]);

        // The wait that follows ends it: signed in. No link or words remain, in the row or in the view.
        const [wait] = await toolCalls("acp_auth_step");

        await runChain();

        const steps = await toolCalls("acp_auth_step");
        const open = steps.find((step) => step._id !== wait?._id);

        expect(JSON.parse((open as { input: string }).input)).toStrictEqual({ action: "wait", agentKey: AGENT, attemptId: "att1", seen: 2 });
        await answer(deviceId, secret, (open as { _id: string })._id, attempt({ revision: 3, state: "signed_in" }));

        const [row] = await rows();

        expect(row).toMatchObject({ attemptId: "att1", revision: 3, state: "signed_in" });
        expect(row).not.toHaveProperty("link");
        expect(row).not.toHaveProperty("message");
        expect(JSON.stringify(await rows())).not.toContain("s3cret");
        expect(await firstOf(deviceId, "attempts")).not.toHaveProperty("link");
        expect(await firstOf(deviceId, "agents")).toMatchObject({ state: "signed_in" });
    });

    it("schedules the next wait after a start or a wait that is not the end, and after nothing else", async () => {
        const { deviceId, secret } = await checked();
        const chains = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("chainAgentSignInWait") === true);
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, waiting());
        expect(chains()).toHaveLength(1);

        // A cancel's answer, whatever it says, queues no wait beside the one that is open; an end queues none either.
        await runChain();

        const wait = await lastPending("acp_auth_step");
        const cancel = (await as(ownerId).mutation(auth.cancelAgentSignIn as never, { agentKey: AGENT, deviceId } as never)) as { callId: string };

        await answer(deviceId, secret, cancel.callId, waiting({ revision: 3 }));
        expect(chains()).toHaveLength(1);
        await answer(deviceId, secret, wait._id, attempt({ reason: "cancelled", revision: 4, state: "cancelled" }));
        expect(chains()).toHaveLength(1);
    });

    it("ignores a late answer of an older attempt or an older revision, and one for a finished attempt", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, waiting({ revision: 4 }));

        const wait = async (document: unknown) => {
            await runChain();

            const open = await lastPending("acp_auth_step");

            await answer(deviceId, secret, open._id, document);
        };

        await wait(attempt({ link: undefined, message: undefined, revision: 3, state: "failed" }));
        await wait(attempt({ attemptId: "other", revision: 9, state: "failed" }));
        expect(await rows()).toStrictEqual([expect.objectContaining({ attemptId: "att1", link: LINK, revision: 4, state: "waiting" })]);

        // Two answers in flight: the attempt's end, and a wait that was answered after it.
        await runChain();

        const late = await lastPending("acp_auth_step");
        const cancel = (await as(ownerId).mutation(auth.cancelAgentSignIn as never, { agentKey: AGENT, deviceId } as never)) as { callId: string };

        await answer(deviceId, secret, cancel.callId, attempt({ reason: "cancelled", revision: 5, state: "cancelled" }));
        expect(await rows()).toStrictEqual([expect.not.objectContaining({ link: expect.anything() })]);
        await answer(deviceId, secret, late._id, waiting({ revision: 6 }));
        expect(await newestRow()).toMatchObject({ error: "cancelled", revision: 5, state: "cancelled" });
        expect(await newestRow()).not.toHaveProperty("link");
    });

    it("reads a document that is not the core's closed shape as no answer, and ends the attempt with a fixed word", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, { ...waiting(), token: "sk-secret" });

        const [row] = await rows();

        expect(row).toMatchObject({ error: "unreadable", state: "failed" });
        expect(row).not.toHaveProperty("link");
        expect(JSON.stringify(await rows())).not.toContain("sk-secret");
    });

    it("ends the attempt with a fixed word when the computer refuses or does not answer, and says so for a status", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, "", "refused: sign_in_off");
        expect(await newestRow()).toMatchObject({ error: "switched_off", state: "failed" });

        const check = (await as(ownerId).mutation(auth.checkAgentAuth as never, { agentKey: AGENT, deviceId } as never)) as { callId: string };

        await answer(deviceId, secret, check.callId, "", "refused: the agent said sk-secret");
        expect(await firstOf(deviceId, "agents")).toMatchObject({ problem: "unreachable", state: "signed_out" });
        expect(JSON.stringify(await view(deviceId))).not.toContain("sk-secret");
    });

    it("gives the next wait only while the computer is reachable and its switch on", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, waiting());
        await report(deviceId, secret, { acpSignIn: false });
        await runChain();
        expect(await newestRow()).toMatchObject({ error: "switched_off", state: "failed" });
        expect(await newestRow()).not.toHaveProperty("link");
    });
});

describe("the end of an attempt nobody answers", () => {
    it("is ended by the sweep past its deadline with no link, and the row is deleted a week on", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, waiting());
        await patchRow({ deadline: Date.now() - 1 });
        await harness.run(async (ctx: any) => await ctx.runMutation(auth.sweepAgentSignIns, {}));

        const [row] = await rows();

        expect(row).toMatchObject({ error: "timed_out", state: "failed" });
        expect(row).not.toHaveProperty("link");

        await patchRow({ startedAt: Date.now() - 8 * 24 * 60 * 60_000 });
        await harness.run(async (ctx: any) => await ctx.runMutation(auth.sweepAgentSignIns, {}));
        expect(await rows()).toHaveLength(0);
    });

    it("is not shown with its link once its deadline has passed", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, waiting());
        await patchRow({ deadline: Date.now() - 1 });
        expect(await firstOf(deviceId, "attempts")).not.toHaveProperty("link");
        expect(AGENT_SIGN_IN_DEADLINE_MS).toBeGreaterThan(10 * 60_000);
    });

    it("is gone with its computer, and with the account", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, waiting());
        await as(ownerId).mutation(functions.revokeDevice as never, { deviceId } as never);
        expect(await rows()).toHaveLength(0);

        const second = await checked();
        const again = await start(second.deviceId);

        await answer(second.deviceId, second.secret, again.callId, waiting());
        expect(await rows()).toHaveLength(1);
        await harness.run(async (ctx: any) => await ctx.runMutation(gdpr.deleteUserDevices, { userId: ownerId }));
        expect(await rows()).toHaveLength(0);
    });
});

describe("the export", () => {
    it("holds no input of a sign-in call that is still open", async () => {
        const { deviceId } = await checked();

        await start(deviceId);

        const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(gdpr.collectDevicesForExport, { userId: ownerId }))) as {
            calls: { input: string; status: string; toolName: string }[];
        };
        const open = exported.calls.filter((call) => call.toolName === "acp_auth_start");

        expect(open).toStrictEqual([expect.objectContaining({ input: "", status: "pending" })]);
    });

    it("holds the state and method of an attempt, never its link or words, and no input or output of a sign-in call", async () => {
        const { deviceId, secret } = await checked();
        const { callId } = await start(deviceId);

        await answer(deviceId, secret, callId, waiting());

        const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(gdpr.collectDevicesForExport, { userId: ownerId }))) as {
            calls: { input: string; output?: string; toolName: string }[];
            signIns: Record<string, unknown>[];
        };
        const text = JSON.stringify(exported);

        expect(text).not.toContain("s3cret");
        expect(text).not.toContain("ABCD-1234");
        expect(exported.signIns).toStrictEqual([expect.objectContaining({ agentKey: AGENT, methodName: "ChatGPT device code", state: "waiting" })]);
        expect(exported.calls.filter((call) => call.toolName.startsWith("acp_auth_")).every((call) => call.input === "" && call.output === undefined)).toBe(
            true,
        );
    });
});
