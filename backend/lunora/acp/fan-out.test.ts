/**
 * One message to several coding agents: each start is refused in exactly the cases a start of one agent is (and where it could have no worktree), a refusal
 * leaves nothing behind, and what does start is in a worktree or nowhere, with the message as its first turn.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MIN_DEVICE_PROTOCOL, MIN_START_MODEL_PROTOCOL, MIN_WORKTREE_ONLY_PROTOCOL } from "../devices/lib/constants";
import { signedIn } from "../../test/signed-in";

const { activeOrganization, sessionFrom } = vi.hoisted(() => {
    const active = { current: null as null | { id: string; name: string; role: string; slug: null } };

    return {
        activeOrganization: active,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: active.current, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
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
const { signDevicePayload } = await import("../devices/lib/signing");
const { applyHostEvents, recordOpenedRunner } = await import("./ingest");
const { getRun, listAgentModels, startHostChat } = await import("./fan-out");
const { getHostSession } = await import("./functions");
const { openHostSession } = await import("./lib/start-session");
const { WORKTREE_UNAVAILABLE_NOTICE } = await import("./lib/worktree");
const remote = await import("./remote");

registerModule(registry, "acp_calls", await import("./calls"));
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

// Scheduled by an open: the harness lists the job under the path it is given below.
registry.delete("acp_ingest:recordOpenedRunner");

type Row = Record<string, any>;

const FAN_OUT = "11111111-2222-4333-8444-555555555555";
const OFFERS = ["claude", "codex", "gemini", "other"].flatMap((agentKey) =>
    ["f1", "f2"].map((folderId) => {
        return { agentKey, agentLabel: agentKey, folderId, folderLabel: folderId, worktrees: true, worktreesLeft: 7 };
    }),
);

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;
let deviceId: string;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;
const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({ where });

        return page as Row[];
    });
const insertUser = async (): Promise<string> =>
    await run(
        async (ctx) =>
            (await ctx.db.insert("user", {
                createdAt: 0,
                email: `u${String(Math.random())}@example.com`,
                emailVerified: true,
                name: "U",
                updatedAt: 0,
            })) as string,
    );

const pair = async (userId: string): Promise<string> => {
    const made = (await signedIn(harness, userId).mutation(devices.registerDevice as never, { name: "Laptop", platform: "linux" } as never)) as {
        deviceId: string;
        secret: string;
    };
    const payload = JSON.stringify({
        acpOffers: OFFERS,
        deviceId: made.deviceId,
        issuedAt: Date.now() + 1,
        kind: "manifest",
        protocol: MIN_WORKTREE_ONLY_PROTOCOL,
        tools: [],
        v: 1,
    });

    await signedIn(harness, userId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId: made.deviceId, payload, signature: await signDevicePayload(made.secret, "manifest", payload) } as never,
    );

    return made.deviceId;
};

const patchDevice = async (fields: Row): Promise<void> => {
    await run(async (ctx) => await ctx.db.patch("devices", deviceId as never, fields));
};

/** The computer takes three open calls at a time: a test that starts several makes room between them, as the computer does. */
const clearCalls = async (): Promise<void> => {
    const calls = await rows("deviceCalls");

    for (const call of calls) {
        await run(async (ctx) => await ctx.db.delete("deviceCalls", call._id));
    }
};

const fillCalls = async (count: number): Promise<void> => {
    const now = Date.now();

    for (let index = 0; index < count; index += 1) {
        await run(
            async (ctx) =>
                await ctx.db.insert("deviceCalls", {
                    createdAt: now,
                    deadline: now + 60_000,
                    deviceId,
                    deviceName: "Laptop",
                    envelope: "",
                    input: "",
                    signature: "",
                    status: "pending",
                    toolName: "acp_send",
                    userId: ownerId,
                }),
        );
    }
};

let clicks = 0;

const nextClick = (): string => {
    clicks += 1;

    return `click-${String(clicks)}`;
};

