/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * Workers that run on a paired computer's coding agent (agent-orchestrator.md S5), against the in-memory
 * harness: a dispatch becomes the existing `acp_send` device call, the host's `turn_end` finishes the run, a
 * host that does not answer fails it at once, nothing is charged but the dispatch rate limit is, and a host
 * dispatch needs a person (never a headless lead, never an unattended or outside source).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedIn, signedInNotOwn } from "../../test/signed-in";

/** The clock the tests that check a stamp run on. */
const NOW = 1_800_000_000_000;

const { activeSpace, sessionFrom } = vi.hoisted(() => {
    // The caller's verified active organization; `null` is the personal space.
    const space = { organizationId: null as string | null };

    return {
        activeSpace: space,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;
            const activeOrganization = space.organizationId ? { id: space.organizationId, name: space.organizationId } : null;

            return userId ? { activeOrganization, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

// The organizations the owner has left; every other one counts them as a member.
const { leftOrganizations } = vi.hoisted(() => {
    return { leftOrganizations: new Set<string>() };
});

// `user` and `member` are `.global()` (D1) tables the in-memory harness cannot write.
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getMemberByOrganizationAndUser: async (_ctx: unknown, organizationId: string, userId: string) =>
            leftOrganizations.has(organizationId) ? null : { organizationId, userId },
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { jobsQueueMessages } = await import("../../test/stubs/cloudflare-workers");
const { default: schema } = await import("../schema");
const devices = await import("../devices/functions");
const { signDevicePayload } = await import("../devices/lib/signing");
const { applyHostEvents } = await import("../acp/ingest");
const remote = await import("../acp/remote");
const send = await import("../acp/send");
const functions = await import("./functions");
const { SUB_AGENT_STALE_MS } = await import("./logic");
const { HOST_START_MAX_ATTEMPTS } = await import("./host-runs");
const { MAX_OPEN_ACP_CALLS_PER_DEVICE, MIN_DEVICE_PROTOCOL } = await import("../devices/lib/constants");

type Row = Record<string, any>;

let OWNER = "";
const OFFER = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };

const NOT_APPROVED = /not approved/u;
const NOT_ONLINE = /not online/iu;
const OUT_OF_DATE = /out of date/iu;
const NOT_ANSWERED = /host did not answer/iu;
const NEEDS_A_PERSON = /needs a person/iu;
const NOT_ALLOWED_BY_CAP = /does not allow agents on your computer/iu;
const LEFT_ORGANIZATION = /no longer a member of the organization/iu;
const SESSION_ENDED = /session has ended/iu;
const REFUSED_THREAD = /alone|own|computer/iu;
const KEEPS_RUNNER = /keeps the runner/iu;
const NO_OUTSIDE_AGENT = /outside agent/iu;

let harness: ReturnType<typeof lunoraTest>;
let leadId: string;
let manifestAt = 0;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => (await harness.run(body)) as T;
const table = async (name: string, where: Row = {}): Promise<Row[]> =>
    await run(async (context) => {
        const { page } = await context.db[name].findMany({ where });

        return page as Row[];
    });
const get = async (id: string): Promise<Row> =>
    (await run(
        async (context) =>
            (await context.db.get("threads", id as never)) ??
            (await context.db.get("subAgentRuns", id as never)) ??
            (await context.db.get("persistentStreams", id as never)),
    )) as Row;

const newThread = async (extra: Row = {}): Promise<string> =>
    await run(async (context) => await context.db.insert("threads", { status: "active", title: "Lead", userId: OWNER, ...extra }));

interface Device {
    deviceId: string;
    secret: string;
}

const manifest = async (deviceId: string, secret: string, extra: Row) => {
    manifestAt += 1;

    const payload = JSON.stringify({ deviceId, issuedAt: Date.now() + manifestAt, kind: "manifest", tools: [], v: 1, ...extra });

    return { deviceId, payload, signature: await signDevicePayload(secret, "manifest", payload) };
};

/** A paired, online computer that offers the (agent, folder) pair. */
const pairedDevice = async (): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, OWNER).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as Device;

    await as(OWNER).mutation(devices.updateDeviceManifest as never, (await manifest(deviceId, secret, { acpOffers: [OFFER] })) as never);

    return { deviceId, secret };
};

const hostWorker = (device: Device, overrides: Row = {}) => {
    return {
        clientId: "make-1",
        host: { agentKey: "claude", deviceId: device.deviceId, folderId: "f1" },
        leadThreadId: leadId,
        name: "Coder",
        task: "Fix the bug",
        ...overrides,
    };
};

const HOST_NO_TOOLS_OR_SKILL = /no tool list or skill/u;
const HOST_OUT_OF_SCOPE = /not allowed in this conversation's project/u;
const HOST_START_NAME = /hosts\/start:[a-z]+/u;
const TOO_MANY_HOST_STARTS = /too many agents on your computers/u;

const createHostWorker = async (device: Device, overrides: Row = {}) =>
    (await as(OWNER).mutation(functions.createWorker as never, hostWorker(device, overrides) as never)) as { runId: string; state: string; workerId: string };

const sessionOf = async (workerId: string): Promise<Row> => ((await table("acpSessions", { threadId: workerId })) as Row[])[0]!;

const sessionOpen = async (device: Device, workerId: string) => {
    const session = await sessionOf(workerId);

    return await run(
        async (context) =>
            await context.runMutation(applyHostEvents, {
                deviceId: device.deviceId,
                events: [{ ...OFFER, kind: "session_open" }],
                sessionId: session.hostSessionId,
            }),
    );
};

const liveStream = async (workerId: string): Promise<Row> =>
    ((await table("persistentStreams", { threadId: workerId })) as Row[]).find((stream) => stream.status === "pending" || stream.status === "streaming")!;

/** The computer posts a turn of the worker's session from its first event to its end. */
const hostTurn = async (device: Device, workerId: string, events: Row[], firstSeq = 0) => {
    const session = await sessionOf(workerId);
    const stream = await liveStream(workerId);

    return await run(
        async (context) =>
            await context.runMutation(applyHostEvents, {
                deviceId: device.deviceId,
                events,
                firstSeq,
                sessionId: session.hostSessionId,
                threadId: workerId,
                turnId: stream.hostTurnId,
            }),
    );
};

const finishTurn = async (device: Device, workerId: string, text = "Fixed it.") =>
    await hostTurn(device, workerId, [
        { kind: "turn_start", text: "x" },
        { kind: "text", text },
        { kind: "turn_end", reason: "finished" },
    ]);

const dispatchFromUser = async (workerId: string, clientId: string, message = "Next question") =>
    (await as(OWNER).mutation(functions.dispatchToWorker as never, { clientId, message, workerId } as never)) as { runId: string; state: string };

const dispatchFromLead = async (workerId: string, toolCallId: string, extra: Row = {}) =>
    await run(
        async (context) =>
            await functions.dispatchWorkerRun(context, {
                childThreadId: workerId,
                parentThreadId: leadId,
                task: "From the lead",
                toolCallId,
                userId: OWNER,
                ...extra,
            }),
    );

const runRow = async (runId: string): Promise<Row> => await get(runId);

const sendCalls = async (): Promise<Row[]> => await table("deviceCalls", { toolName: "acp_send" });

const accountCharges = async (): Promise<string[]> => {
    const rows = await table("rateLimits");

    return rows.map((row) => decodeURIComponent(row.key as string)).filter((key) => key.includes("chat/dailyText"));
};

const runLimitRows = async (): Promise<Row[]> => (await table("rateLimits")).filter((row) => decodeURIComponent(row.key as string).includes("subAgents/run"));

const startLimitRows = async (): Promise<Row[]> => (await table("rateLimits")).filter((row) => decodeURIComponent(row.key as string).includes("hosts/start"));

/** The computer closes the worker's session (its agent process ended). */
const closeSession = async (device: Device, workerId: string) => {
    const session = await sessionOf(workerId);

    return await run(
        async (context) => await context.runMutation(applyHostEvents, { close: true, deviceId: device.deviceId, events: [], sessionId: session.hostSessionId }),
    );
};

const leadMessages = async (): Promise<string[]> => (await table("messages", { threadId: leadId })).map((message) => JSON.stringify(message.message.content));

const makeDeviceOffline = async (device: Device) => await run(async (context) => await context.db.patch("devices", device.deviceId, { lastSeenAt: 0 }));

beforeEach(async () => {
    jobsQueueMessages.length = 0;
    harness = lunoraTest(schema as never);
    // Pairing a computer needs a real account row.
    OWNER = (await run(
        async (context) =>
            await context.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;
    leadId = await newThread();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    harness.close();
});

describe("creating a worker on a computer", () => {
    it("makes a host thread with its session, starts the agent and sends the task to it", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);
        const thread = await get(receipt.workerId);
        const session = await sessionOf(receipt.workerId);
        const [first] = await table("subAgentRuns");

        expect(thread).toMatchObject({ runner: "host", userId: OWNER });
        expect(session).toMatchObject({ agentKey: "claude", deviceId: device.deviceId, folderId: "f1", status: "starting" });
        expect(first).toMatchObject({
            childThreadId: receipt.workerId,
            mode: "worker",
            runner: { deviceId: device.deviceId, kind: "host" },
            status: "running",
        });
        expect(receipt.state).toBe("running");
        expect(await table("deviceCalls", { toolName: "acp_start" })).toHaveLength(1);

        const [call] = await sendCalls();

        expect(JSON.parse(call!.envelope as string).input).toMatchObject({ sessionId: session.hostSessionId, text: expect.stringContaining("Fix the bug") });
        // The person typed this task: nothing marks it untrusted.
        expect(JSON.parse(call!.envelope as string).taintedBy).toStrictEqual([]);
        expect(first!.hostTurnId).toBe((await liveStream(receipt.workerId)).hostTurnId);
        // A host run is never put on the jobs queue.
        expect(jobsQueueMessages.filter((queued) => queued.body.functionPath.includes("runSubAgent"))).toHaveLength(0);
    });

    describe("the person's account guidance", () => {
        const sharing = async (device: Device) =>
            await run(async (context) => await context.db.patch("devices", device.deviceId, { contextPush: true, hostProtocol: MIN_DEVICE_PROTOCOL + 1 }));

        /** An own skill of `userId`, switched on for the owner. */
        const skillOf = async (userId: string, slug: string) =>
            await run(async (context) => {
                const skillId = await context.db.insert("skills", {
                    category: "general",
                    description: "How to review",
                    instructions: `Follow ${slug}.`,
                    name: slug,
                    slug,
                    source: { type: "editor" },
                    tags: [],
                    userId,
                    visibility: "private",
                });

                await context.db.insert("userSkills", { addedAt: 0, autoRun: false, enabled: true, skillId, userId: OWNER });
            });
        const contexts = async (): Promise<(string | undefined)[]> =>
            (await sendCalls()).map((call) => (JSON.parse(call.envelope as string).input as { context?: string }).context);

        it("goes with a worker's first brief and not with the next one", async () => {
            const device = await pairedDevice();

            await sharing(device);
            await skillOf(OWNER, "review");
            await skillOf("someone-else", "theirs");

            const { workerId } = await createHostWorker(device);

            expect(await contexts()).toStrictEqual([expect.stringContaining("Follow review.")]);
            // The worker's owner's own guidance, never another person's text.
            expect((await contexts())[0]).not.toContain("Follow theirs.");

            await sessionOpen(device, workerId);
            await finishTurn(device, workerId);
            await dispatchFromLead(workerId, "call-2");

            expect(await sendCalls()).toHaveLength(2);
            expect((await contexts()).filter((context) => context !== undefined)).toHaveLength(1);
        });

        it.each([
            ["an imported skill, which the person did not write in the editor", "upload", true],
            ["only the person's own skill", "editor", false],
        ] as const)("marks the lead chat when the brief's guidance holds %s, and only then", async (_name, source, marked) => {
            const device = await pairedDevice();

            await sharing(device);
            await run(async (context) => {
                const skillId = await context.db.insert("skills", {
                    category: "general",
                    description: "How to review",
                    instructions: "Follow it.",
                    name: "review",
                    slug: "review",
                    source: source === "upload" ? { filename: "review.md", type: "upload", uploadedAt: 0 } : { type: "editor" },
                    tags: [],
                    userId: OWNER,
                    visibility: "private",
                });

                await context.db.insert("userSkills", { addedAt: 0, autoRun: false, enabled: true, skillId, userId: OWNER });
            });
            await dispatchFromLead(undefined as never, "call-guided", { name: "Guided", runner: { ...hostWorker(device).host, kind: "host" } });

            const lead = (await table("threads")).find((row) => row._id === leadId)!;

            expect(await contexts()).toStrictEqual([expect.stringContaining("Follow it.")]);
            expect(lead.othersWordsAt !== undefined).toBe(marked);
        });

        it("stays home when the computer's owner did not switch sharing on, or an admin acts as the person", async () => {
            const device = await pairedDevice();

            await skillOf(OWNER, "review");
            await createHostWorker(device);
            expect(await contexts()).toStrictEqual([undefined]);

            const other = await pairedDevice();

            await sharing(other);
            await dispatchFromLead(undefined as never, "call-3", { impersonated: true, name: "Second", runner: { ...hostWorker(other).host, kind: "host" } });
            expect(await contexts()).toStrictEqual([undefined, undefined]);
        });
    });

    it("refuses a tool allowlist or a skill, which a coding agent on a computer would never receive", async () => {
        const device = await pairedDevice();

        await expect(createHostWorker(device, { toolAllowlist: ["webSearch"] })).rejects.toMatchObject({
            message: expect.stringMatching(HOST_NO_TOOLS_OR_SKILL),
        });
        await expect(createHostWorker(device, { skill: "summarise" })).rejects.toMatchObject({ message: expect.stringMatching(HOST_NO_TOOLS_OR_SKILL) });
        // A list that is present but empty is a limit too ("no tools"), which nothing on a computer would apply.
        await expect(createHostWorker(device, { toolAllowlist: [] })).rejects.toMatchObject({ message: expect.stringMatching(HOST_NO_TOOLS_OR_SKILL) });
        expect(await table("subAgentRuns")).toHaveLength(0);
        expect(await table("deviceCalls")).toHaveLength(0);
    });

    it("refuses a computer limited to other projects, creating nothing", async () => {
        const device = await pairedDevice();

        await run(async (context) => {
            const project = await context.db.insert("projects", { createdAt: 0, title: "Other", userId: OWNER });

            await context.db.patch("devices", device.deviceId, { projectIds: [project] });
        });

        await expect(createHostWorker(device)).rejects.toMatchObject({ message: expect.stringMatching(HOST_OUT_OF_SCOPE) });
        expect(await table("subAgentRuns")).toHaveLength(0);
        expect(await table("deviceCalls")).toHaveLength(0);
    });

    it("refuses a worker on a computer when the organization's cap is below auto, creating nothing", async () => {
        const device = await pairedDevice();
        const lead = await newThread({ organizationId: "org-capped" });

        await run(
            async (context) =>
                await context.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                    organizationId: "org-capped",
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                }),
        );

        await expect(createHostWorker(device, { leadThreadId: lead })).rejects.toMatchObject({
            message: expect.stringMatching(NOT_ALLOWED_BY_CAP),
        });
        expect(await table("subAgentRuns")).toHaveLength(0);
        expect(await table("acpSessions")).toHaveLength(0);
    });

    it("refuses a former member a worker on a computer under their organization's lead, opening nothing", async () => {
        const device = await pairedDevice();
        const lead = await newThread({ organizationId: "org-former" });

        leftOrganizations.add("org-former");

        try {
            await expect(createHostWorker(device, { leadThreadId: lead })).rejects.toMatchObject({
                message: expect.stringMatching(LEFT_ORGANIZATION),
            });
            expect(await table("subAgentRuns")).toHaveLength(0);
            expect(await table("acpSessions")).toHaveLength(0);
            expect(await table("deviceCalls")).toHaveLength(0);
        } finally {
            leftOrganizations.delete("org-former");
        }
    });

    it("refuses a worker on a computer under an unstamped lead when the member's active organization is capped", async () => {
        const device = await pairedDevice();
        // A bot, comparison or temporary chat: no stored organization.
        const lead = await newThread();

        await run(
            async (context) =>
                await context.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                    organizationId: "org-active",
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                }),
        );
        activeSpace.organizationId = "org-active";

        try {
            await expect(createHostWorker(device, { leadThreadId: lead })).rejects.toMatchObject({
                message: expect.stringMatching(NOT_ALLOWED_BY_CAP),
            });
            expect(await table("subAgentRuns")).toHaveLength(0);
        } finally {
            activeSpace.organizationId = null;
        }
    });

    it("refuses a pair the computer did not offer, creating nothing", async () => {
        const device = await pairedDevice();

        await expect(createHostWorker(device, { host: { agentKey: "claude", deviceId: device.deviceId, folderId: "other" } })).rejects.toMatchObject({
            message: expect.stringMatching(NOT_APPROVED),
        });
        expect(await table("subAgentRuns")).toHaveLength(0);
        expect(await table("acpSessions")).toHaveLength(0);
        expect(await table("deviceCalls")).toHaveLength(0);
    });

    it("refuses a computer that is not the caller's", async () => {
        const device = await pairedDevice();
        const mine = await newThread({ userId: "user-stranger" });

        await expect(as("user-stranger").mutation(functions.createWorker as never, hostWorker(device, { leadThreadId: mine }) as never)).rejects.toMatchObject({
            message: expect.stringMatching(NOT_APPROVED),
        });
        expect(await table("subAgentRuns")).toHaveLength(0);
    });

    it("refuses an outside agent creating a host worker", async () => {
        const device = await pairedDevice();
        const created = await run(
            async (context) =>
                await functions.dispatchWorkerRun(context, {
                    dispatchedBy: "outside_agent",
                    name: "Coder",
                    parentThreadId: leadId,
                    runner: { agentKey: "claude", deviceId: device.deviceId, folderId: "f1", kind: "host" },
                    task: "Fix it",
                    toolCallId: "call-1",
                    userId: OWNER,
                } as never),
        );

        expect(created).toMatchObject({ error: expect.stringMatching(NO_OUTSIDE_AGENT) });
        expect(await table("subAgentRuns")).toHaveLength(0);
        expect(await table("deviceCalls")).toHaveLength(0);
    });

    it("tells the person to update a computer that went outdated, not that it cannot start an agent", async () => {
        const device = await pairedDevice();

        await run(async (context) => await context.db.patch("devices", device.deviceId, { hostProtocol: MIN_DEVICE_PROTOCOL - 1 }));
        await expect(createHostWorker(device)).rejects.toMatchObject({ message: expect.stringMatching(OUT_OF_DATE) });
        expect(await table("subAgentRuns")).toHaveLength(0);
    });

    it("refuses a computer that is offline when the worker would be created", async () => {
        const device = await pairedDevice();

        await makeDeviceOffline(device);
        await expect(createHostWorker(device)).rejects.toMatchObject({ message: expect.stringMatching(NOT_ONLINE) });
        expect(await table("subAgentRuns")).toHaveLength(0);
        expect(await table("persistentStreams")).toHaveLength(0);
    });
});