const single = async (extra: Row = {}): Promise<unknown> =>
    await signedIn(harness, ownerId).mutation(
        remote.startHostSession as never,
        { agentKey: "claude", clientId: nextClick(), deviceId, folderId: "f1", ...extra } as never,
    );
const several = async (extra: Row = {}): Promise<{ started: boolean; threadId?: string }> =>
    (await signedIn(harness, ownerId).mutation(
        startHostChat as never,
        { agentKey: "claude", clientId: nextClick(), deviceId, fanOutId: FAN_OUT, folderId: "f1", text: "fix the bug", ...extra } as never,
    )) as { started: boolean; threadId?: string };

const refusalOf = async (started: Promise<unknown>): Promise<{ code: unknown; message: string; reason: unknown }> => {
    try {
        await started;
    } catch (error) {
        const { code, data, message } = error as { code?: unknown; data?: { code?: unknown }; message: string };

        return { code, message, reason: data?.code };
    }

    throw new Error("It started");
};

beforeEach(async () => {
    harness = lunoraTest(schema as never, { functions: { "acp_ingest:recordOpenedRunner": recordOpenedRunner } } as never);
    ownerId = await insertUser();
    deviceId = await pair(ownerId);
});

afterEach(() => {
    activeOrganization.current = null;
    harness.close();
});

/** The computer opened the session, in the worktree it made for it. */
const opens = async (sessionId: string): Promise<void> => {
    const event = { agentKey: "claude", agentLabel: "claude", folderId: "f1", folderLabel: "f1", kind: "session_open", worktree: { branch: "neore/0a1b2c3d" } };

    await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId, events: [event], sessionId }));
};

/** Everything a start writes, so a refused one can be shown to have written none of it. */
const written = async (): Promise<number[]> => {
    const tables = ["threads", "acpSessions", "messages", "persistentStreams", "deviceCalls", "idempotencyClaims"];
    const counts = await Promise.all(tables.map(async (table) => await rows(table)));

    return counts.map((found) => found.length);
};

/** The argument a refusal names. */
const NAMES_TAINT = /taint/u;

describe("a start that is one of several", () => {
    it.each<[string, () => Promise<Row>]>([
        [
            "a folder that was not approved",
            async () => {
                return { folderId: "elsewhere" };
            },
        ],
        [
            "an agent that was not approved",
            async () => {
                return { agentKey: "unknown" };
            },
        ],
        [
            "another person's computer",
            async () => {
                return { deviceId: await pair(await insertUser()) };
            },
        ],
        [
            "a computer that is not online",
            async () => {
                await patchDevice({ lastSeenAt: 1 });

                return {};
            },
        ],
        [
            "a computer with an app too old for any call",
            async () => {
                await patchDevice({ hostProtocol: MIN_DEVICE_PROTOCOL - 1 });

                return {};
            },
        ],
        [
            "a computer with no room for another call",
            async () => {
                await fillCalls(3);

                return {};
            },
        ],
        [
            "a computer limited to projects, in none of them",
            async () => {
                await patchDevice({ projectIds: [] });

                return {};
            },
        ],
        [
            "a project of somebody else",
            async () => {
                const stranger = await insertUser();

                return { projectId: await run(async (ctx) => await ctx.db.insert("projects", { createdAt: 0, title: "Theirs", userId: stranger })) };
            },
        ],
        [
            "an organization that allows no agent on a computer",
            async () => {
                activeOrganization.current = { id: "org-a", name: "A", role: "member", slug: null };
                await run(async (ctx) => {
                    await ctx.db.insert("member", { createdAt: 0, organizationId: "org-a", role: "member", userId: ownerId });
                    await ctx.db.insert("organizationPolicies", {
                        document: JSON.stringify({ permissionCap: "ask", schemaVersion: 1 }),
                        organizationId: "org-a",
                        revision: 1,
                        schemaVersion: 1,
                        updatedAt: 1,
                    });
                });

                return {};
            },
        ],
        [
            "an organization the person has left",
            async () => {
                activeOrganization.current = { id: "org-gone", name: "Gone", role: "member", slug: null };

                return {};
            },
        ],
    ])("is refused for %s as a start of one is, and leaves nothing behind", async (_name, arrange) => {
        const extra = await arrange();
        const before = await written();
        const one = await refusalOf(single(extra));

        expect(await refusalOf(several(extra))).toStrictEqual(one);
        expect(await written()).toStrictEqual(before);
    });

    it.each<[string, string, Row, Row]>([
        ["the folder's worktrees are off", "HOST_START_WORKTREES_OFF", { worktreeFolders: ["f2"] }, {}],
        ["the app cannot be told to use nothing but a worktree", "HOST_START_OUTDATED", { hostProtocol: MIN_WORKTREE_ONLY_PROTOCOL - 1 }, {}],
        ["the computer is a server", "HOST_START_NO_WORKTREES_HERE", { transport: "ssh" }, {}],
        ["the message is too long", "HOST_START_TOO_LARGE", {}, { text: "x".repeat(30_001) }],
        ["the message is nothing but hidden characters", "HOST_START_EMPTY", {}, { text: "\u{200B}\u{200B}" }],
    ])("is refused also when %s, and leaves nothing behind", async (_name, reason, device, extra) => {
        await patchDevice(device);

        const before = await written();

        await expect(refusalOf(several(extra))).resolves.toMatchObject({ reason });
        expect(await written()).toStrictEqual(before);
    });

    it("runs in a worktree or not at all, whatever the project's option says, and is handed the message in the same step", async () => {
        const { started, threadId } = await several();
        const [session] = await rows("acpSessions");
        const calls = await rows("deviceCalls");
        const inputOf = (tool: string): Row => (JSON.parse(calls.find((call) => call.toolName === tool)?.envelope as string) as { input: Row }).input;

        expect(started).toBe(true);
        expect(session).toMatchObject({ agentKey: "claude", fanOutId: FAN_OUT, status: "starting", threadId });
        expect(inputOf("acp_start").worktree).toStrictEqual({ id: session?.worktreeId, only: true });
        expect(inputOf("acp_send")).toMatchObject({ sessionId: session?.hostSessionId, text: "fix the bug" });
        await expect(rows("persistentStreams", { threadId })).resolves.toHaveLength(1);
    });

    it("is undone whole when there is room for the start and none for the message, and such a try costs nothing of the person's limit", async () => {
        await fillCalls(2);

        const before = await written();

        // More tries than a person has starts in a minute.
        for (let tries = 0; tries < 12; tries += 1) {
            await expect(refusalOf(several())).resolves.toMatchObject({ reason: "HOST_START_BUSY" });
        }

        expect(await written()).toStrictEqual(before);

        await clearCalls();
        await expect(several()).resolves.toMatchObject({ started: true });
    });

    it("answers a retry with the first try's chat and sends the message once", async () => {
        const first = await several({ clientId: "same" });

        await expect(several({ clientId: "same" })).resolves.toStrictEqual({ started: false, threadId: first.threadId });
        await expect(rows("deviceCalls", { toolName: "acp_send" })).resolves.toHaveLength(1);
    });

    it("takes three agents in one folder for one message, and no fourth", async () => {
        for (const agentKey of ["claude", "codex", "gemini"]) {
            await several({ agentKey });
            await clearCalls();
        }

        await expect(refusalOf(several({ agentKey: "other" }))).resolves.toMatchObject({ reason: "HOST_START_FAN_OUT_FULL" });
        await expect(rows("acpSessions", { fanOutId: FAN_OUT })).resolves.toHaveLength(3);
    });

    it("takes no agent in another folder than the first", async () => {
        await several();
        await clearCalls();

        await expect(refusalOf(several({ folderId: "f2" }))).resolves.toMatchObject({ reason: "HOST_START_FAILED" });
    });

    it("does not become the agent its project starts next: none of them was picked over the others", async () => {
        const projectId = await run(async (ctx) => (await ctx.db.insert("projects", { createdAt: 0, title: "Mine", userId: ownerId })) as string);
        const recorded = (): number => harness.scheduler.list().filter((job) => job.functionPath === "acp_ingest:recordOpenedRunner").length;
        const openNewest = async (): Promise<void> => {
            const sessions = await rows("acpSessions", { status: "starting" });

            await opens(sessions[0]?.hostSessionId as string);
            await clearCalls();
        };

        await several({ projectId });
        await openNewest();
        expect(recorded()).toBe(0);

        await single({ projectId });
        await openNewest();
        expect(recorded()).toBe(1);
    });

    it("keeps the mark of a message the person did not type", async () => {
        const { threadId } = await several({ draftFrom: "sharedPrompt", typed: true });
        const [message] = await rows("messages", { threadId });

        expect(JSON.stringify(message?.message)).toContain('"notTyped":{"draft":"sharedPrompt"}');
        expect(message?.typedHere).toBeUndefined();
    });

    it("carries word that strangers wrote in it, and is then not the person's own", async () => {
        const { threadId } = await several({ taint: "web", typed: true });
        const [message] = await rows("messages", { threadId });
        const [session] = await rows("acpSessions", { threadId });

        expect(session?.taintedBy).toEqual(["web"]);
        expect(message?.typedHere).toBeUndefined();
        await expect(several({ taint: "files" })).rejects.toThrow(NAMES_TAINT);
    });

    it.each([
        ["is marked as typed by its owner when the page says so", true],
        ["is not when an older page says nothing", undefined],
    ])("%s", async (_name, typed) => {
        const { threadId } = await several({ ...(typed && { typed }) });
        const [message] = await rows("messages", { threadId });

        expect(message?.typedHere).toBe(typed);
    });
});