describe("the charge", () => {
    it("charges no round for a host run and still spends the dispatch rate limit", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        expect(await accountCharges()).toHaveLength(0);

        const afterCreate = JSON.stringify(await runLimitRows());

        expect(afterCreate).not.toBe("[]");

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);
        await dispatchFromUser(receipt.workerId, "again");

        expect(await accountCharges()).toHaveLength(0);
        // The second dispatch moved the same counter on.
        expect(JSON.stringify(await runLimitRows())).not.toBe(afterCreate);
        expect(await sendCalls()).toHaveLength(2);
    });

    it("spends the start limit of a host session as well as the dispatch limit when a worker is created", async () => {
        const device = await pairedDevice();

        expect(await startLimitRows()).toHaveLength(0);
        await createHostWorker(device);
        expect(await startLimitRows()).not.toHaveLength(0);
    });

    it("spends no sub-agent start when the computer-start limit refuses the worker", async () => {
        const device = await pairedDevice();
        const { createRatelimit } = await import("../lib/rate-limiter");

        await createHostWorker(device);

        const startName = decodeURIComponent((await startLimitRows())[0]!.key as string).match(HOST_START_NAME)![0];
        const runRows = async () => (await table("rateLimits")).filter((row) => decodeURIComponent(row.key as string).includes("subAgents/run"));

        // Use up the rest of the computer-start budget.
        await run(async (context) => {
            for (let index = 0; index < 50; index += 1) {
                if (!(await createRatelimit(startName, context.db).limit(OWNER)).ok) {
                    return;
                }
            }
        });

        const before = JSON.stringify(await runRows());

        // The lead's path: a refusal is an answer, not a thrown error, so whatever was spent stays spent.
        const refused = await run(
            async (context) =>
                await functions.dispatchWorkerRun(context, {
                    parentThreadId: leadId,
                    runner: { agentKey: "claude", deviceId: device.deviceId, folderId: "f1", kind: "host" },
                    task: "Second",
                    toolCallId: "call-second",
                    userId: OWNER,
                }),
        );

        expect(refused).toMatchObject({ error: expect.stringMatching(TOO_MANY_HOST_STARTS) });
        expect(JSON.stringify(await runRows())).toBe(before);
    });

    it("charges a cloud worker's run when it is claimed, which is what the host run skips", async () => {
        const cloud = await run(
            async (context) =>
                await functions.dispatchWorkerRun(context, { name: "Researcher", parentThreadId: leadId, task: "First", toolCallId: "call-c", userId: OWNER }),
        );

        expect(cloud).toMatchObject({ state: "queued" });
        await run(async (context) => await functions.claimQueuedRun(context, (cloud as { runId: string }).runId as never));
        expect(await accountCharges()).toHaveLength(1);
    });
});

describe("the end of a host turn", () => {
    it("marks the result it posts to the lead as the agent's own text, so the lead's view loads none of its Markdown images", async () => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId, "![x](https://example.test/p.png)");

        const posted = (await table("messages", { threadId: leadId })).find((row) => JSON.stringify(row.message.content).includes("Sub-agent finished"))!;
        const parts = posted.message.content as Row[];

        expect(Array.isArray(parts)).toBe(true);
        expect(parts.filter((part) => part.type === "text")).toSatisfy(
            (texts: Row[]) => texts.length > 0 && texts.every((part) => part.providerMetadata?.neore?.runner === "host"),
        );
        expect(JSON.stringify(parts)).toContain("example.test/p.png");
    });

    it("finishes the run with the agent's text and posts it to the lead", async () => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId, "Patched the parser.");

        const finished = await runRow(receipt.runId);

        expect(finished).toMatchObject({ status: "succeeded" });
        expect(finished.result).toContain("Patched the parser.");
        expect(finished.resultPostedAt).toBeDefined();
        expect((await leadMessages()).join(",")).toContain("Patched the parser.");
        expect((await get(receipt.workerId)).status).toBe("active");
    });

    it("fails the run when the turn fails, and posts the failure to the lead", async () => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { error: "model refused", kind: "turn_end", reason: "failed" },
        ]);

        expect(await runRow(receipt.runId)).toMatchObject({ error: expect.stringContaining("model refused"), status: "failed" });
        expect((await leadMessages()).join(",")).toContain("model refused");
    });

    it.each([
        ["without a word", [], ["declined"], []],
        ["after a few words", [{ kind: "text", text: "I won't do that." }], ["declined"], ["I won't do that."]],
    ] as [string, Row[], string[], string[]][])("fails the run with the reason when the agent refuses %s", async (_case, words, inError, inResult) => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [{ kind: "turn_start", text: "x" }, ...words, { kind: "turn_end", reason: "finished", stop: "refusal" }]);

        const { error, result, status } = await runRow(receipt.runId);

        expect(status).toBe("failed");

        for (const part of inError) {
            expect(error).toContain(part);
            expect((await leadMessages()).join(",")).toContain(part);
        }

        for (const part of inResult) {
            expect(result).toContain(part);
            expect((await leadMessages()).join(",")).toContain(part);
        }
    });

    it("gives the lead the reason, the changed files and the whole text of an agent that wrote a long answer and then refused", async () => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);
        const longText = `${"a".repeat(6000)}END-OF-ANSWER`;

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: longText },
            { kind: "turn_end", reason: "finished", stop: "refusal", summary: { files: [{ added: 1, path: "src/kept.ts", removed: 0 }] } },
        ]);

        const { error, result, status } = await runRow(receipt.runId);

        expect(status).toBe("failed");
        expect(error).toContain("declined");
        expect(error).toContain("It changed a file.");
        expect(error.length).toBeLessThan(1000);
        expect(result).toBe(`It changed a file: \`src/kept.ts\`.\n\n${longText}`);
        expect((await leadMessages()).join(",")).toContain("END-OF-ANSWER");
    });

    it("names the changed files to the lead also when the words of a refused turn are too long for a result", async () => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: "a".repeat(13_000) },
            { kind: "turn_end", reason: "finished", stop: "refusal", summary: { files: [{ added: 1, path: "src/kept.ts", removed: 0 }] } },
        ]);

        const { result } = await runRow(receipt.runId);

        expect(result).toContain("`src/kept.ts`");
        expect(result.endsWith("…")).toBe(true);
    });

    it("keeps the error short and gives the lead every changed file by name when an agent with many long paths refuses", async () => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);
        const files = Array.from({ length: 22 }, (_, index) => {
            return { added: 1, path: `${"deep/".repeat(12)}file-${String(index + 1)}.ts`, removed: 0 };
        });

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: "I will not go on." },
            { kind: "turn_end", reason: "finished", stop: "refusal", summary: { files } },
        ]);

        const { error, result, status } = await runRow(receipt.runId);

        expect(status).toBe("failed");
        expect(error).toBe("The agent declined to go on with this message. It changed 22 files.");
        expect(result).toContain("I will not go on.");
        expect(result).toContain("file-20.ts` and 2 more.");
        expect((await leadMessages()).join(",")).toContain("and 2 more");
    });

    it.each(["max_tokens", "max_turn_requests"])("gives the lead the partial answer and the files when the turn fails at its %s limit", async (stop) => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: "Half of the answer." },
            { error: "limit reached", kind: "turn_end", reason: "failed", stop, summary: { files: [{ added: 1, path: "src/file-1.ts", removed: 0 }] } },
        ]);

        const { error, result, status } = await runRow(receipt.runId);

        expect(status).toBe("failed");
        expect(error).toBe("limit reached");
        expect(result).toContain("Half of the answer.");
        expect(result).toContain("`src/file-1.ts`");
        expect((await leadMessages()).join(",")).toContain("Half of the answer.");
    });

    it("counts a turn of the agent's own sub-agents as an answer, not as an end without one", async () => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { field: "text", kind: "child_text", spawnId: "task1", text: "child words" },
            { kind: "child_end", spawnId: "task1", status: "completed" },
            { kind: "turn_end", reason: "finished" },
        ]);

        const finished = await runRow(receipt.runId);

        expect(finished.status).toBe("succeeded");
        expect(finished.result).toContain("in its thread");
        expect(finished.result).not.toContain("without an answer");
    });

    const changed = (count: number) =>
        Array.from({ length: count }, (_, index) => {
            return { added: 1, path: `src/file-${String(index + 1)}.ts`, removed: 0 };
        });

    it.each([
        ["nothing else", {}, "The agent ended its turn without an answer."],
        [
            "changed files",
            { summary: { files: changed(2) } },
            "The agent ended its turn with no text of its own. What it did is in its thread. It changed 2 files: `src/file-1.ts`, `src/file-2.ts`.",
        ],
        ["many changed files", { summary: { files: changed(22) } }, "`src/file-20.ts` and 2 more."],
        ["an answer the computer lost", { error: "The answer was lost." }, "The answer was lost."],
        [
            "an answer the computer lost and changed files",
            { error: "The answer was lost.", summary: { files: changed(1) } },
            "The answer was lost. It changed a file: `src/file-1.ts`.",
        ],
    ])("tells the lead what happened when the agent ends without a word, with %s", async (_case, end, told) => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { kind: "turn_end", reason: "finished", ...end },
        ]);

        const ended = await runRow(receipt.runId);

        expect(ended.status).toBe("succeeded");
        expect(ended.result).toContain(told);
        expect((await leadMessages()).join(",")).not.toContain("returned no text");
    });

    it("tells the lead of a form question as something the agent did, not as an end without an answer", async () => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { kind: "question_refused", message: "Which key?", reason: "secret" },
            { kind: "turn_end", reason: "finished" },
        ]);

        const { result } = await runRow(receipt.runId);

        expect(result).toContain("in its thread");
        expect(result).not.toContain("without an answer");
    });

    it("is a no-op for a turn nobody dispatched", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);
        // A turn the person starts in the desktop window, with no run behind it.
        const session = await sessionOf(receipt.workerId);

        await run(
            async (context) =>
                await context.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [
                        { kind: "turn_start", text: "local" },
                        { kind: "turn_end", reason: "finished" },
                    ],
                    firstSeq: 0,
                    sessionId: session.hostSessionId,
                    threadId: receipt.workerId,
                    turnId: "local-turn-1",
                }),
        );

        const runs = await table("subAgentRuns");

        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ status: "succeeded" });
    });

    it("signs a task the lead wrote as untrusted, so the computer never offers Always allow for that turn, and saves it as no typing of the person's", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);
        await dispatchFromLead(receipt.workerId, "call-lead-task");

        const calls = await sendCalls();
        const last = calls.at(-1);

        expect(calls).toHaveLength(2);
        expect(JSON.parse(last!.envelope as string).taintedBy).toEqual(expect.arrayContaining(["web", "knowledge", "mcp", "device", "files"]));

        // The person's own task is saved as typed; the lead's brief has no typed words.
        const prompts = (await table("messages", { threadId: receipt.workerId })).filter((row) => row.message?.role === "user");

        expect(prompts.map((row) => row.typedText === undefined)).toStrictEqual([false, true]);
    });

    it("sends a lead's task after the worker's role instructions", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        // The worker's first run launched with a role; every later run keeps it.
        await run(
            async (context) => await context.db.patch("subAgentRuns", receipt.runId, { role: { instructions: "Name the file.", model: "m", name: "review" } }),
        );
        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);
        await dispatchFromLead(receipt.workerId, "call-lead-role");

        const leadText = JSON.parse((await sendCalls()).at(-1)!.envelope as string).input.text as string;

        expect(leadText.startsWith("ROLE: review\n")).toBe(true);
        expect(leadText).toContain("Name the file.");
        expect(leadText.indexOf("Name the file.")).toBeLessThan(leadText.indexOf("From the lead"));
    });

    it.each([
        ["a project owner's", { instructionsBy: "projectOwner" }, true],
        ["written from a sign-in not the owner's own", { instructionsByOthers: true }, true],
        ["the person's own", {}, false],
    ])("marks the lead chat only when the role's instructions are %s", async (_name, by, marked) => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        // Creating the worker here is a sign-in the harness cannot place, which marks the lead itself: start from a clean lead.
        await run(async (context) => {
            const row = (await context.db.get("threads", leadId)) as Row;
            const lead = Object.fromEntries(Object.entries(row).filter(([key]) => !["_creationTime", "_id", "othersWordsAt"].includes(key)));

            await context.db.replace("threads", leadId as never, lead as never);
        });
        // The worker's first run launched with a role; every later run keeps it.
        await run(
            async (context) =>
                await context.db.patch("subAgentRuns", receipt.runId, { role: { instructions: "Name the file.", model: "m", name: "review", ...by } }),
        );
        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);
        await dispatchFromLead(receipt.workerId, "call-lead-role");

        const lead = (await table("threads")).find((row) => row._id === leadId)!;

        expect(await sendCalls()).toHaveLength(2);
        expect(lead.othersWordsAt !== undefined).toBe(marked);
    });

    it("starts the next queued message when the turn ends", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromUser(receipt.workerId, "second");

        expect(queued.state).toBe("queued");
        expect(await sendCalls()).toHaveLength(1);

        await finishTurn(device, receipt.workerId);

        expect(await runRow(queued.runId)).toMatchObject({ status: "running" });
        expect(await sendCalls()).toHaveLength(2);
        expect((await sessionOf(receipt.workerId)).status).toBe("busy");
    });

    it.each([
        ["the client says so", { own: true }, false, undefined],
        ["somebody says so", {}, false, true],
        ["it is their own sign-in that does", { own: true }, true, true],
    ])("has the agent take a message as the person's own word only when %s", async (_name, fields, notOwn, expected) => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await (notOwn ? await signedInNotOwn(harness, OWNER, "extension") : signedIn(harness, OWNER)).mutation(
            functions.dispatchToWorker as never,
            { clientId: "second", message: "/deploy @agent-x", workerId: receipt.workerId, ...fields } as never,
        );
        await finishTurn(device, receipt.workerId);

        const inputs = (await sendCalls()).map((call) => JSON.parse(call.input as string) as Row);

        // The lead's task never is.
        expect(inputs.find(({ text }) => text !== "/deploy @agent-x")).toMatchObject({ asWritten: true });
        expect(inputs.find(({ text }) => text === "/deploy @agent-x")?.asWritten).toBe(expected);

        // No reader of runs tells a client whose words they are.
        const reader = signedIn(harness, OWNER);
        const views = [
            await reader.query(functions.getWorker as never, { workerId: receipt.workerId } as never),
            await reader.query(functions.listWorkers as never, { leadThreadId: leadId } as never),
            await reader.query(functions.listActiveWorkerRuns as never, {} as never),
            await reader.query(functions.listThreadSubAgentRuns as never, { threadId: leadId } as never),
        ];

        expect(views[0]).not.toBeNull();
        expect(JSON.stringify(views)).not.toContain("ownWords");
    });

    it("fails a queued message, sending nothing, when its owner leaves the organization while it waits", async () => {
        const device = await pairedDevice();
        const lead = await newThread({ organizationId: "org-left" });
        const receipt = await createHostWorker(device, { leadThreadId: lead });

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromUser(receipt.workerId, "second");

        expect(queued.state).toBe("queued");

        leftOrganizations.add("org-left");

        try {
            await finishTurn(device, receipt.workerId);

            expect(await runRow(queued.runId)).toMatchObject({ error: expect.stringMatching(LEFT_ORGANIZATION), status: "failed" });
            expect(await sendCalls()).toHaveLength(1);
        } finally {
            leftOrganizations.delete("org-left");
        }
    });

    it("fails a queued message, sending nothing, when the organization's cap drops below auto while it waits", async () => {
        const device = await pairedDevice();
        const lead = await newThread({ organizationId: "org-tightened" });
        const receipt = await createHostWorker(device, { leadThreadId: lead });

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromUser(receipt.workerId, "second");

        expect(queued.state).toBe("queued");

        await run(
            async (context) =>
                await context.db.insert("organizationPolicies", {
                    document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                    organizationId: "org-tightened",
                    revision: 1,
                    schemaVersion: 1,
                    updatedAt: Date.now(),
                }),
        );
        await finishTurn(device, receipt.workerId);

        expect(await runRow(queued.runId)).toMatchObject({ error: expect.stringMatching(NOT_ALLOWED_BY_CAP), status: "failed" });
        expect(await sendCalls()).toHaveLength(1);
    });
});