describe("a later session of such a chat", () => {
    const next = async (threadId: string): Promise<unknown> =>
        await run(async (ctx) => {
            const device = await ctx.db.devices.findFirst({ where: { _id: deviceId } });

            return await openHostSession(
                ctx,
                {
                    device,
                    hostSessionId: `next-${nextClick()}`,
                    offer: OFFERS[0]!,
                    origin: undefined,
                    originPrompted: false,
                    threadId: threadId as never,
                    userId: ownerId,
                },
                ctx.now,
            );
        });

    it("still belongs to the message, and still takes nothing but a worktree", async () => {
        const { threadId } = await several();

        await clearCalls();
        await next(threadId as string);

        const sessions = await rows("acpSessions", { threadId });
        const [call] = await rows("deviceCalls", { toolName: "acp_start" });

        expect(sessions.map((session) => session.fanOutId)).toStrictEqual([FAN_OUT, FAN_OUT]);
        expect((JSON.parse(call?.envelope as string) as { input: Row }).input.worktree).toMatchObject({ only: true });
    });

    it("is refused on a computer that could open it in the folder itself, unless its worktree was made before", async () => {
        const { threadId } = await several();
        const [session] = await rows("acpSessions");

        await clearCalls();
        await patchDevice({ hostProtocol: MIN_WORKTREE_ONLY_PROTOCOL - 1 });
        await expect(next(threadId as string)).rejects.toThrow(WORKTREE_UNAVAILABLE_NOTICE);

        await opens(session?.hostSessionId as string);
        await next(threadId as string);

        const [call] = await rows("deviceCalls", { toolName: "acp_start" });

        expect((JSON.parse(call?.envelope as string) as { input: Row }).input.worktree).toStrictEqual({ branch: "neore/0a1b2c3d", id: session?.worktreeId });
    });
});