const dispatchWithLead = async (device: Device) => {
    const receipt = await createHostWorker(device, { clientId: "make-lead" });

    // The lead asked for this run: it has a tool call, so its result is posted back.
    await run(async (context) => await context.db.patch("subAgentRuns", receipt.runId, { toolCallId: "call-lead" }));

    return receipt;
};

describe("a host that does not answer", () => {
    it("fails a dispatch at once when the computer is offline, and tells the lead", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);
        await makeDeviceOffline(device);

        const dispatched = await dispatchFromLead(receipt.workerId, "call-2");

        expect(dispatched).toMatchObject({ state: "failed" });

        const failed = await runRow((dispatched as { runId: string }).runId);

        expect(failed).toMatchObject({ error: expect.stringMatching(NOT_ANSWERED), status: "failed" });
        expect(failed.resultPostedAt).toBeDefined();
        expect((await leadMessages()).join(",")).toMatch(NOT_ANSWERED);
        // Nothing queued for a host that may not return.
        expect(await sendCalls()).toHaveLength(1);
    });

    it("fails the run when the claim window closes on a send nobody took", async () => {
        const device = await pairedDevice();
        const receipt = await dispatchWithLead(device);
        const [call] = await sendCalls();

        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 120_000);
        await run(async (context) => await context.runMutation((await import("../acp/calls")).checkAcpCall, { callId: call!._id }));

        expect(await runRow(receipt.runId)).toMatchObject({ error: expect.stringMatching(NOT_ANSWERED), status: "failed" });
        expect((await leadMessages()).join(",")).toMatch(NOT_ANSWERED);
    });
});