describe("the chats of one message", () => {
    const runOf = async (threadId: string | undefined, userId = ownerId): Promise<Row[]> =>
        (await signedIn(harness, userId).query(getRun as never, { threadId } as never)) as Row[];
    const startThree = async (): Promise<string[]> => {
        const ids: string[] = [];

        for (const agentKey of ["claude", "codex", "gemini"]) {
            const { threadId } = await several({ agentKey });

            ids.push(threadId as string);
            await clearCalls();
        }

        return ids;
    };
    const patch = async (table: string, where: Row, fields: Row): Promise<void> => {
        const found = await rows(table, where);

        await run(async (ctx) => await ctx.db.patch(table, found.at(-1)?._id, fields));
    };

    it("are the same from each of them, in the order they were started, with the turn that runs in each", async () => {
        const ids = await startThree();
        const seen = await runOf(ids[0]);

        expect(seen.map(({ agentLabel, threadId }) => [agentLabel, threadId])).toStrictEqual([
            ["claude", ids[0]],
            ["codex", ids[1]],
            ["gemini", ids[2]],
        ]);
        // Their agents open while the first message waits, and a Stop has to end both.
        expect(seen.every(({ isOpening, liveStreamId, state }) => isOpening === true && typeof liveStreamId === "string" && state === "working")).toBe(true);
        await expect(runOf(ids[2])).resolves.toStrictEqual(seen);
        await expect(signedIn(harness, ownerId).query(getHostSession as never, { threadId: ids[0] } as never)).resolves.toMatchObject({ isOneOfSeveral: true });
    });

    it("say where each stands, by its newest session, and leave out one in the trash", async () => {
        const [first, second, third] = await startThree();

        await patch("persistentStreams", { threadId: first }, { hostPendingPermissions: ["r1"] });
        await patch("persistentStreams", { threadId: second }, { status: "done" });
        await patch("acpSessions", { threadId: second }, { limitContinue: { at: 1, plan: "free", replyId: "r", token: "t" }, status: "idle" });
        await patch("threads", { _id: second }, { archivedAt: 1, status: "archived" });
        await patch("persistentStreams", { threadId: third }, { status: "error" });
        await patch("acpSessions", { threadId: third }, { openFailed: true, startFailure: "agent_signed_out", status: "ended" });

        await expect(runOf(first)).resolves.toMatchObject([
            { state: "waiting", threadId: first },
            { archived: true, continuesLater: true, state: "ready", threadId: second },
            { state: "not_started", threadId: third },
        ]);

        // It went on in a new session since, and the one before says nothing any more.
        const old = await rows("acpSessions", { threadId: third });

        await run(async (ctx) => {
            const { _creationTime, _id, ...session } = old[0] as Row;

            await ctx.db.insert("acpSessions", { ...session, hostSessionId: "again", openFailed: false, status: "starting" });
        });
        await patch("threads", { _id: first }, { deleted: true, deletedAt: 1 });
        await expect(runOf(third)).resolves.toMatchObject([{ threadId: second }, { state: "starting", threadId: third }]);
    });

    it.each([
        ["its app stopped", { stoppedBy: "app_stopped" }, "ready"],
        ["its agent did not open in time", { openFailed: true }, "ready"],
        ["its agent is signed out", { openFailed: true, startFailure: "agent_signed_out" }, "not_started"],
        ["its model is gone", { openFailed: true, startFailure: "model_gone" }, "not_started"],
        ["a person closed it", {}, "ended"],
    ])("say of an ended one whether the next message goes on with it: %s", async (_case, fields, state) => {
        const [first] = await startThree();

        await patch("persistentStreams", { threadId: first }, { status: "done" });
        await patch("acpSessions", { threadId: first }, { ...fields, status: "ended" });

        const [seen] = await runOf(first);

        expect(seen).toMatchObject({ state, threadId: first });
        expect(seen).not.toHaveProperty("isOpening");
        // The rule of the chat's own message box.
        await expect(signedIn(harness, ownerId).query(getHostSession as never, { threadId: first } as never)).resolves.toMatchObject(
            state === "ended" ? { status: "ended" } : { canReopen: true },
        );
    });

    it("do not stay behind opening agents when both the message and the start are stopped", async () => {
        const [first] = await startThree();
        const [{ liveStreamId }] = (await runOf(first)) as [Row];
        const stop = async (input: Row) => await signedIn(harness, ownerId).mutation(remote.cancelHostTurn as never, { ...input, threadId: first } as never);

        await expect(stop({ streamId: liveStreamId })).resolves.toStrictEqual({ cancelled: true, delivered: true });
        await expect(runOf(first)).resolves.toMatchObject([{ isOpening: true, state: "starting" }, {}, {}]);
        await expect(stop({ start: true })).resolves.toStrictEqual({ cancelled: true });

        const [seen] = await runOf(first);

        expect(seen).toMatchObject({ state: "ready" });
        expect(seen).not.toHaveProperty("isOpening");
        expect(seen).not.toHaveProperty("liveStreamId");
    });

    it("are nobody else's to read, and a chat started alone has none", async () => {
        const [first] = await startThree();
        const { threadId } = (await single()) as { threadId: string };

        await expect(runOf(first, await insertUser())).resolves.toStrictEqual([]);
        await expect(runOf(threadId)).resolves.toStrictEqual([]);
        await expect(runOf("nothing")).resolves.toStrictEqual([]);
    });
});