describe("who may reach a host worker", () => {
    it("refuses a headless run, and an unattended or outside source, charging nothing", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);

        const before = await runLimitRows();

        for (const [index, extra] of [
            { headless: true },
            { dispatchedBy: "trigger" },
            { dispatchedBy: "messenger" },
            { dispatchedBy: "outside_agent" },
        ].entries()) {
            const dispatched = await dispatchFromLead(receipt.workerId, `call-h${String(index)}`, extra);

            expect(dispatched).toMatchObject({ error: expect.any(String) });
        }

        expect(await table("subAgentRuns")).toHaveLength(1);
        expect(await sendCalls()).toHaveLength(1);
        expect(await runLimitRows()).toEqual(before);
    });

    it("says a person is needed for a headless dispatch", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);

        expect(await dispatchFromLead(receipt.workerId, "call-h", { headless: true })).toMatchObject({ error: expect.stringMatching(NEEDS_A_PERSON) });
    });

    it("refuses a different runner for an existing worker", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);

        const refused = await dispatchFromLead(receipt.workerId, "call-r", {
            runner: { agentKey: "claude", deviceId: "other-device", folderId: "f1", kind: "host" },
        });

        expect(refused).toMatchObject({ error: expect.any(String) });

        // The same computer is not enough: the agent and the folder are part of the runner.
        for (const [index, pair] of [
            { agentKey: "codex", folderId: "f1" },
            { agentKey: "claude", folderId: "f2" },
        ].entries()) {
            expect(
                await dispatchFromLead(receipt.workerId, `call-r${String(index)}`, { runner: { ...pair, deviceId: device.deviceId, kind: "host" } }),
            ).toMatchObject({
                error: expect.stringMatching(KEEPS_RUNNER),
            });
        }

        expect(await sendCalls()).toHaveLength(1);
    });
});