describe("what the device list says of a folder", () => {
    it("is why it cannot take several agents, by the rule their start is refused by, and how many worktrees it still takes", async () => {
        const folders = async (): Promise<Row[]> => {
            const [device] = (await signedIn(harness, ownerId).query(devices.listDevices as never, {} as never)) as { acpOffers: Row[] }[];

            return (
                device?.acpOffers
                    .filter((offer) => offer.agentKey === "claude")
                    .map(({ worktreeRefusal, worktreesLeft }) => {
                        return { worktreeRefusal, worktreesLeft };
                    }) ?? []
            );
        };

        await expect(folders()).resolves.toStrictEqual([
            { worktreeRefusal: undefined, worktreesLeft: 7 },
            { worktreeRefusal: undefined, worktreesLeft: 7 },
        ]);

        await patchDevice({ worktreeFolders: ["f1"] });
        await expect(folders()).resolves.toMatchObject([{ worktreeRefusal: undefined }, { worktreeRefusal: "worktrees_off" }]);
    });
});

describe("a start on a chosen model", () => {
    const CHOICES = [
        { name: "Opus", value: "opus" },
        { name: "Sonnet", value: "sonnet" },
    ];
    const OPTION = { category: "model", choices: CHOICES, currentValue: "opus", id: "model", name: "Model" };
    const REPORTED = { configOptions: [OPTION] };
    const SONNET = { optionId: "model", valueId: "sonnet" };

    /** What the agent of the newest session of `threadId` reported once it was open. */
    const reports = async (threadId: string, agentState: Row): Promise<void> => {
        const sessions = await rows("acpSessions", { threadId });

        await opens(sessions.at(-1)?.hostSessionId as string);
        await run(async (ctx) => await ctx.db.patch("acpSessions", sessions.at(-1)?._id, { agentState }));
        await clearCalls();
    };
    /** An ordinary chat of the agent on this computer, whose agent reported `agentState`. */
    const hasRun = async (agentState: Row = REPORTED): Promise<void> => {
        const { threadId } = (await single()) as { threadId: string };

        await reports(threadId, agentState);
    };
    const start = async (extra: Row = {}): Promise<string> => {
        const { threadId } = await several({ model: SONNET, ...extra });

        return threadId as string;
    };
    const signedModel = async (): Promise<unknown> => {
        const calls = await rows("deviceCalls", { toolName: "acp_start" });

        return (JSON.parse(calls.at(-1)?.envelope as string) as { input: Row }).input.model;
    };
    const fails = async (threadId: string, code: string): Promise<void> => {
        const sessions = await rows("acpSessions", { threadId });

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, { deviceId, events: [{ code, kind: "start_failed" }], sessionId: sessions.at(-1)?.hostSessionId }),
        );
    };
    const opensNext = async (threadId: string, agentKey = "claude"): Promise<unknown> => {
        await clearCalls();

        return await run(
            async (ctx) =>
                await openHostSession(
                    ctx,
                    {
                        device: await ctx.db.devices.findFirst({ where: { _id: deviceId } }),
                        hostSessionId: `next-${nextClick()}`,
                        offer: OFFERS.find((offer) => offer.agentKey === agentKey)!,
                        origin: undefined,
                        originPrompted: false,
                        threadId: threadId as never,
                        userId: ownerId,
                    },
                    ctx.now,
                ),
        );
    };
    const listed = async (userId = ownerId): Promise<Row[]> =>
        (await signedIn(harness, userId).query(listAgentModels as never, { deviceId } as never)) as Row[];
    const sessionView = async (threadId: string): Promise<Row> =>
        (await signedIn(harness, ownerId).query(getHostSession as never, { threadId } as never)) as Row;

    beforeEach(async () => {
        await patchDevice({ hostProtocol: MIN_START_MODEL_PROTOCOL });
    });

    it("signs the model onto the start, names the chat with it, and takes the same agent again on another one", async () => {
        await hasRun();

        const sonnet = await start();

        await expect(signedModel()).resolves.toStrictEqual(SONNET);
        await clearCalls();

        const opus = await start({ model: { optionId: "model", valueId: "opus" } });
        const threads = await rows("threads");

        expect(threads.filter(({ _id }) => _id === sonnet || _id === opus).map(({ title }) => title)).toStrictEqual([
            "claude (Sonnet) · f1",
            "claude (Opus) · f1",
        ]);
        await expect(sessionView(sonnet)).resolves.toMatchObject({ agentLabel: "claude", modelName: "Sonnet" });
    });

    it("signs nothing about a model when none was chosen, also for a computer that knows of it", async () => {
        await hasRun();
        await start({ model: undefined });

        await expect(signedModel()).resolves.toBeUndefined();
    });

    it.each<[string, string, Row, Row, Row]>([
        ["the agent never listed it", "HOST_START_MODEL_UNKNOWN", { configOptions: [OPTION] }, {}, { valueId: "haiku" }],
        ["it is a value of another option", "HOST_START_MODEL_UNKNOWN", { configOptions: [OPTION] }, {}, { optionId: "effort" }],
        ["that option is a permission mode", "HOST_START_MODEL_UNKNOWN", { configOptions: [{ ...OPTION, category: "mode" }] }, {}, {}],
        ["that option is filed under nothing", "HOST_START_MODEL_UNKNOWN", { configOptions: [{ ...OPTION, category: undefined }] }, {}, {}],
        [
            "the legacy modes list that option too",
            "HOST_START_MODEL_UNKNOWN",
            { configOptions: [OPTION], modes: { available: [{ id: "model", name: "All" }], current: "model" } },
            {},
            {},
        ],
        ["the app is older than such a start", "HOST_START_OUTDATED", { configOptions: [OPTION] }, { hostProtocol: MIN_START_MODEL_PROTOCOL - 1 }, {}],
    ])("is refused when %s, and leaves nothing behind", async (_name, reason, agentState, device, model) => {
        await hasRun(agentState);
        await patchDevice(device);

        const before = await written();

        await expect(refusalOf(start({ model: { ...SONNET, ...model } }))).resolves.toMatchObject({ reason });
        expect(await written()).toStrictEqual(before);
    });

    it("says in the chat that the agent did not take it, and asks for it again when the chat goes on", async () => {
        await hasRun();

        const threadId = await start();

        await fails(threadId, "model_refused");
        await expect(sessionView(threadId)).resolves.toMatchObject({ canReopen: true, modelName: "Sonnet", modelNotTaken: "refused", status: "ended" });

        await opensNext(threadId);
        await expect(signedModel()).resolves.toStrictEqual(SONNET);
    });

    it("goes on with the model the chat was on last, which the person can have changed in it, and with none for another agent", async () => {
        await hasRun();

        const threadId = await start();

        await reports(threadId, { configOptions: [{ ...OPTION, currentValue: "opus" }] });
        await expect(sessionView(threadId)).resolves.toMatchObject({ modelName: "Opus" });

        await opensNext(threadId, "codex");
        await expect(signedModel()).resolves.toBeUndefined();

        await opensNext(threadId);
        await expect(signedModel()).resolves.toStrictEqual({ optionId: "model", valueId: "opus" });
    });

    it("does not go on where an older app would start the default model", async () => {
        await hasRun();

        const threadId = await start();

        await patchDevice({ hostProtocol: MIN_START_MODEL_PROTOCOL - 1 });
        await expect(opensNext(threadId)).resolves.toStrictEqual({ error: "outdated" });
        await expect(rows("acpSessions", { threadId })).resolves.toHaveLength(1);
    });

    it("keeps a name within what a session stores, and the id in it whole, when two long ones are told apart", async () => {
        const long = "M".repeat(200);
        const ids = ["a", "b"].map((letter) => letter.repeat(128));

        await hasRun({
            configOptions: [
                {
                    ...OPTION,
                    choices: ids.map((value) => {
                        return { name: long, value };
                    }),
                    currentValue: ids[0],
                },
            ],
        });

        const threadId = await start({ model: { optionId: "model", valueId: ids[1] } });
        const { modelName } = await sessionView(threadId);

        expect(modelName).toHaveLength(200);
        expect(String(modelName).endsWith(`, ${String(ids[1])}`)).toBe(true);
        await expect(opensNext(threadId)).resolves.not.toHaveProperty("error");
    });

    it("lists what each agent reported on this computer, without what it has said is gone since, or why there is nothing", async () => {
        const of = async (agentKey: string): Promise<Row | undefined> => {
            const all = await listed();

            return all.find((entry) => entry.agentKey === agentKey);
        };

        await expect(of("claude")).resolves.toMatchObject({ models: [], reason: "never_ran" });

        await hasRun({ configOptions: [{ ...OPTION, choices: [...CHOICES, { name: "Opus", value: "opus-old" }] }] });
        await expect(of("claude")).resolves.toMatchObject({
            models: [
                { name: "Opus, opus", value: "opus" },
                { name: "Sonnet", value: "sonnet" },
                { name: "Opus, opus-old", value: "opus-old" },
            ],
            optionId: "model",
            reportedAt: expect.any(Number),
        });

        // Not known to offer it is not gone: the next new chat is offered it again.
        await fails(await start(), "model_unlisted");
        await clearCalls();
        expect(((await of("claude")) as { models: Row[] }).models).toHaveLength(3);

        await fails(await start(), "model_gone");

        const { models } = (await of("claude")) as { models: Row[] };

        expect(models.map(({ value }) => value)).toStrictEqual(["opus", "opus-old"]);

        await clearCalls();
        await hasRun({ models: { available: [{ id: "m", name: "M" }], current: "m" } });
        await expect(of("claude")).resolves.toMatchObject({ models: [], reason: "no_choice" });

        await patchDevice({ hostProtocol: MIN_START_MODEL_PROTOCOL - 1 });
        await expect(of("claude")).resolves.toStrictEqual({ agentKey: "claude", models: [], reason: "outdated" });
        await expect(listed(await insertUser())).resolves.toStrictEqual([]);
    });
});