describe("a worker the lead created on a computer", () => {
    it("takes the lead's next message: the lead's own tool names are not a tool list it was given", async () => {
        const device = await pairedDevice();
        const first = (await run(
            async (context) =>
                await functions.dispatchWorkerRun(context, {
                    leadTools: ["webSearch"],
                    parentThreadId: leadId,
                    runner: { agentKey: "claude", deviceId: device.deviceId, folderId: "f1", kind: "host" },
                    task: "First",
                    toolCallId: "call-new",
                    userId: OWNER,
                }),
        )) as { runId: string };
        const workerId = (await runRow(first.runId)).childThreadId as string;

        await sessionOpen(device, workerId);
        await finishTurn(device, workerId);

        expect(await dispatchFromLead(workerId, "call-next")).not.toHaveProperty("error");
    });
});

describe("activity and waiting on a person", () => {
    it("reads a host run's activity from its host events, and pauses the clock while it waits on a permission", async () => {
        vi.spyOn(Date, "now").mockReturnValue(NOW);
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await hostTurn(device, receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: "working" },
        ]);

        const view = (await as(OWNER).query(functions.getWorker as never, { workerId: receipt.workerId } as never)) as Row;

        expect(view.lastActivityAt).toBe(NOW);

        // Quiet since before the window, but the agent has just written: not stale.
        const started = await runRow(receipt.runId);

        await run(async (context) => await context.db.patch("subAgentRuns", receipt.runId, { startedAt: Date.now() - SUB_AGENT_STALE_MS - 1 }));
        await run(async (context) => await functions.reapSubAgentRun(context, receipt.runId as never, Date.now()));
        expect(await runRow(receipt.runId)).toMatchObject({ status: "running" });
        expect(started.status).toBe("running");

        // It then waits on a person: no notice, and not reaped however long it is quiet.
        const stream = await liveStream(receipt.workerId);

        await run(async (context) => await context.db.patch("persistentStreams", stream._id, { hostPendingPermissions: ["req-1"] }));

        const waiting = (await as(OWNER).query(functions.getWorker as never, { workerId: receipt.workerId } as never)) as Row;

        expect(waiting.lastActivityAt).toBeNull();
        await run(async (context) => await functions.reapSubAgentRun(context, receipt.runId as never, Date.now() + SUB_AGENT_STALE_MS * 3));
        expect(await runRow(receipt.runId)).toMatchObject({ status: "running" });
    });

    it("lets only the reaper of the run's latest claim act, so a run put back and claimed again has one chain", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const { startedAt } = await runRow(receipt.runId);
        const late = Date.now() + SUB_AGENT_STALE_MS + 1000;

        // An earlier claim's reaper does nothing, however late it fires.
        await run(async (context) => await functions.reapSubAgentRun(context, receipt.runId as never, late, (startedAt as number) - 1));
        expect(await runRow(receipt.runId)).toMatchObject({ status: "running" });

        await run(async (context) => await functions.reapSubAgentRun(context, receipt.runId as never, late, startedAt as number));
        expect(await runRow(receipt.runId)).toMatchObject({ status: "failed" });
    });

    it("keeps a turn alive whose host is only sending keepalives, and fails one silent on both clocks", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const session = await sessionOf(receipt.workerId);

        // No chunk since the turn began (one long tool call), but the desktop's keepalive moved the session's clock.
        await run(async (context) => await context.db.patch("subAgentRuns", receipt.runId as never, { startedAt: Date.now() - SUB_AGENT_STALE_MS - 1 }));
        await run(async (context) => await context.db.patch("acpSessions", session._id as never, { lastEventAt: Date.now() - 60_000 }));
        await run(async (context) => await functions.reapSubAgentRun(context, receipt.runId as never, Date.now()));
        expect(await runRow(receipt.runId)).toMatchObject({ status: "running" });

        // The same turn with both clocks past the window is stuck.
        await run(async (context) => await context.db.patch("acpSessions", session._id as never, { lastEventAt: Date.now() - SUB_AGENT_STALE_MS - 60_000 }));
        await run(async (context) => await functions.reapSubAgentRun(context, receipt.runId as never, Date.now()));
        expect(await runRow(receipt.runId)).toMatchObject({ status: "failed" });
    });

    it("reads the activity of the thread's current session, not of an ended one from before a switch", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const { _id, ...old } = await sessionOf(receipt.workerId);

        delete old._creationTime;

        // The earlier session ended just now; the current one (made after it) was last heard from earlier.
        const currentAt = Date.now() - 600_000;

        // The view shows the later of the run's start and its host's last event.
        await run(async (context) => await context.db.patch("subAgentRuns", receipt.runId as never, { startedAt: currentAt - 600_000 }));
        await run(async (context) => await context.db.patch("acpSessions", _id as never, { lastEventAt: Date.now() - 1000, status: "ended" }));
        await run(
            async (context) =>
                await context.db.insert("acpSessions", {
                    ...old,
                    hostSessionId: `${String(old.hostSessionId)}-next`,
                    lastEventAt: currentAt,
                    status: "idle",
                }),
        );

        const view = (await as(OWNER).query(functions.getWorker as never, { workerId: receipt.workerId } as never)) as Row;

        expect(view.lastActivityAt).toBe(currentAt);
    });

    it("fails a host run that has been silent for the whole window", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await run(async (context) => await functions.reapSubAgentRun(context, receipt.runId as never, Date.now() + SUB_AGENT_STALE_MS + 1000));

        expect(await runRow(receipt.runId)).toMatchObject({ status: "failed" });
        // The turn it left running is ended with it.
        expect((await get((await liveStreamOrEnded(receipt.workerId))._id)).hostState).toBe("ended");
    });
});

const liveStreamOrEnded = async (workerId: string): Promise<Row> => ((await table("persistentStreams", { threadId: workerId })) as Row[])[0]!;

describe("stopping a host run", () => {
    it("stops the turn on the computer and lets the next message go at once", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromUser(receipt.workerId, "second");

        await as(OWNER).mutation(
            functions.stopWorker as never,
            { clientId: "stop-1", runId: receipt.runId, scope: "current", workerId: receipt.workerId } as never,
        );

        expect(await runRow(receipt.runId)).toMatchObject({ status: "cancelled" });
        expect((await table("persistentStreams", { threadId: receipt.workerId }))[0]).toMatchObject({ hostState: "ended" });
        const cancels = await table("deviceCalls", { toolName: "acp_cancel" });

        expect(cancels).toHaveLength(1);
        // A worker's stop leaves what waits behind the turn on the computer; the flag is inside the signed envelope.
        expect(JSON.parse(cancels[0]!.envelope as string).input).toMatchObject({ keepQueue: true });
        // The loop is gone, so the queue is not held for it.
        expect(await runRow(queued.runId)).toMatchObject({ status: "running" });
    });
});

describe("a Stop in the worker's own thread", () => {
    it("leaves the thread running when the stop starts the next queued message", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromUser(receipt.workerId, "second");
        const { stopActiveForThread } = await import("../chat/streaming/persistent/library");

        await run(async (context) => await context.runMutation(stopActiveForThread, { threadId: receipt.workerId }));

        expect(await runRow(queued.runId)).toMatchObject({ status: "running" });
        // The next message is live on the computer, so the thread must keep its Stop control.
        expect((await get(receipt.workerId)).status).toBe("running");
        // The cancel keeps what waits behind the turn: the next message's send is signed in the same transaction, and
        // the computer may apply it first, so a cancel that dropped the queue would drop that message.
        const cancels = await table("deviceCalls", { toolName: "acp_cancel" });

        expect(JSON.parse(cancels[0]!.envelope as string).input).toMatchObject({ keepQueue: true });
    });
});

describe("a worker's thread that is deleted", () => {
    it("ends the run that was waiting on its turn", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromUser(receipt.workerId, "second");
        const { endHostThread } = await import("../acp/lib/thread-removed");

        await run(async (context) => await endHostThread(context, await context.db.get("threads", receipt.workerId), Date.now()));

        expect(await runRow(receipt.runId)).toMatchObject({ status: "cancelled" });
        // The message behind it is not started on a thread that is going: no second send, no new stream.
        expect(await runRow(queued.runId)).toMatchObject({ status: "cancelled" });
        expect(await sendCalls()).toHaveLength(1);
        expect(await table("persistentStreams", { threadId: receipt.workerId })).toHaveLength(1);
        expect((await table("persistentStreams", { threadId: receipt.workerId }))[0]).toMatchObject({ hostState: "ended" });
    });
});

describe("an account that is deleted with host workers", () => {
    it("ends the running and the queued run and withdraws the send the computer has not taken", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);
        const { deleteUserThreadCascade } = await import("../gdpr/steps/deletion-steps");

        // The first message is still undelivered (no `session_open` yet), and a second waits behind the turn.
        const queued = await dispatchFromUser(receipt.workerId, "second");

        for (let round = 0; round < 10; round += 1) {
            const { hasMore } = (await run(async (context) => await context.runMutation(deleteUserThreadCascade, { userId: OWNER }))) as { hasMore: boolean };

            if (!hasMore) {
                break;
            }
        }

        const runs = await table("subAgentRuns");

        expect(runs.filter((row) => row.status === "queued" || row.status === "running")).toHaveLength(0);
        expect(await runRow(receipt.runId)).toMatchObject({ status: "cancelled" });
        expect(await runRow(queued.runId)).toMatchObject({ status: "cancelled" });
        expect((await sendCalls()).filter((call) => call.status === "pending")).toHaveLength(0);
        expect((await table("persistentStreams", { threadId: receipt.workerId }))[0]).toMatchObject({ hostState: "ended" });
        expect(await sessionOf(receipt.workerId)).toMatchObject({ status: "ended" });
    });
});

describe("the worker's thread", () => {
    it("takes no message through /hosts/send", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);

        const result = await run(
            async (context) =>
                await context.runMutation(send.sendToHost, { plan: "free", requestId: "r1", text: "hi", threadId: receipt.workerId, userId: OWNER }),
        );

        expect(result.outcome).toBe("worker_thread");
        expect(remote).toBeDefined();
    });
});

describe("a session that closes with runs behind its turn", () => {
    it("fails the queued run at once and sends nothing more to the closing session", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromUser(receipt.workerId, "second");

        expect(queued.state).toBe("queued");
        expect(await sendCalls()).toHaveLength(1);

        await closeSession(device, receipt.workerId);

        expect(await runRow(receipt.runId)).toMatchObject({ status: "failed" });
        expect(await runRow(queued.runId)).toMatchObject({ error: expect.stringMatching(SESSION_ENDED), status: "failed" });
        expect(await sendCalls()).toHaveLength(1);
        expect((await table("persistentStreams", { threadId: receipt.workerId })).filter((stream) => stream.hostState !== "ended")).toHaveLength(0);
        expect((await sessionOf(receipt.workerId)).status).toBe("ended");
    });
});

/** Fills the computer's open `acp_*` call budget (`MAX_OPEN_ACP_CALLS_PER_DEVICE`) with calls nobody has answered yet. */
const fillOpenCalls = async (device: Device): Promise<string[]> =>
    await run(async (context) => {
        const ids: string[] = [];

        for (let index = 0; index < MAX_OPEN_ACP_CALLS_PER_DEVICE; index += 1) {
            ids.push(
                await context.db.insert("deviceCalls", {
                    createdAt: Date.now(),
                    deadline: Date.now() + 600_000,
                    deviceId: device.deviceId,
                    deviceName: "Laptop",
                    envelope: "",
                    input: "{}",
                    signature: "",
                    status: "claimed",
                    taintedBy: [],
                    threadId: leadId,
                    toolName: "acp_send",
                    userId: OWNER,
                }),
            );
        }

        return ids;
    });

const freeOpenCalls = async (ids: string[]) =>
    await run(async (context) => {
        for (const id of ids) {
            await context.db.patch("deviceCalls", id, { status: "completed" });
        }
    });

const retryStart = async (runId: string) => await run(async (context) => await context.runMutation(functions.retryHostRunStart, { runId }));

const BUSY = /computer is busy/iu;

/** The `acp_send` calls that were signed for a run (the filler rows have no envelope). */
const sentCalls = async (): Promise<Row[]> => (await sendCalls()).filter((call) => call.envelope !== "");

describe("a queued message that meets a busy computer", () => {
    /** A worker with a message queued behind its running turn, and the computer's call budget spent when that turn ends. */
    const queuedBehindBusyComputer = async (extra: Row = {}) => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromLead(receipt.workerId, "call-2", extra);

        expect(queued).toMatchObject({ state: "queued" });

        const filler = await fillOpenCalls(device);

        await finishTurn(device, receipt.workerId);

        return { device, filler, receipt, runId: (queued as { runId: string }).runId };
    };

    it("stays queued and tells the lead nothing, instead of failing", async () => {
        const { runId } = await queuedBehindBusyComputer();
        const waiting = await runRow(runId);

        expect(waiting).toMatchObject({ hostStartAttempts: 1, status: "queued" });
        expect(waiting.startedAt).toBeUndefined();
        expect(waiting.error).toBeUndefined();
        expect((await leadMessages()).join(",")).not.toMatch(BUSY);
        expect(await sentCalls()).toHaveLength(1);
    });

    it("starts when the computer has room again, once", async () => {
        const { filler, runId } = await queuedBehindBusyComputer();

        await freeOpenCalls(filler);
        await retryStart(runId);

        expect(await runRow(runId)).toMatchObject({ status: "running" });
        expect(await sentCalls()).toHaveLength(2);

        await retryStart(runId);

        expect(await sentCalls()).toHaveLength(2);
    });

    it("keeps the messages behind it queued, not started ahead of it", async () => {
        const { filler, receipt, runId } = await queuedBehindBusyComputer();
        const third = await dispatchFromUser(receipt.workerId, "third");

        expect(third.state).toBe("queued");
        await retryStart(runId);
        await retryStart(third.runId);

        expect(await runRow(runId)).toMatchObject({ hostStartAttempts: 2, status: "queued" });
        expect(await runRow(third.runId)).toMatchObject({ status: "queued" });
        expect(await sentCalls()).toHaveLength(1);

        await freeOpenCalls(filler);
        await retryStart(runId);

        expect(await runRow(runId)).toMatchObject({ status: "running" });
        expect(await runRow(third.runId)).toMatchObject({ status: "queued" });
    });

    it("fails once, with the busy message, after the last attempt", async () => {
        const { runId } = await queuedBehindBusyComputer();

        for (let attempt = 1; attempt < HOST_START_MAX_ATTEMPTS; attempt += 1) {
            expect(await runRow(runId)).toMatchObject({ status: "queued" });
            await retryStart(runId);
        }

        expect(await runRow(runId)).toMatchObject({ error: expect.stringMatching(BUSY), status: "failed" });

        await retryStart(runId);

        expect((await leadMessages()).filter((message) => BUSY.test(message))).toHaveLength(1);
        expect(await sentCalls()).toHaveLength(1);
    });

    it("keeps waiting, past the attempt cap, while a turn from the desktop window holds the session, and starts once it ends", async () => {
        const { filler, receipt, runId } = await queuedBehindBusyComputer();
        const ended: Row = { ...(await table("persistentStreams", { threadId: receipt.workerId }))[0] };

        delete ended._creationTime;
        delete ended._id;

        await freeOpenCalls(filler);

        const holder = await run(async (context) => await context.db.insert("persistentStreams", { ...ended, hostState: "running", status: "streaming" }));

        for (let attempt = 0; attempt < HOST_START_MAX_ATTEMPTS + 3; attempt += 1) {
            await retryStart(runId);
        }

        // The wait for the person's turn is not counted: only the one budget refusal before it is.
        expect(await runRow(runId)).toMatchObject({ hostStartAttempts: 1, status: "queued" });
        expect((await runRow(runId)).error).toBeUndefined();
        expect(await sentCalls()).toHaveLength(1);

        await run(async (context) => await context.db.patch("persistentStreams", holder, { hostState: "ended", status: "done" }));
        await retryStart(runId);

        expect(await runRow(runId)).toMatchObject({ status: "running" });
        expect(await sentCalls()).toHaveLength(2);
    });

    it("fails at once when the refusal is final: the agent's session has ended", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const queued = (await dispatchFromLead(receipt.workerId, "call-2")) as { runId: string };

        await fillOpenCalls(device);
        await closeSession(device, receipt.workerId);

        const failed = await runRow(queued.runId);

        expect(failed).toMatchObject({ error: expect.stringMatching(SESSION_ENDED), status: "failed" });
        expect(failed.hostStartAttempts).toBeUndefined();
        expect((await leadMessages()).filter((message) => SESSION_ENDED.test(message))).toHaveLength(1);
    });
});

describe("two workers started on one computer back to back", () => {
    it("holds the second's first message until the computer has room, instead of failing it", async () => {
        const device = await pairedDevice();
        const first = await createHostWorker(device);
        const second = await createHostWorker(device, { clientId: "make-2", name: "Second", task: "Second job" });

        expect(first.state).toBe("running");
        expect(second.state).toBe("queued");
        expect(await runRow(second.runId)).toMatchObject({ hostStartAttempts: 1, status: "queued" });
        expect((await leadMessages()).join(",")).not.toMatch(BUSY);

        await freeOpenCalls((await table("deviceCalls")).map((call) => call._id as string));
        await retryStart(second.runId);

        expect(await runRow(second.runId)).toMatchObject({ status: "running" });
        expect(await sentCalls()).toHaveLength(2);
    });
});

describe("which conversations may reach a computer", () => {
    const createFrom = async (lead: string, device: Device) =>
        await as(OWNER).mutation(functions.createWorker as never, hostWorker(device, { leadThreadId: lead }) as never);

    it("refuses a group, a shared, a public and a messenger conversation, creating nothing", async () => {
        const device = await pairedDevice();
        const group = await newThread({ groupChat: { mode: "parallel", participants: [] } });
        const shared = await newThread();
        const published = await newThread({ isPublic: true });
        const messenger = await newThread({ externalThreadId: "tg-1" });

        await run(
            async (context) =>
                await context.db.insert("threadAccess", {
                    grantedAt: 0,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    threadId: shared,
                    userId: "user-guest",
                } as never),
        );

        for (const lead of [group, shared, published, messenger]) {
            await expect(createFrom(lead, device)).rejects.toMatchObject({ message: expect.stringMatching(REFUSED_THREAD) });
        }

        expect(await table("subAgentRuns")).toHaveLength(0);
        expect(await table("acpSessions")).toHaveLength(0);
        expect(await table("deviceCalls")).toHaveLength(0);
    });

    it("lets a conversation the user owns alone create one", async () => {
        const device = await pairedDevice();

        expect(await createFrom(leadId, device)).toMatchObject({ state: "running" });
    });

    it("refuses a message to an existing host worker once the lead is shared", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await finishTurn(device, receipt.workerId);
        await run(
            async (context) =>
                await context.db.insert("threadAccess", {
                    grantedAt: 0,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    threadId: leadId,
                    userId: "user-guest",
                } as never),
        );

        expect(await dispatchFromLead(receipt.workerId, "call-shared")).toMatchObject({ error: expect.stringMatching(REFUSED_THREAD) });
        expect(await sendCalls()).toHaveLength(1);
    });
});

describe("a turn that ends from this side with a message waiting behind it", () => {
    /** The signed calls to the computer, in the order they were made. */
    const callOrder = async (): Promise<string[]> =>
        (await table("deviceCalls"))
            .filter((call) => call.toolName === "acp_send" || call.toolName === "acp_cancel")
            .toSorted((a, b) => a._creationTime - b._creationTime)
            .map((call) => call.toolName as string);

    let paired: Device | undefined;
    const deviceOf = async (_workerId: string): Promise<Device> => paired!;

    const runningWithOneBehind = async () => {
        const device = await pairedDevice();

        paired = device;
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);
        await dispatchFromUser(receipt.workerId, "second");

        return { receipt, stream: await liveStream(receipt.workerId) };
    };

    it("tells the computer to cancel the stopped turn before it sends the next message", async () => {
        const { stream } = await runningWithOneBehind();
        const { stopHostTurn } = await import("../acp/lib/finish");

        await run(async (context) => await stopHostTurn(context, await context.db.get("persistentStreams", stream._id), Date.now()));

        expect(await callOrder()).toEqual(["acp_send", "acp_cancel", "acp_send"]);
    });

    it("tells the computer to cancel a timed-out turn before it sends the next message", async () => {
        const { receipt } = await runningWithOneBehind();

        // The computer took the prompt and went quiet: a turn it never acknowledged is withdrawn instead, with no cancel.
        await hostTurn(await deviceOf(receipt.workerId), receipt.workerId, [
            { kind: "turn_start", text: "x" },
            { kind: "text", text: "working" },
        ]);

        const stream = await liveStream(receipt.workerId);
        const { expireHostStream } = await import("../acp/lib/reap");

        await run(async (context) => await expireHostStream(context, await context.db.get("persistentStreams", stream._id), Date.now()));

        expect(await callOrder()).toEqual(["acp_send", "acp_cancel", "acp_send"]);
    });
});

describe("a host run that waits while the lead changes", () => {
    it("fails the queued run when the lead was shared in the meantime, sending nothing", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromUser(receipt.workerId, "second");

        expect(queued.state).toBe("queued");
        await run(
            async (context) =>
                await context.db.insert("threadAccess", {
                    grantedAt: 0,
                    grantedBy: OWNER,
                    ownerId: OWNER,
                    permission: "read",
                    threadId: leadId,
                    userId: "user-guest",
                } as never),
        );
        await finishTurn(device, receipt.workerId);

        expect(await runRow(queued.runId)).toMatchObject({ error: expect.stringMatching(REFUSED_THREAD), status: "failed" });
        expect(await sendCalls()).toHaveLength(1);
    });

    it("fails the queued run when the computer was limited to other projects in the meantime, sending nothing", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const queued = await dispatchFromUser(receipt.workerId, "second");

        expect(queued.state).toBe("queued");
        await run(async (context) => {
            const project = await context.db.insert("projects", { createdAt: 0, title: "Other", userId: OWNER });

            await context.db.patch("devices", device.deviceId, { projectIds: [project] });
        });
        await finishTurn(device, receipt.workerId);

        expect(await runRow(queued.runId)).toMatchObject({ error: expect.stringMatching(HOST_OUT_OF_SCOPE), status: "failed" });
        expect(await sendCalls()).toHaveLength(1);
    });
});

describe("a worker that is deleted or loses its prompt", () => {
    it("withdraws a send the computer has not taken when the person presses Stop", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);
        const { stopActiveForThread } = await import("../chat/streaming/persistent/library");

        await run(async (context) => await context.runMutation(stopActiveForThread, { threadId: receipt.workerId }));

        const [call] = await sendCalls();

        expect(call).toMatchObject({ status: "expired" });
    });

    it("withdraws the send the computer has not taken, so it cannot run after the delete", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);
        const { endHostThread } = await import("../acp/lib/thread-removed");

        await run(async (context) => await endHostThread(context, await context.db.get("threads", receipt.workerId), Date.now()));

        const [call] = await sendCalls();

        expect(call).toMatchObject({ status: "expired" });
    });

    it("reports what the agent wrote even when the prompt message was deleted meanwhile", async () => {
        const device = await pairedDevice();
        const receipt = await createHostWorker(device);

        await sessionOpen(device, receipt.workerId);

        const stream = await liveStream(receipt.workerId);

        await run(async (context) => await context.db.delete("messages", stream.messageId));
        await finishTurn(device, receipt.workerId, "Fixed it anyway.");

        expect(await runRow(receipt.runId)).toMatchObject({ result: expect.stringContaining("Fixed it anyway."), status: "succeeded" });
    });
});
