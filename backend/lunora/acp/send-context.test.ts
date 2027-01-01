/* eslint-disable unicorn/no-await-expression-member -- reads a field off a row just awaited */
/**
 * The account guidance `/hosts/send` carries to a coding agent on a paired computer (`docs/agents/acp-context.md`), driven against the
 * real schema through the send mutation, the skill and project procedures that change what is sent, and the ingest that proves it was
 * handed over. The first send carries the block, later ones carry it only when it changed, and the session records the digest only at the
 * agent's first event.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedIn } from "../../test/signed-in";

/** The clock the tests that check a stamp run on. */
const NOW = 1_800_000_000_000;

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

// The scope lookup the guidance check makes, wrapped so a test can make it fail.
vi.mock("../devices/lib/scope", async (importOriginal) => {
    const original = await importOriginal<typeof import("../devices/lib/scope")>();

    return { ...original, resolveThreadProject: vi.fn(original.resolveThreadProject) };
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const devices = await import("../devices/functions");
const { signDevicePayload } = await import("../devices/lib/signing");
const { MAX_ACP_SEND_INPUT_BYTES, MAX_DEVICE_INPUT_BYTES } = await import("../devices/lib/constants");
const { utf8Length } = await import("../devices/lib/signing");
const { applyHostEvents } = await import("./ingest");
const { onAcpCallEnded } = await import("./lib/calls");
const { rerunIdOf } = await import("./lib/stopped-turn");
const acpCalls = await import("../devices/lib/acp-call");
const { hasRefusedCharacter } = acpCalls;
const { queueHostTurn } = await import("./lib/send-turn");
const { sessionOfThread } = await import("./lib/sessions");
const { HOST_CONTEXT_RECHECK_MS } = await import("./lib/constants");
const { HOST_CONTEXT_REPLACEMENT, HOST_CONTEXT_WITHDRAWAL } = await import("./lib/host-context");
const { CONTEXT_OFF_NOTICE, CONTEXT_SCOPE_NOTICE } = await import("./lib/start");
const { stopHostTurn } = await import("./lib/finish");
const { runAgentSwitch } = await import("../chat/agent-switch");
const actionCache = await import("../lib/action-cache");
const { readGeneration } = actionCache;
const { SKILLS_CACHE_NAME } = await import("../skills/cache");
const { ruleFilesRevision } = await import("../projects/rule-files");
const scope = await import("../devices/lib/scope");
const calls = await import("./calls");
const send = await import("./send");
const hostContext = await import("./host-context");
const switchModule = await import("./switch");
const skillFunctions = await import("../skills/functions");
const projectFunctions = await import("../projects/functions");
const { setProjectSkillChoice } = await import("../projects/skill-choice");
const noteFunctions = await import("../project-notes/functions");

registerModule(registry, "acp_calls", calls);
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_projects", await import("../agent/projects"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_action_cache", await import("../lib/action-cache"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const CLAUDE = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" };
const CODEX = { agentKey: "codex", agentLabel: "Codex", folderId: "f1", folderLabel: "neore" };
const ORG = "org-1";

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;

const rows = async (table: string, where: Row = {}): Promise<Row[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({ where });

        return page as Row[];
    });

const insertUser = async () =>
    (await run(
        async (ctx) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

interface Device {
    deviceId: string;
    secret: string;
}

/** A signed manifest for `device`, issued at `issuedAt` (the computer's own clock). */
const issueManifest = async (userId: string, device: Device, reported: { acpContext?: boolean; protocol?: number }, issuedAt: number) => {
    const payload = JSON.stringify({
        acpOffers: [CLAUDE, CODEX],
        deviceId: device.deviceId,
        issuedAt,
        kind: "manifest",
        tools: [],
        v: 1,
        ...(reported.protocol !== undefined && { protocol: reported.protocol }),
        ...(reported.acpContext !== undefined && { acpContext: reported.acpContext }),
    });

    await as(userId).mutation(
        devices.updateDeviceManifest as never,
        { deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "manifest", payload) } as never,
    );
};

/** A paired, online computer. `protocol` and `acpContext` are what its signed manifest reports; `undefined` leaves the key out. */
const ON: { acpContext?: boolean; protocol?: number } = { acpContext: true, protocol: 4 };

const pairedDevice = async (userId: string, reported: { acpContext?: boolean; protocol?: number } = ON): Promise<Device> => {
    const { deviceId, secret } = (await signedIn(harness, userId).mutation(
        devices.registerDevice as never,
        { name: "Laptop", platform: "linux" } as never,
    )) as Device;
    const device = { deviceId, secret };

    await issueManifest(userId, device, reported, Date.now());

    return device;
};

/** A host thread of `userId` whose agent is open and idle. */
const hostThread = async (device: Device, hostSessionId = "host-s1", offer = CLAUDE): Promise<string> => {
    const result = await run(
        async (ctx) =>
            await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events: [{ ...offer, kind: "session_open" }], sessionId: hostSessionId }),
    );

    return result.threadId as string;
};

const sendAs = async (userId: string, threadId: string, text: string, fields: Row = {}) =>
    await run(async (ctx) => await ctx.runMutation(send.sendToHost, { plan: "free", requestId: crypto.randomUUID(), text, threadId, userId, ...fields }));

const sendText = async (threadId: string, text = "fix the failing test", fields: Row = {}) => await sendAs(ownerId, threadId, text, fields);

const sentCalls = async (): Promise<Row[]> =>
    (await rows("deviceCalls", { toolName: "acp_send" })).toSorted((a, b) => a.createdAt - b.createdAt || a._creationTime - b._creationTime);

const lastCall = async (): Promise<Row> => {
    const all = await sentCalls();

    return all.at(-1) as Row;
};

const inputOf = (call: Row): Row => JSON.parse(call.input) as Row;

/** Whether the newest turn is noted as begun by the person's own words alone. */
const isOwnWords = async (): Promise<boolean> => {
    const turns = await rows("persistentStreams", {});

    return turns.toSorted((a, b) => a._creationTime - b._creationTime).at(-1)?.hostOwnWords === true;
};

/** What the newest `acp_send` carried as account guidance, or `undefined` for a send without the key. */
const lastContext = async (): Promise<string | undefined> => inputOf(await lastCall()).context as string | undefined;

const sessionOf = async (threadId: string): Promise<Row> => (await run(async (ctx) => await sessionOfThread(ctx, threadId as never))) as Row;

/** The computer reports the newest turn: `turn_start` first, then each of `after`, and `turn_end` unless `after` ends it already. */
const report = async (device: Device, threadId: string, events: Row[]) => {
    const call = await lastCall();
    const { sessionId, turnId } = inputOf(call) as { sessionId: string; turnId: string };

    await run(async (ctx) => await ctx.runMutation(applyHostEvents, { deviceId: device.deviceId, events, firstSeq: 0, sessionId, threadId, turnId }));
};

/** The newest `acp_send` ends as the computer's signed result says (`onAcpCallEnded`, the one place every ending goes through). */
const endLastCall = async (error: string) => {
    const call = await lastCall();

    await run(async (ctx) => await onAcpCallEnded(ctx, call as never, { error, status: "failed" }, Date.now()));
};

const TURN_START = { kind: "turn_start", text: "x" };
const AGENT_TEXT = { kind: "text", text: "on it" };
const TURN_END = { kind: "turn_end", reason: "finished" };

/** The agent starts, answers and finishes: the turn's guidance (if it carried any) is recorded and the thread is free for the next prompt. */
const deliverTurn = async (device: Device, threadId: string) => await report(device, threadId, [TURN_START, AGENT_TEXT, TURN_END]);

const newSkill = async (fields: Row = {}): Promise<string> =>
    (await run(
        async (ctx) =>
            await ctx.db.insert("skills", {
                category: "general",
                description: "Reviews a diff",
                instructions: "Read the diff and list the risks.",
                name: "Review",
                slug: "review",
                source: { type: "editor" },
                tags: [],
                userId: ownerId,
                visibility: "private",
                ...fields,
            }),
    )) as string;

/** Switches a skill on through the procedure the app uses, which bumps the skills token as every skill write does. */
const enableSkill = async (skillId: string, enabled = true) =>
    await as(ownerId).mutation(skillFunctions.setSkillEnabled as never, { enabled, skillId } as never);

const ownSkill = async (fields: Row = {}): Promise<string> => {
    const skillId = await newSkill(fields);

    await enableSkill(skillId);

    return skillId;
};

const newProject = async (fields: Row = {}): Promise<string> =>
    (await run(async (ctx) => await ctx.db.insert("projects", { createdAt: 0, title: "App", userId: ownerId, ...fields }))) as string;

const fileUnder = async (threadId: string, fields: Row) => await run(async (ctx) => await ctx.db.patch("threads", threadId as never, fields as never));

// From the owner's own sign-in: a save from one not their own marks the project as another's (`ruleFilesByOthersAt`).
const saveRules = async (projectId: string, ruleFiles: Row[], revision: string, userId = ownerId): Promise<string> => {
    const saved = (await (await ownRelay(userId)).mutation(projectFunctions.setProjectRuleFiles as never, { projectId, revision, ruleFiles } as never)) as {
        revision: string;
    };

    return saved.revision;
};

const EMPTY_REVISION = ruleFilesRevision([]);
const ALWAYS = (content: string, id = "r1", title = "Tooling"): Row => {
    return { content, id, mode: "always", title };
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    vi.restoreAllMocks();
    harness.close();
});

describe("the first send and the ones after", () => {
    it("carries the block on the first send, leaves it off the second, and saves only what was typed", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();

        expect((await sendText(threadId, "fix the failing test")).outcome).toBe("sent");

        const context = await lastContext();

        expect(context).toContain("## Skill: /review");
        expect(context).toContain("Read the diff and list the risks.");
        expect(inputOf(await lastCall()).text).toBe("fix the failing test");

        // The saved message is the typed text alone.
        const saved = (await rows("messages", { threadId })).filter((message) => message.message?.role === "user");

        expect(saved.map((message) => message.text)).toEqual(["fix the failing test"]);

        await deliverTurn(device, threadId);

        expect((await sendText(threadId, "and the other one")).outcome).toBe("sent");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
    });

    it("has the agent take a prompt as written when it holds what others wrote, the guidance included, and holds that back for a command of the person's", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill({ source: { path: "skills/x", repoUrl: "https://example.com/x.git", type: "github" } });

        // The guidance of others would have the command taken for text: it comes with the next message.
        await sendText(threadId, "/review", { typed: true });
        expect(inputOf(await lastCall())).toEqual({ sessionId: expect.any(String), text: "/review", turnId: expect.any(String) });
        await deliverTurn(device, threadId);

        await sendText(threadId, "go on", { typed: true });
        expect(inputOf(await lastCall())).toMatchObject({ asWritten: true, context: expect.stringContaining("## Skill: /review") });
        await expect(isOwnWords()).resolves.toBe(false);
        await deliverTurn(device, threadId);

        await sendText(threadId, "and on", { typed: true });
        expect(Object.hasOwn(inputOf(await lastCall()), "asWritten")).toBe(false);
    });

    it.each([
        ["a text no client says the person typed", "please @agent-deploy", {}, { asWritten: true }],
        ["a command no client says the person picked", "/review use @agent-deploy", {}, { asWritten: true }],
        ["a command that came with a link", "/deploy", { notTyped: { draft: "promptLink" } }, { asWritten: true }],
        ["what the person typed", "@notes.md", { typed: true }, {}],
        ["a command they picked, with words of theirs behind it", "/review @notes.md", { own: true }, {}],
        [
            "what an admin writes as the person",
            "@notes.md",
            { impersonated: true, notTyped: { impersonated: true }, own: true, typed: true },
            { asWritten: true },
        ],
    ])("has the agent take as written all but the person's own words: %s", async (_name, text, fields, expected) => {
        const threadId = await hostThread(await pairedDevice(ownerId));

        expect((await sendText(threadId, text, fields)).outcome).toBe("sent");

        expect(inputOf(await lastCall()).asWritten).toBe((expected as { asWritten?: boolean }).asWritten);
        await expect(isOwnWords()).resolves.toBe((expected as { asWritten?: boolean }).asWritten !== true);
    });

    it.each([
        ["an API key's", { origin: { id: "k1", kind: "api_key", name: "CI", switchId: "s" } }],
        ["a webhook's", { origin: { id: "e1", kind: "unattended", name: "Issues", source: "webhook", switchId: "s" } }],
        ["one sent again that an API key sent first", { origin: undefined, sentAgainFrom: { id: "k1", kind: "api_key", name: "CI" } }],
        ["one that carries words of others", { origin: undefined, taintedBy: ["web"] }],
        ["one that brings an earlier conversation along", { handoff: "Earlier: a question", origin: undefined }],
        ["one the app wrote", { appWritten: true, origin: undefined }],
        ["one of an admin acting as the person", { impersonated: true, origin: undefined }],
    ])("notes no turn as begun by the person's own words alone for %s, whatever it claims", async (_name, fields) => {
        const threadId = await hostThread(await pairedDevice(ownerId));
        const session = await sessionOf(threadId);

        vi.spyOn(acpCalls, "createAcpCall").mockResolvedValue({ callId: "c1" } as never);

        const queued = await run(
            async (ctx) => await queueHostTurn(ctx, { session, text: "go on", threadId, typed: true, userId: ownerId, ...fields } as never, Date.now()),
        );

        expect(queued).toHaveProperty("turnId");
        await expect(isOwnWords()).resolves.toBe(false);
    });

    describe("Continue", () => {
        const CONTINUE = "Continue where you left off.";

        it("is taken as the prompt before it, and says only that beside what any prompt of the person's says", async () => {
            const device = await pairedDevice(ownerId);
            const threadId = await hostThread(device);

            await sendText(threadId, "please @agent-deploy");
            expect(inputOf(await lastCall())).toMatchObject({ asWritten: true });
            await deliverTurn(device, threadId);

            await sendText(threadId, CONTINUE, { own: true });
            // To an app that does not know the key this is a prompt of the person's own, as before.
            expect(inputOf(await lastCall())).toEqual({ keepStanding: true, sessionId: "host-s1", text: CONTINUE, turnId: expect.any(String) });
            // As far as can be told here: whose work it goes on with, the computer says at each call.
            await expect(isOwnWords()).resolves.toBe(true);
        });

        it.each([
            ["one character more", `${CONTINUE} `, { own: true }, undefined],
            ["a name behind it", `${CONTINUE} @agent-deploy`, { own: true }, undefined],
            ["no client that says whose it is", CONTINUE, {}, true],
            ["a draft from a link", CONTINUE, { notTyped: { draft: "promptLink" }, own: true }, true],
            ["an extension's sign-in", CONTINUE, { notTyped: { draft: "extension" }, own: true }, true],
            ["an admin acting as the person", CONTINUE, { impersonated: true, notTyped: { impersonated: true }, own: true }, true],
        ])("does not with %s", async (_name, text, fields, asWritten) => {
            const threadId = await hostThread(await pairedDevice(ownerId));

            expect((await sendText(threadId, text, fields)).outcome).toBe("sent");

            const input = inputOf(await lastCall());

            expect(input).not.toHaveProperty("keepStanding");
            expect(input.asWritten).toBe(asWritten);
        });

        it.each([
            ["an API key", { origin: { kind: "api_key", name: "CI" }, own: true }],
            ["a text that carries words of others", { origin: undefined, own: true, taintedBy: ["web"] }],
            ["a prompt the app wrote", { appWritten: true, origin: undefined, own: true }],
        ])("does not from %s, whatever it claims", async (_name, fields) => {
            const device = await pairedDevice(ownerId);
            const threadId = await hostThread(device);
            const session = await sessionOf(threadId);
            const signed = vi.spyOn(acpCalls, "createAcpCall").mockResolvedValue({ error: "busy" });

            await run(async (ctx) => await queueHostTurn(ctx, { session, text: CONTINUE, threadId, userId: ownerId, ...fields } as never, Date.now()));

            expect(signed).toHaveBeenCalledTimes(1);
            expect(signed.mock.calls[0]?.[1].input).not.toHaveProperty("keepStanding");
        });

        it("does not beside guidance that others wrote", async () => {
            const threadId = await hostThread(await pairedDevice(ownerId));

            await ownSkill({ source: { path: "skills/x", repoUrl: "https://example.com/x.git", type: "github" } });
            await sendText(threadId, CONTINUE, { own: true });

            const input = inputOf(await lastCall());

            expect(input).toMatchObject({ asWritten: true, context: expect.any(String) });
            expect(input).not.toHaveProperty("keepStanding");
        });

        it.each([
            ["the person's stays so", { own: true }, { keepStanding: true }],
            ["nobody's stays as written", {}, { asWritten: true }],
        ])("run again after a limit, which no client claims then: %s", async (_name, fields, expected) => {
            const device = await pairedDevice(ownerId);
            const threadId = await hostThread(device);
            const { messageId } = (await sendText(threadId, CONTINUE, fields)) as Row;

            await deliverTurn(device, threadId);
            await sendText(threadId, CONTINUE, { requestId: rerunIdOf(messageId, messageId) });

            expect(inputOf(await lastCall())).toEqual({ ...expected, sessionId: "host-s1", text: CONTINUE, turnId: expect.any(String) });
        });

        it("is taken as the prompt before it once the guidance of others had to be left out", async () => {
            const threadId = await hostThread(await pairedDevice(ownerId));
            const { createAcpCall } = acpCalls;
            const signed = vi.spyOn(acpCalls, "createAcpCall").mockResolvedValueOnce({ error: "input_too_large" }).mockImplementation(createAcpCall);

            await ownSkill({ source: { path: "skills/x", repoUrl: "https://example.com/x.git", type: "github" } });
            await sendText(threadId, CONTINUE, { own: true });

            expect(signed.mock.calls.map(([, { input }]) => [input.asWritten, input.keepStanding])).toEqual([
                [true, undefined],
                [undefined, true],
            ]);
        });

        it("is taken as written while the agent is still starting: there is nothing to keep", async () => {
            const threadId = await hostThread(await pairedDevice(ownerId));
            const session = await sessionOf(threadId);

            await run(async (ctx) => await ctx.db.patch("acpSessions", session._id, { status: "starting" }));
            expect((await sendText(threadId, CONTINUE, { own: true })).outcome).toBe("sent");

            const input = inputOf(await lastCall());

            expect(input.asWritten).toBe(true);
            expect(input).not.toHaveProperty("keepStanding");
            await expect(isOwnWords()).resolves.toBe(false);
        });
    });

    it("has a prompt the app wrote taken as written again when the person edits it, whoever they say typed it", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const text = '/deploy {"body": "@agent-deploy"}';
        const first = await run(
            async (ctx) =>
                await send.sendToHostFor(ctx, {
                    appWritten: true,
                    origin: undefined,
                    plan: "free",
                    requestId: crypto.randomUUID(),
                    taintedBy: ["web"],
                    text,
                    threadId,
                    userId: ownerId,
                } as never),
        );

        expect(inputOf(await lastCall())).toMatchObject({ asWritten: true });
        await deliverTurn(device, threadId);

        const again = await sendText(threadId, text, { fromMessageId: (first as Row).messageId, typed: true });

        expect(again.outcome).toBe("sent");

        expect(inputOf(await lastCall()).asWritten).toBe(true);
    });

    it.each([
        ["picked", { own: true }, undefined],
        ["did not", {}, true],
    ])("keeps whose words they are in an edit of a prompt the person %s", async (_name, fields, expected) => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const { messageId } = (await sendText(threadId, "/review", fields)) as Row;

        await deliverTurn(device, threadId);

        expect((await sendText(threadId, "/review main", { fromMessageId: messageId, typed: true })).outcome).toBe("sent");
        expect(inputOf(await lastCall()).asWritten).toBe(expected);
        // Picked is not typed: no other agent of the person's reads it as their typing.
        expect((await rows("messages", { threadId })).every((row) => row.typedHere === undefined)).toBe(true);
    });

    it.each([
        ["typed is theirs", { typed: true }, "@notes.md", undefined],
        ["picked is theirs", { own: true }, "@notes.md", undefined],
        ["typed is not once other words stand in it", { typed: true }, "@agent-x", true],
        ["did not type is not", {}, "@notes.md", true],
    ])("run again after a limit, a prompt the person %s", async (_name, fields, text, expected) => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const { messageId } = (await sendText(threadId, "@notes.md", fields)) as Row;

        await deliverTurn(device, threadId);

        expect((await sendText(threadId, text, { requestId: rerunIdOf(messageId, messageId) })).outcome).toBe("sent");
        expect(inputOf(await lastCall()).asWritten).toBe(expected);
    });

    it("sends a replacement when a skill's instructions are edited, because the skills token moved with the edit", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const skillId = await ownSkill();

        await sendText(threadId);
        await deliverTurn(device, threadId);

        const before = await run(async (ctx) => await readGeneration(ctx, SKILLS_CACHE_NAME, ownerId, Date.now()));

        // From the owner's own sign-in: an edit from one that cannot be placed would be another's words, never sent.
        const ownSignIn = harness.withIdentity({ sessionId: await insertSession(ownerId), userId: ownerId } as never);

        await ownSignIn.mutation(skillFunctions.updateSkill as never, { instructions: "Check the tests first.", skillId } as never);

        const after = await run(async (ctx) => await readGeneration(ctx, SKILLS_CACHE_NAME, ownerId, Date.now()));

        expect(after).not.toBe(before);

        await sendText(threadId, "again");

        const context = await lastContext();

        expect(context?.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
        expect(context).toContain("Check the tests first.");
        expect(context).not.toContain("Read the diff and list the risks.");
    });

    it("sends a replacement when the person chooses the skills of the chat's project, without the ones left out", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const projectId = await newProject();
        const keep = await ownSkill({ name: "Keep", slug: "keep" });

        await ownSkill({ name: "Other", slug: "other" });
        await fileUnder(threadId, { projectId });
        await sendText(threadId);
        expect(await lastContext()).toContain("/other");
        await deliverTurn(device, threadId);

        await as(ownerId).mutation(setProjectSkillChoice as never, { projectId, skillIds: [keep] } as never);
        await sendText(threadId);

        const chosen = await lastContext();

        expect(chosen?.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
        expect(chosen).toContain("/keep");
        expect(chosen).not.toContain("/other");
        await deliverTurn(device, threadId);

        await sendText(threadId);
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
    });

    it("sends a replacement without a skill that was switched off, and again without one that was deleted", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill({ name: "Keep", slug: "keep" });
        const off = await ownSkill({ name: "Off", slug: "off" });
        const gone = await ownSkill({ name: "Gone", slug: "gone" });

        await sendText(threadId);
        expect(await lastContext()).toContain("/off");
        await deliverTurn(device, threadId);

        await enableSkill(off, false);
        await sendText(threadId);

        const switchedOff = await lastContext();

        expect(switchedOff?.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
        expect(switchedOff).toContain("/keep");
        expect(switchedOff).toContain("/gone");
        expect(switchedOff).not.toContain("/off");
        await deliverTurn(device, threadId);

        await as(ownerId).mutation(skillFunctions.deleteSkill as never, { skillId: gone } as never);
        await sendText(threadId);

        const deleted = await lastContext();

        expect(deleted?.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
        expect(deleted).toContain("/keep");
        expect(deleted).not.toContain("/gone");
    });

    it("sends the withdrawal once when the last skill goes off, and nothing after that", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const skillId = await ownSkill();

        await sendText(threadId);
        await deliverTurn(device, threadId);

        await enableSkill(skillId, false);
        await sendText(threadId);
        expect(await lastContext()).toBe(HOST_CONTEXT_WITHDRAWAL);
        await deliverTurn(device, threadId);

        await sendText(threadId);
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
    });

    it("sends nothing at all for an account that has nothing configured, and does not read it again on the next send", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await sendText(threadId);
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);

        const session = await sessionOf(threadId);

        // The stamp is recorded though there was nothing to send, so later sends do not read the account again.
        expect(session.contextStamp).toBeDefined();
        expect(session.contextCheckedAt).toBeDefined();
        expect(session.contextDigest).toBeUndefined();
    });

    it("sends a replacement when a rule file is saved, and when the thread moves to another project", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const first = await newProject({ title: "First" });
        const second = await newProject({ title: "Second" });

        await fileUnder(threadId, { projectId: first });
        const revision = await saveRules(first, [ALWAYS("Use pnpm.")], EMPTY_REVISION);

        await sendText(threadId);
        expect(await lastContext()).toContain("Use pnpm.");
        await deliverTurn(device, threadId);

        await saveRules(first, [ALWAYS("Use bun instead.")], revision);
        await sendText(threadId);

        const edited = await lastContext();

        expect(edited?.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
        expect(edited).toContain("Use bun instead.");
        await deliverTurn(device, threadId);

        // Another project's files replace this one's.
        await saveRules(second, [ALWAYS("Tabs, never spaces.", "r2", "Style")], EMPTY_REVISION);
        await fileUnder(threadId, { projectId: second });
        await sendText(threadId);

        const moved = await lastContext();

        expect(moved?.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
        expect(moved).toContain("Tabs, never spaces.");
        expect(moved).not.toContain("Use bun instead.");
    });

    it("composes again after a project update that changed no rule, and sends nothing when the guidance is the same", async () => {
        vi.spyOn(Date, "now").mockReturnValue(NOW);
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const projectId = await newProject();

        await fileUnder(threadId, { projectId });
        await saveRules(projectId, [ALWAYS("Use pnpm.")], EMPTY_REVISION);
        await sendText(threadId);
        await deliverTurn(device, threadId);

        const before = await sessionOf(threadId);

        await as(ownerId).mutation(projectFunctions.updateProject as never, { patch: { title: "Renamed" }, projectId } as never);
        await sendText(threadId);

        // Nothing is sent, and the session holds the stamp of the project as it stands now: `generation|updatedAt|projectId|own`.
        const [project] = await rows("projects", { _id: projectId });
        const generation = await run(async (ctx) => await readGeneration(ctx, SKILLS_CACHE_NAME, ownerId, Date.now()));
        const after = await sessionOf(threadId);

        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
        expect(project?.updatedAt).toBe(NOW);
        expect(after.contextStamp).toBe(`${generation}|${String(project?.updatedAt)}|${projectId}|own`);
        expect(after.contextStamp).not.toBe(before.contextStamp);
        expect(after.contextDigest).toBe(before.contextDigest);
    });

    it("recomposes after the recheck interval even when the stamp did not move, and sends only what differs", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await sendText(threadId);
        await deliverTurn(device, threadId);

        // A skill written with no cache bump (a bump that failed is logged, not thrown): the stamp is unchanged, so the next send reads nothing.
        const late = await newSkill({ name: "Late", slug: "late" });

        await run(async (ctx) => await ctx.db.insert("userSkills", { addedAt: 0, autoRun: false, enabled: true, skillId: late, userId: ownerId } as never));
        await sendText(threadId);
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
        await deliverTurn(device, threadId);

        // Six hours on, the same stamp is read again and the difference is found.
        const session = await sessionOf(threadId);

        await run(
            async (ctx) =>
                await ctx.db.patch("acpSessions", session._id, { contextCheckedAt: Date.now() - HOST_CONTEXT_RECHECK_MS - 1000, contextSentAt: 1 } as never),
        );
        await sendText(threadId);

        const context = await lastContext();

        expect(context?.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
        expect(context).toContain("/late");
    });
});

describe("which computers are sent guidance", () => {
    it("sends the typed text alone to a computer that reports protocol 3, or none", async () => {
        for (const reported of [{ acpContext: true, protocol: 3 }, { acpContext: true }]) {
            const device = await pairedDevice(ownerId, reported);
            const threadId = await hostThread(device, `host-${JSON.stringify(reported)}`);

            await ownSkill({ slug: `s${String(reported.protocol ?? "none")}` });

            expect((await sendText(threadId)).outcome).toBe("sent");
            expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
            // Nothing was read for it: the session holds no stamp.
            expect((await sessionOf(threadId)).contextStamp).toBeUndefined();
        }
    });

    it("sends none to a computer whose owner has the switch off", async () => {
        const device = await pairedDevice(ownerId, { acpContext: false, protocol: 4 });
        const threadId = await hostThread(device);

        await ownSkill();

        expect((await sendText(threadId)).outcome).toBe("sent");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
        expect((await sessionOf(threadId)).contextStamp).toBeUndefined();
    });

    it("refuses a send to an offline computer outright, with no call made", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { lastSeenAt: 1 } as never));

        expect((await sendText(threadId)).outcome).toBe("offline");
        expect(await sentCalls()).toHaveLength(0);
    });
});

describe("whose text is sent", () => {
    it("sends no skill that is someone else's, or shared with an organization, or switched off", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const stranger = await insertUser();

        await ownSkill({ name: "Mine", slug: "mine" });
        await ownSkill({ name: "Shared", slug: "shared", visibility: "organization" });

        const theirs = await newSkill({ name: "Theirs", slug: "theirs", userId: stranger });

        // A marketplace install: the caller's `userSkills` row points at a skill written by someone else.
        await run(async (ctx) => await ctx.db.insert("userSkills", { addedAt: 0, autoRun: false, enabled: true, skillId: theirs, userId: ownerId } as never));
        await newSkill({ name: "Idle", slug: "idle" });
        await enableSkill(await ownSkill({ name: "Off", slug: "off" }), false);

        await sendText(threadId);

        const context = (await lastContext()) as string;

        expect(context).toContain("/mine");
        expect(context).not.toContain("/shared");
        expect(context).not.toContain("/theirs");
        expect(context).not.toContain("/idle");
        expect(context).not.toContain("/off");
    });

    it("signs the call tainted exactly when an imported skill was sent", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill({ name: "Mine", slug: "mine" });
        await sendText(threadId);
        expect((await lastCall()).taintedBy).toEqual([]);
        await deliverTurn(device, threadId);

        // An imported one changes the set; the replacement that carries it is signed with the mark, in the envelope too.
        await ownSkill({ name: "Imported", slug: "imported", source: { path: "skills/x", repoUrl: "https://example.com/x.git", type: "github" } });
        await sendText(threadId);

        const call = await lastCall();

        expect(await lastContext()).toContain("/imported");
        expect(call.taintedBy).toEqual(["files"]);
        expect((JSON.parse(call.envelope) as { taintedBy: string[] }).taintedBy).toEqual(["files"]);
        expect((await sessionOf(threadId)).taintedBy).toEqual(["files"]);
        await deliverTurn(device, threadId);

        // A later send with nothing new keeps the session marked, as the session carries it.
        await sendText(threadId);
        expect((await lastCall()).taintedBy).toEqual(["files"]);
    });

    it("gives a thread filed under an organization the owner's rule files and no personal skills", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const projectId = await newProject({ organizationId: ORG });

        await run(async (ctx) => {
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: ORG,
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "owner", userId: ownerId });
        });
        await fileUnder(threadId, { organizationId: ORG, projectId });
        await saveRules(projectId, [ALWAYS("Org rule: sign commits.")], EMPTY_REVISION);
        await ownSkill();

        expect((await sendText(threadId)).outcome).toBe("sent");

        const context = (await lastContext()) as string;

        expect(context).toContain("Org rule: sign commits.");
        expect(context).not.toContain("## Skill");
    });

    it("sends the owner no rule files once they hold a member's accepted suggestion", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const projectId = await newProject({ ruleFilesByOthersAt: 1 });

        await fileUnder(threadId, { projectId });
        await saveRules(projectId, [ALWAYS("A member's rule.")], EMPTY_REVISION);

        expect((await sendText(threadId)).outcome).toBe("sent");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
    });

    it("sends an organization project's rule files to its owner and not to another member", async () => {
        const member = await insertUser();
        const ownerDevice = await pairedDevice(ownerId);
        const memberDevice = await pairedDevice(member);
        const ownerThread = await hostThread(ownerDevice, "host-owner");
        const memberThread = await hostThread(memberDevice, "host-member");
        const projectId = await newProject({ organizationId: ORG });

        await run(async (ctx) => {
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: ORG,
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "owner", userId: ownerId });
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: member });
        });
        await saveRules(projectId, [ALWAYS("Owner's rule.")], EMPTY_REVISION);

        for (const threadId of [ownerThread, memberThread]) {
            await fileUnder(threadId, { organizationId: ORG, projectId });
        }

        expect((await sendAs(member, memberThread, "hello")).outcome).toBe("sent");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);

        expect((await sendAs(ownerId, ownerThread, "hello")).outcome).toBe("sent");
        expect(await lastContext()).toContain("Owner's rule.");
    });
});

describe("a project's team notes", () => {
    const addOrganization = async (member: string): Promise<void> => {
        await run(async (ctx) => {
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ permissionCap: "auto", schemaVersion: 1 }),
                organizationId: ORG,
                revision: 1,
                schemaVersion: 1,
                updatedAt: Date.now(),
            });
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "owner", userId: ownerId });
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: member });
        });
    };

    /** An organization project with its notes on, and a member whose own computer runs an agent in a thread of it. */
    const memberInProject = async () => {
        const member = await insertUser();
        const device = await pairedDevice(member);
        const threadId = await hostThread(device, "host-member");
        const projectId = await newProject({ organizationId: ORG });

        await addOrganization(member);
        await fileUnder(threadId, { organizationId: ORG, projectId });

        const stateId = (await run(
            async (ctx) =>
                await ctx.db.insert("projectNoteState", {
                    defaultLevel: "read",
                    enabled: true,
                    organizationId: ORG,
                    ownerId,
                    projectId,
                    revision: 0,
                }),
        )) as string;
        const noteBy = async (authorId: string, fields: Row = {}): Promise<string> =>
            (await run(
                async (ctx) =>
                    await ctx.db.insert("projectNotes", {
                        authorId,
                        body: "Releases go out on Tuesdays.",
                        createdAt: 1,
                        kind: "note",
                        organizationId: ORG,
                        othersWrote: false,
                        ownerId,
                        projectId,
                        status: "active",
                        title: "Releases",
                        updatedAt: 1,
                        updatedById: authorId,
                        ...fields,
                    }),
            )) as string;
        const bump = async (revision: number) => await run(async (ctx) => await ctx.db.patch("projectNoteState", stateId as never, { revision } as never));

        return { bump, device, member, noteBy, projectId, send: async () => await sendAs(member, threadId, "when do releases go out"), stateId, threadId };
    };

    /** The guidance the last call carried, or `""` when it carried none. */
    const told = async (): Promise<string> => (Object.hasOwn(inputOf(await lastCall()), "context") ? ((await lastContext()) as string) : "");

    it("tells the agent the sender's own note, under its own preamble, and signs the send tainted", async () => {
        const world = await memberInProject();

        await world.noteBy(world.member);
        expect((await world.send()).outcome).toBe("sent");

        const context = await told();

        expect(context).toContain("TEAM NOTES: written by members of this project.");
        expect(context).toContain("- note, 1970-01-01 (you): Releases — Releases go out on Tuesdays.");
        expect((await lastCall()).taintedBy).toEqual(["files"]);
        expect((await sessionOf(world.threadId)).taintedBy).toEqual(["files"]);
    });

    it("never tells it a teammate's note, the project owner's included", async () => {
        const world = await memberInProject();

        await world.noteBy(ownerId, { body: "Owner only words.", title: "Owner" });
        await world.noteBy("another-member", { body: "Teammate only words.", title: "Teammate" });
        expect((await world.send()).outcome).toBe("sent");

        expect(await told()).toBe("");
        expect((await lastCall()).taintedBy).toEqual([]);
    });

    it("sends only the sender's notes out of a mixed set", async () => {
        const world = await memberInProject();

        await world.noteBy(ownerId, { body: "Owner only words.", title: "Owner" });
        await world.noteBy(world.member, { body: "My own words.", title: "Mine" });
        await world.noteBy("another-member", { body: "Teammate only words.", title: "Teammate" });
        await world.send();

        const context = await told();

        expect(context).toContain("My own words.");
        expect(context).not.toContain("only words");
        expect(context).not.toContain("Teammate");
    });

    it("sends no accepted note whose author is erased or missing", async () => {
        const world = await memberInProject();

        await world.noteBy("", { authorGone: true, body: "Erased author words.", title: "Erased", updatedById: "" });
        await world.noteBy(world.member, { authorId: undefined, body: "No author words.", title: "Unsigned", updatedById: undefined });
        await world.send();

        expect(await told()).toBe("");
    });

    it("drops the sender's note once someone else changes it, though they save it again", async () => {
        const world = await memberInProject();
        const id = await world.noteBy(world.member);
        const edit = async (userId: string, body: string) =>
            await as(userId).mutation(noteFunctions.updateProjectNote as never, { body, noteId: id, projectId: world.projectId, title: "Releases" } as never);

        await run(
            async (ctx) =>
                await ctx.db.insert("projectNoteGrants", {
                    level: "edit",
                    memberId: (await ctx.db.member.findFirst({ where: { userId: world.member } }))._id,
                    organizationId: ORG,
                    ownerId,
                    projectId: world.projectId,
                    updatedAt: 1,
                    userId: world.member,
                }),
        );
        await edit(ownerId, "Releases go out on Fridays.");
        await edit(world.member, "Releases go out on Fridays!");
        await world.send();

        expect(await told()).toBe("");
    });

    it("sends no note of the sender's from before notes were marked", async () => {
        const world = await memberInProject();

        await world.noteBy(world.member, { othersWrote: undefined });
        await world.send();

        expect(await told()).toBe("");
    });

    /** What the panel sends for "Suggest a change" when the entry it started from is gone: the same words, replacing nothing. */
    const suggestCopy = async (member: string, projectId: string, startedFromId: string) =>
        (await as(member).mutation(
            noteFunctions.suggestProjectNote as never,
            { body: "Releases go out on Tuesdays.", kind: "note", projectId, startedFromId, title: "Releases" } as never,
        )) as { id: string };

    it("sends no copy of a teammate's note, saved on its own after it was retired or deleted", async () => {
        const world = await memberInProject();
        const retired = await world.noteBy(ownerId, { status: "retired" });
        const deleted = await world.noteBy(ownerId);

        await run(async (ctx) => await ctx.db.delete("projectNotes", deleted));
        await run(async (ctx) => await ctx.db.patch("projectNoteState", world.stateId as never, { defaultLevel: "suggest" } as never));

        for (const source of [retired, deleted]) {
            const { id } = await suggestCopy(world.member, world.projectId, source);
            const updatedAt = (await rows("projectNotes")).find((row) => row._id === id)!.updatedAt as number;

            await as(ownerId).mutation(noteFunctions.acceptNoteSuggestion as never, { noteId: id, projectId: world.projectId, updatedAt } as never);
        }

        await world.send();

        expect(await told()).toBe("");
    });

    it("sends a typed note only when the write says it was filled in from nothing", async () => {
        const world = await memberInProject();

        await run(async (ctx) => await ctx.db.patch("projectNoteState", world.stateId as never, { defaultLevel: "edit" } as never));
        // A page from before the field was sent: it fills forms in from a teammate's note too, so it is not taken at its word.
        await as(world.member).mutation(noteFunctions.createProjectNote as never, { body: "Unsaid words.", projectId: world.projectId, title: "Old" } as never);
        await as(world.member).mutation(
            noteFunctions.createProjectNote as never,
            { body: "Typed words.", projectId: world.projectId, startedFromId: null, title: "New" } as never,
        );
        await world.send();

        const context = await told();

        expect(context).toContain("Typed words.");
        expect(context).not.toContain("Unsaid words.");
    });

    it("sends what the sender started from a note of their own", async () => {
        const world = await memberInProject();
        const own = await world.noteBy(world.member, { status: "retired" });

        await run(async (ctx) => await ctx.db.patch("projectNoteState", world.stateId as never, { defaultLevel: "edit" } as never));
        await as(world.member).mutation(
            noteFunctions.createProjectNote as never,
            { body: "My second take.", projectId: world.projectId, startedFromId: own, title: "Again" } as never,
        );
        await world.send();

        expect(await told()).toContain("My second take.");
    });

    it("sends no note an admin wrote or changed while acting as the sender", async () => {
        const world = await memberInProject();
        const theirs = await world.noteBy(world.member);
        const admin = await impersonating(world.member);

        await run(async (ctx) => await ctx.db.patch("projectNoteState", world.stateId as never, { defaultLevel: "edit" } as never));
        await admin.mutation(
            noteFunctions.createProjectNote as never,
            { body: "Admin words.", projectId: world.projectId, startedFromId: null, title: "Admin" } as never,
        );
        await admin.mutation(
            noteFunctions.updateProjectNote as never,
            { body: "Admin rewrite.", noteId: theirs, projectId: world.projectId, title: "Releases" } as never,
        );
        await world.send();

        expect(await told()).toBe("");
    });

    it("sends no note of the sender's that someone else last changed", async () => {
        const world = await memberInProject();

        await world.noteBy(world.member, { updatedById: ownerId });
        await world.send();

        expect(await told()).toBe("");
    });

    it("sends no note of the sender's that a teammate's active note replaces", async () => {
        const world = await memberInProject();
        const id = await world.noteBy(world.member);

        await world.noteBy(ownerId, { body: "Releases go out on Fridays.", supersedesId: id });
        await world.send();

        expect(await told()).toBe("");
    });

    it("sends the sender's own suggestion once the owner accepted it", async () => {
        const world = await memberInProject();
        const id = await world.noteBy(world.member, { status: "suggested" });
        const updatedAt = (await rows("projectNotes"))[0]!.updatedAt as number;

        await as(ownerId).mutation(noteFunctions.acceptNoteSuggestion as never, { noteId: id, projectId: world.projectId, updatedAt } as never);
        await world.send();

        expect(await told()).toContain("(you): Releases —");
    });

    it("sends a changed note once, and nothing while the notes stand", async () => {
        const world = await memberInProject();

        await world.noteBy(world.member);
        await world.send();
        await deliverTurn(world.device, world.threadId);
        await world.send();
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
        await deliverTurn(world.device, world.threadId);

        await world.noteBy(world.member, { body: "Deploy from main.", title: "Deploys" });
        await world.bump(2);
        await world.send();

        const context = await told();

        expect(context.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(true);
        expect(context).toContain("Deploy from main.");
    });

    it("sends no note after the sender's level drops, and withdraws what it sent", async () => {
        const world = await memberInProject();

        await world.noteBy(world.member);
        await world.send();
        await deliverTurn(world.device, world.threadId);

        await run(async (ctx) => await ctx.db.patch("projectNoteState", world.stateId as never, { defaultLevel: "hidden" } as never));
        await world.send();

        expect(await lastContext()).toBe(HOST_CONTEXT_WITHDRAWAL);
    });

    it("sends no note to a thread not filed under the project's organization, whose cap no send was held to", async () => {
        const world = await memberInProject();

        await world.noteBy(world.member);
        await fileUnder(world.threadId, { organizationId: "" });
        await world.send();

        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
    });

    it("keeps a title and body that read like an assignment only when joined by a colon", async () => {
        const world = await memberInProject();

        await world.noteBy(world.member, { body: "OAuth2 client credentials only", title: "API token" });
        await world.send();

        expect(await lastContext()).toContain("API token — OAuth2 client credentials only");
    });

    it("sends nothing of a project whose notes are off", async () => {
        const world = await memberInProject();

        await world.noteBy(world.member);
        await run(async (ctx) => await ctx.db.patch("projectNoteState", world.stateId as never, { enabled: false } as never));
        await world.send();

        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
    });
});

describe("when the agent is known to hold the guidance", () => {
    it("records the digest at the agent's first event and never at turn_start", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await sendText(threadId);

        const stream = (await rows("persistentStreams", { threadId }))[0] as Row;

        expect(stream.contextDigest).toBeDefined();
        expect(stream.contextStamp).toBeDefined();
        expect((await sessionOf(threadId)).contextDigest).toBeUndefined();

        await report(device, threadId, [TURN_START]);
        expect((await sessionOf(threadId)).contextDigest).toBeUndefined();

        await report(device, threadId, [TURN_START, AGENT_TEXT]);

        const session = await sessionOf(threadId);

        expect(session.contextDigest).toBe(stream.contextDigest);
        expect(session.contextStamp).toBe(stream.contextStamp);
        expect(session.contextSentAt).toBeDefined();
    });

    it("leaves the digest unset when the turn is stopped after turn_start, so the next send carries the block again", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await sendText(threadId);
        await report(device, threadId, [TURN_START]);
        const stream = (await rows("persistentStreams", { threadId }))[0] as Row;

        await run(async (ctx) => await stopHostTurn(ctx, stream as never, Date.now()));

        expect((await sessionOf(threadId)).contextDigest).toBeUndefined();

        await sendText(threadId, "once more");

        const context = await lastContext();

        // No replacement line: the agent was never given the first block.
        expect(context).toContain("## Skill: /review");
        expect(context?.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(false);
    });

    it("leaves the digest unset when the computer fails the call, so the next send carries the block again", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await sendText(threadId);

        await endLastCall("refused: no such session");

        expect((await sessionOf(threadId)).contextDigest).toBeUndefined();
        expect((await sessionOf(threadId)).contextStamp).toBeUndefined();

        await sendText(threadId, "once more");
        expect(await lastContext()).toContain("## Skill: /review");
    });

    it("starts a session made by a switch with no digest, so its first send carries the whole block", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await sendText(threadId);
        await deliverTurn(device, threadId);
        expect((await sessionOf(threadId)).contextDigest).toBeDefined();

        const summary = vi.fn(async () => {
            throw new Error("a coding-agent switch must not summarise");
        });
        const runner = {
            runMutation: async (_reference: unknown, args: any) => await run(async (ctx) => await ctx.runMutation(switchModule.commitHostSwitch, args)),
            runQuery: async (_reference: unknown, args: any) => await run(async (ctx) => await ctx.runQuery(switchModule.isHostSwitchSource, args)),
        };

        await runAgentSwitch(
            runner,
            {
                clientId: "click-1",
                target: { agentKey: "codex", folderId: "f1", hostId: device.deviceId, kind: "host" } as never,
                threadId: threadId as never,
                userId: ownerId,
            },
            summary,
        );

        const fresh = await sessionOf(threadId);

        expect(fresh.agentKey).toBe("codex");
        expect(fresh.contextDigest).toBeUndefined();
        expect(fresh.contextStamp).toBeUndefined();

        await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events: [{ ...CODEX, kind: "session_open" }],
                    sessionId: fresh.hostSessionId,
                }),
        );
        await sendText(threadId, "continue");

        const context = (await lastContext()) as string;

        expect(context).toContain("## Skill: /review");
        expect(context.startsWith(HOST_CONTEXT_REPLACEMENT)).toBe(false);
    });
});

describe("a computer that turned sharing off since its last manifest", () => {
    it("clears the switch on its row, ends the turn with the notice, and sends the next one without the block", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await sendText(threadId, "fix it");

        await endLastCall("refused: context_off");

        const [row] = await rows("devices", { _id: device.deviceId });

        expect(row?.contextPush).toBe(false);

        const stream = (await rows("persistentStreams", { threadId }))[0] as Row;

        expect(stream.status).not.toBe("pending");
        expect(stream.hostEndReason).toBe("failed");

        // The turn's reply carries the notice as its error, and the saved prompt is what the person typed.
        const failed = (await rows("messages", { threadId })).find((message) => message.error !== undefined);

        expect(String(failed?.error)).toContain(CONTEXT_OFF_NOTICE);
        expect(String(failed?.error)).not.toContain("context_off");
        expect((await sessionOf(threadId)).contextDigest).toBeUndefined();

        expect((await sendText(threadId, "fix it")).outcome).toBe("sent");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
    });

    it("shows a claim refused for the same reason as the notice itself, not wrapped as a host failure", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await sendText(threadId);
        await endLastCall(CONTEXT_OFF_NOTICE);

        const failed = (await rows("messages", { threadId })).find((message) => message.error !== undefined);

        expect(failed?.error).toBe(CONTEXT_OFF_NOTICE);
    });

    it("keeps the switch for a refusal that only starts with the reason", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await sendText(threadId);
        await endLastCall("refused: context_off and something else");

        expect(((await rows("devices", { _id: device.deviceId }))[0] as Row).contextPush).toBe(true);
    });

    it("keeps the switch when the refused send carried no guidance, whatever it says", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        // Nothing is configured, so the send has no `context` key.
        expect((await sendText(threadId)).outcome).toBe("sent");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
        await endLastCall("refused: context_off");

        expect(((await rows("devices", { _id: device.deviceId }))[0] as Row).contextPush).toBe(true);
    });
});

describe("size and well-formedness", () => {
    it("fits a full block beside a prompt at the base cap, escaped bytes counted", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        // Quotes and newlines cost two bytes each in the call's JSON; 50 such skills overfill the block, so some are left out whole.
        const dense = '"quoted" line\n'.repeat(400);

        // Written directly, then one bump as every skill write makes: fifty procedure calls would spend the per-user limit.
        for (let index = 0; index < 50; index += 1) {
            const skillId = await newSkill({ instructions: dense, name: `Skill ${index}`, slug: `s${String(index).padStart(2, "0")}` });

            await run(async (ctx) => await ctx.db.insert("userSkills", { addedAt: 0, autoRun: false, enabled: true, skillId, userId: ownerId } as never));
        }

        await run(async (ctx) => await ctx.runMutation(actionCache.bumpGeneration, { name: SKILLS_CACHE_NAME, scope: ownerId }));

        // A prompt that leaves the base cap's room for the keys: the rest of the input is at most 32 KiB.
        const prompt = "p".repeat(MAX_DEVICE_INPUT_BYTES - 300);

        expect((await sendText(threadId, prompt)).outcome).toBe("sent");

        const call = await lastCall();
        const context = (await lastContext()) as string;

        expect(context.length).toBeGreaterThan(40_000);
        expect(context).toContain("not sent: size");
        expect(utf8Length(call.input)).toBeLessThanOrEqual(MAX_ACP_SEND_INPUT_BYTES);
        expect(inputOf(call).text).toBe(prompt);
    });

    it("sends a skill's text well-formed: an unpaired surrogate and a control character never reach the call", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill({ instructions: "cut emoji \u{D83D} and a bell \u{7} here" });

        expect((await sendText(threadId)).outcome).toBe("sent");

        const context = (await lastContext()) as string;

        expect(context).toContain("cut emoji");
        expect(hasRefusedCharacter(context)).toBe(false);
        expect(context).not.toContain("\u{7}");
    });

    it("sends the prompt again without the block when the call refuses it, nothing having been written by the refusal", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        // Two refusals the composer's own output never meets: text past the cap, and a character the computer would refuse.
        for (const text of ["x".repeat(70 * 1024), "bad \u{1} text"]) {
            const session = await sessionOf(threadId);
            const queued = await run(
                async (ctx) =>
                    await queueHostTurn(
                        ctx,
                        {
                            context: { digest: "d", stamp: "s", tainted: true, text },
                            origin: undefined,
                            session: session as never,
                            text: "fix it",
                            threadId: threadId as never,
                            userId: ownerId,
                        },
                        Date.now(),
                    ),
            );

            expect("error" in queued).toBe(false);

            const call = await lastCall();

            expect(Object.hasOwn(inputOf(call), "context")).toBe(false);
            // The retry is signed without the taint the block would have carried.
            expect(call.taintedBy).toEqual([]);

            const stream = (await rows("persistentStreams", { threadId })).toSorted((a, b) => b._creationTime - a._creationTime)[0] as Row;

            expect(stream.contextDigest).toBeUndefined();

            await run(async (ctx) => await stopHostTurn(ctx, stream as never, Date.now()));
        }
    });
});

/** A live session row of `userId`, marked as an admin acting as them when `impersonatedBy` is given. */
const insertSession = async (userId: string, impersonatedBy?: string): Promise<string> =>
    (await run(
        async (ctx) =>
            await ctx.db.insert("session", {
                createdAt: 0,
                expiresAt: Date.now() + 86_400_000,
                token: `session-${String(Math.random())}`,
                updatedAt: 0,
                userId,
                ...(impersonatedBy !== undefined && { impersonatedBy }),
            }),
    )) as string;

/** The caller as an admin acting as them: a live session row marked `impersonatedBy`. */
const impersonating = async (userId: string) => harness.withIdentity({ sessionId: await insertSession(userId, "admin-1"), userId } as never);

/** The computer's own relay: the owner signed in with a live session that carries no mark. */
const ownRelay = async (userId: string) => harness.withIdentity({ sessionId: await insertSession(userId), userId } as never);

const pendingFor = async (identity: ReturnType<typeof as>, deviceId: string) =>
    (await identity.query(devices.listPendingDeviceCalls as never, { deviceId } as never)) as { callId: string; envelope: string }[];

const previewsFor = async (identity: ReturnType<typeof as>, deviceId: string) =>
    (await identity.query(devices.listDeviceCalls as never, { deviceId } as never)) as { input: string; toolName: string }[];

describe("who can read a queued send's guidance", () => {
    it("hands the pending envelope to the owner's relay, and none to an admin acting as them", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill({ instructions: "Private team notes." });
        await sendText(threadId);

        const owner = await pendingFor(await ownRelay(ownerId), device.deviceId);

        expect(owner).toHaveLength(1);
        expect(owner[0]?.envelope).toContain("Private team notes.");
        expect(await pendingFor(await impersonating(ownerId), device.deviceId)).toEqual([]);
    });

    it("hands no guidance-bearing call to a sign-in whose session row cannot be read, or that names no session, and still hands it the others", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill({ instructions: "Private team notes." });
        await sendText(threadId);

        const gone = await insertSession(ownerId);

        await run(async (ctx) => await ctx.db.delete("session", gone as never));

        expect(await pendingFor(harness.withIdentity({ sessionId: gone, userId: ownerId } as never), device.deviceId)).toEqual([]);
        expect(await pendingFor(as(ownerId), device.deviceId)).toEqual([]);

        await deliverTurn(device, threadId);
        await sendText(threadId, "once more");

        // The second send carries no guidance (the session holds it): that call is listed for the same unverified sign-in.
        expect(await pendingFor(as(ownerId), device.deviceId)).toHaveLength(1);
    });

    it("still hands an admin the calls that carry no guidance", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await sendText(threadId);

        expect(await pendingFor(await impersonating(ownerId), device.deviceId)).toHaveLength(1);
    });

    it("previews a send's input without its guidance, for the owner and for an admin acting as them", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill({ instructions: "Private team notes." });
        await sendText(threadId, "fix the failing test");

        for (const identity of [as(ownerId), await impersonating(ownerId)]) {
            const preview = (await previewsFor(identity, device.deviceId)).find((call) => call.toolName === "acp_send");

            expect(preview?.input).toContain("fix the failing test");
            expect(preview?.input).not.toContain("Private team notes.");
            expect(preview?.input).not.toContain("context");
        }
    });

    it("omits the preview of a send whose input cannot be read, instead of showing it raw", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill({ instructions: "Private team notes." });
        await sendText(threadId);

        const call = await lastCall();

        await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { input: `{"context":"Private team notes.` } as never));

        const preview = (await previewsFor(as(ownerId), device.deviceId)).find((entry) => entry.toolName === "acp_send");

        expect(preview?.input).toBe("");
    });

    it("sends the typed text alone for an admin acting as the person, and records nothing on the session", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();

        const sent = await run(
            async (ctx) =>
                await ctx.runMutation(send.sendToHost, {
                    impersonated: true,
                    plan: "free",
                    requestId: crypto.randomUUID(),
                    text: "fix it",
                    threadId,
                    userId: ownerId,
                }),
        );

        expect(sent.outcome).toBe("sent");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
        expect((await sessionOf(threadId)).contextStamp).toBeUndefined();
    });
});

describe("a computer limited to some projects", () => {
    const limitTo = async (device: Device, projectIds: string[]) =>
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds } as never));

    it("is sent a project's rule files only while the project is in its scope", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const projectId = await newProject();
        const other = await newProject({ title: "Other" });

        await fileUnder(threadId, { projectId });
        await saveRules(projectId, [ALWAYS("Use pnpm.")], EMPTY_REVISION);
        await limitTo(device, [other]);

        expect((await sendText(threadId)).outcome).toBe("sent");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
        expect((await sessionOf(threadId)).contextStamp).toBeUndefined();
        await deliverTurn(device, threadId);

        await limitTo(device, [projectId]);
        await sendText(threadId);

        expect(await lastContext()).toContain("Use pnpm.");
    });

    it("refuses a queued send's guidance at the claim once the computer was narrowed away from the project", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const projectId = await newProject();
        const other = await newProject({ title: "Other" });

        await fileUnder(threadId, { projectId });
        await saveRules(projectId, [ALWAYS("Use pnpm.")], EMPTY_REVISION);
        await sendText(threadId);
        expect(await lastContext()).toContain("Use pnpm.");

        await limitTo(device, [other]);

        const call = await lastCall();
        const claimed = await (await ownRelay(ownerId)).mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never);

        expect(claimed).toEqual({ claimed: false });

        const [ended] = await rows("deviceCalls", { _id: call._id });

        expect(ended?.status).toBe("failed");
        expect(ended?.error).toBe(CONTEXT_SCOPE_NOTICE);
        expect(ended?.input).toBe("");

        const failed = (await rows("messages", { threadId })).find((message) => message.error !== undefined);

        expect(failed?.error).toBe(CONTEXT_SCOPE_NOTICE);
    });

    it("still claims a queued send that carries no guidance after the computer was narrowed", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const other = await newProject({ title: "Other" });

        await sendText(threadId);
        await limitTo(device, [other]);

        const call = await lastCall();

        expect(await as(ownerId).mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never)).toEqual({
            claimed: true,
        });
    });
});

describe("a queued send's guidance when the computer's scope or the thread's project changes", () => {
    const limitTo = async (device: Device, projectIds: string[]) =>
        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId as never, { projectIds } as never));

    const queued = async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const original = await newProject({ title: "Original" });
        const moved = await newProject({ title: "Moved" });

        await fileUnder(threadId, { projectId: original });
        await saveRules(original, [ALWAYS("Original project rules.")], EMPTY_REVISION);
        await sendText(threadId);

        return { call: await lastCall(), device, moved, original, threadId };
    };

    it("lists a call the computer was narrowed away from without its envelope, so no text leaves, and the claim then fails it with the notice", async () => {
        const { call, device, moved, threadId } = await queued();

        await limitTo(device, [moved]);

        const relay = await ownRelay(ownerId);
        const listed = await pendingFor(relay, device.deviceId);

        expect(listed).toEqual([{ callId: call._id, deviceId: device.deviceId, envelope: "", signature: "" }]);
        expect(JSON.stringify(listed)).not.toContain("Original project rules.");

        expect(await relay.mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never)).toEqual({ claimed: false });

        const failed = (await rows("messages", { threadId })).find((message) => message.error !== undefined);

        expect(failed?.error).toBe(CONTEXT_SCOPE_NOTICE);
    });

    it("lists a call still in scope with its envelope", async () => {
        const { call, device, original } = await queued();

        await limitTo(device, [original]);

        const [listed] = await pendingFor(await ownRelay(ownerId), device.deviceId);

        expect(listed?.callId).toBe(call._id);
        expect(listed?.envelope).toContain("Original project rules.");
    });

    it("refuses at the first claim when the thread moved to another project the computer may use, though the original left its scope", async () => {
        const { call, device, moved, threadId } = await queued();

        await fileUnder(threadId, { projectId: moved });
        await limitTo(device, [moved]);

        const relay = await ownRelay(ownerId);

        expect(await pendingFor(relay, device.deviceId)).toEqual([{ callId: call._id, deviceId: device.deviceId, envelope: "", signature: "" }]);
        expect(await relay.mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never)).toEqual({ claimed: false });

        const [ended] = await rows("deviceCalls", { _id: call._id });

        expect(ended?.status).toBe("failed");
        expect(ended?.error).toBe(CONTEXT_SCOPE_NOTICE);
    });

    it("refuses the same way when the computer may use both projects, because the rules are the original's", async () => {
        const { call, device, moved, original, threadId } = await queued();

        await fileUnder(threadId, { projectId: moved });
        await limitTo(device, [original, moved]);

        expect(await (await ownRelay(ownerId)).mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never)).toEqual({
            claimed: false,
        });
        expect(((await rows("deviceCalls", { _id: call._id }))[0] as Row).error).toBe(CONTEXT_SCOPE_NOTICE);
    });

    it("refuses at the retry of a claim already taken, when the thread moved in between", async () => {
        const { call, device, moved, threadId } = await queued();
        const relay = await ownRelay(ownerId);
        const claim = async () =>
            await relay.mutation(devices.claimDeviceCall as never, { callId: call._id, claimId: "window-a", deviceId: device.deviceId } as never);

        expect(await claim()).toMatchObject({ claimed: true });

        await fileUnder(threadId, { projectId: moved });

        expect(await claim()).toEqual({ claimed: false });
        expect(((await rows("deviceCalls", { _id: call._id }))[0] as Row).error).toBe(CONTEXT_SCOPE_NOTICE);
    });

    it("lists and claims a call that is still for the project the thread has", async () => {
        const { call, device } = await queued();

        expect(
            await (await ownRelay(ownerId)).mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never),
        ).toMatchObject({
            claimed: true,
        });
    });

    const payloadOf = async (identity: ReturnType<typeof as>, call: Row, deviceId: string, claimId = "window-a") =>
        (await identity.query(devices.getClaimedDeviceCall as never, { callId: call._id, claimId, deviceId } as never)) as {
            envelope: string;
            signature: string;
        } | null;

    it("approves, once the scope is restored, a call that was listed blank, with a claim that carries no text, and gives the relay its payload by query", async () => {
        const { call, device, moved, original } = await queued();
        const relay = await ownRelay(ownerId);

        await limitTo(device, [moved]);
        expect(await pendingFor(relay, device.deviceId)).toEqual([{ callId: call._id, deviceId: device.deviceId, envelope: "", signature: "" }]);

        await limitTo(device, [original]);

        // The result a runtime keeps for a day: nothing of the call in it.
        const claimed = await relay.mutation(devices.claimDeviceCall as never, { callId: call._id, claimId: "window-a", deviceId: device.deviceId } as never);

        expect(claimed).toEqual({ claimed: true });
        expect(JSON.stringify(claimed)).not.toContain("Original project rules.");

        const payload = await payloadOf(relay, call, device.deviceId);

        expect(payload?.envelope).toContain("Original project rules.");
        expect(payload).toEqual({ envelope: call.envelope, signature: call.signature });
    });

    it("gives the payload of a claimed call only to the owner's verified sign-in, for the window that claimed it, while the computer is still allowed", async () => {
        const { call, device, moved, original } = await queued();
        const relay = await ownRelay(ownerId);

        // Not claimed yet.
        expect(await payloadOf(relay, call, device.deviceId)).toBeNull();

        await relay.mutation(devices.claimDeviceCall as never, { callId: call._id, claimId: "window-a", deviceId: device.deviceId } as never);

        expect(await payloadOf(relay, call, device.deviceId)).not.toBeNull();
        // Another window, an admin acting as the person, a sign-in that cannot be verified.
        expect(await payloadOf(relay, call, device.deviceId, "window-b")).toBeNull();
        expect(await payloadOf(await impersonating(ownerId), call, device.deviceId)).toBeNull();
        expect(await payloadOf(as(ownerId), call, device.deviceId)).toBeNull();

        // The computer was narrowed away meanwhile.
        await limitTo(device, [moved]);
        expect(await payloadOf(relay, call, device.deviceId)).toBeNull();

        await limitTo(device, [original]);
        expect(await payloadOf(relay, call, device.deviceId)).not.toBeNull();
    });

    it("gives no payload for a call that carries no guidance", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await sendText(threadId);

        const call = await lastCall();
        const relay = await ownRelay(ownerId);

        await relay.mutation(devices.claimDeviceCall as never, { callId: call._id, claimId: "window-a", deviceId: device.deviceId } as never);

        expect(await payloadOf(relay, call, device.deviceId)).toBeNull();
    });

    it("does not take a guidance-bearing call for a sign-in that cannot be handed it, and leaves it for the relay", async () => {
        const { call, device } = await queued();

        for (const identity of [as(ownerId), await impersonating(ownerId)]) {
            expect(await identity.mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never)).toEqual({
                claimed: false,
            });
        }

        expect(((await rows("deviceCalls", { _id: call._id }))[0] as Row).status).toBe("pending");
        expect(
            await (await ownRelay(ownerId)).mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never),
        ).toMatchObject({
            claimed: true,
        });
    });

    it("lets an admin acting as the person neither take nor fail a call the relay's claim would refuse, and leaves its turn open", async () => {
        const { call, device, moved } = await queued();

        await limitTo(device, [moved]);

        for (const identity of [await impersonating(ownerId), as(ownerId)]) {
            expect(await identity.mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never)).toEqual({
                claimed: false,
            });
        }

        const [waiting] = await rows("deviceCalls", { _id: call._id });
        const [stream] = await rows("persistentStreams", { hostTurnId: inputOf(call).turnId });

        expect(waiting?.status).toBe("pending");
        expect(waiting?.error).toBeUndefined();
        expect(waiting?.envelope).not.toBe("");
        expect(stream?.status).not.toBe("error");
        expect(stream?.hostState).toBe("accepted");

        // The owner's own relay still refuses it, and the turn ends with the notice.
        expect(await (await ownRelay(ownerId)).mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never)).toEqual({
            claimed: false,
        });
        expect(((await rows("deviceCalls", { _id: call._id }))[0] as Row).error).toBe(CONTEXT_SCOPE_NOTICE);
    });

    it("keeps sending, and claims, when the project the person lost sight of left only skills in the guidance", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const stranger = await insertUser();
        // A project of someone else: the thread still names it, and the person cannot read it.
        const unreadable = await newProject({ title: "Not mine", userId: stranger });

        await fileUnder(threadId, { projectId: unreadable });
        await ownSkill({ instructions: "Skill notes." });

        expect((await sendText(threadId)).outcome).toBe("sent");

        const context = (await lastContext()) as string;

        expect(context).toContain("Skill notes.");
        expect(context).not.toContain("Rule file");

        const call = await lastCall();
        const claimed = await (await ownRelay(ownerId)).mutation(devices.claimDeviceCall as never, { callId: call._id, deviceId: device.deviceId } as never);

        expect(claimed).toMatchObject({ claimed: true });
    });
});

describe("a lookup that fails while the guidance is decided", () => {
    it("sends the typed prompt without it, records nothing, and carries the guidance on the next send", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        vi.mocked(scope.resolveThreadProject).mockRejectedValueOnce(new Error("D1 unavailable"));

        expect((await sendText(threadId, "fix the failing test")).outcome).toBe("sent");
        expect(inputOf(await lastCall()).text).toBe("fix the failing test");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);

        const session = await sessionOf(threadId);

        expect(session.contextStamp).toBeUndefined();
        expect(session.contextDigest).toBeUndefined();

        await deliverTurn(device, threadId);
        await sendText(threadId, "again");

        expect(await lastContext()).toContain("## Skill: /review");
    });
});

describe("a queue with guidance the sign-in cannot receive", () => {
    it("lists a Stop queued behind more hidden guidance-bearing calls than one page holds", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const base = {
            deadline: Date.now() + 600_000,
            deviceId: device.deviceId,
            deviceName: "Laptop",
            envelope: '{"input":{"context":"private"}}',
            signature: "sig",
            status: "pending",
            taintedBy: [],
            threadId,
            userId: ownerId,
        };

        await run(async (ctx) => {
            for (let index = 0; index < 11; index += 1) {
                await ctx.db.insert("deviceCalls", {
                    ...base,
                    createdAt: Date.now() - 100_000 + index,
                    input: JSON.stringify({ context: "private", turnId: `t${index}` }),
                    toolName: "acp_send",
                } as never);
            }

            await ctx.db.insert("deviceCalls", { ...base, createdAt: Date.now() - 1000, envelope: "{}", input: "{}", toolName: "acp_cancel" } as never);
        });

        // A sign-in that cannot be verified is handed none of the guidance, and the Stop queued behind all of it is still listed.
        const listed = await pendingFor(as(ownerId), device.deviceId);
        const [stop] = await rows("deviceCalls", { toolName: "acp_cancel" });

        expect(listed.map((call) => call.callId)).toEqual([stop?._id]);
    });
});

describe("skills too large to read with one send", () => {
    it("sends the prompt without guidance, and leaves the session's digest and stamp as they were", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        // Five skills of 1.9 MB: 9.5 MB of rows, past the 8 MiB the send may read of them. The reader stops as soon as it has.
        for (let index = 0; index < 5; index += 1) {
            const skillId = await newSkill({ instructions: "x".repeat(1_900_000), name: `Big ${index}`, slug: `big${index}` });

            await run(async (ctx) => await ctx.db.insert("userSkills", { addedAt: 0, autoRun: false, enabled: true, skillId, userId: ownerId } as never));
        }

        expect((await sendText(threadId, "fix the failing test")).outcome).toBe("sent");
        expect(Object.hasOwn(inputOf(await lastCall()), "context")).toBe(false);
        expect(inputOf(await lastCall()).text).toBe("fix the failing test");

        const session = await sessionOf(threadId);

        expect(session.contextStamp).toBeUndefined();
        expect(session.contextDigest).toBeUndefined();
        expect(session.contextCheckedAt).toBeUndefined();
    });
});

describe("a refusal that arrives after the opt-in was renewed", () => {
    it("records the computer's manifest value on the call it queues, and only on one that carries guidance", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);
        const [row] = await rows("devices", { _id: device.deviceId });

        await ownSkill();
        await sendText(threadId);

        expect((await lastCall()).manifestIssuedAt).toBe(row?.manifestIssuedAt);

        await deliverTurn(device, threadId);
        await sendText(threadId, "again");

        expect((await lastCall()).manifestIssuedAt).toBeUndefined();
    });

    it("clears sharing when no newer manifest came, whatever the computer's clock says", async () => {
        // A clock five minutes ahead of ours: its manifest time is later than the call's creation on our clock.
        const device = await pairedDevice(ownerId, { acpContext: false, protocol: 4 });
        const threadId = await hostThread(device);

        await issueManifest(ownerId, device, ON, Date.now() + 300_000);
        await ownSkill();
        await sendText(threadId);
        await endLastCall("refused: context_off");

        expect(((await rows("devices", { _id: device.deviceId }))[0] as Row).contextPush).toBe(false);

        const failed = (await rows("messages", { threadId })).find((message) => message.error !== undefined);

        expect(failed?.error).toBe(CONTEXT_OFF_NOTICE);
    });

    it("tells the person to send again, and leaves sharing on", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await ownSkill();
        await sendText(threadId);

        const call = await lastCall();

        // The person switched sharing off and on again: a newer manifest, issued after the call was made, reports it on.
        await issueManifest(ownerId, device, ON, call.createdAt + 5000);
        await endLastCall("refused: context_off");

        expect(((await rows("devices", { _id: device.deviceId }))[0] as Row).contextPush).toBe(true);

        const failed = (await rows("messages", { threadId })).find((message) => message.error !== undefined);

        expect(failed?.error).toBe(CONTEXT_OFF_NOTICE);
    });
});

describe("setting a skill to run automatically", () => {
    it("moves the skills token when it creates the enabled link, and not when it only changes the flag of one", async () => {
        const skillId = await newSkill();
        const token = async () => await run(async (ctx) => await readGeneration(ctx, SKILLS_CACHE_NAME, ownerId, Date.now()));
        const before = await token();

        await as(ownerId).mutation(skillFunctions.setSkillAutoRun as never, { autoRun: true, skillId } as never);

        const created = await token();

        expect(created).not.toBe(before);

        await as(ownerId).mutation(skillFunctions.setSkillAutoRun as never, { autoRun: false, skillId } as never);

        expect(await token()).toBe(created);
    });
});

describe("what the owner sees of it", () => {
    const preview = async (threadId: string, userId = ownerId) =>
        (await as(userId).query(hostContext.previewHostContext as never, { threadId } as never)) as Row | null;

    it("lists names and sizes, never the text, and follows what the agent holds", async () => {
        const device = await pairedDevice(ownerId);
        const threadId = await hostThread(device);

        await expect(preview(threadId)).resolves.toEqual({ entries: [], omitted: [], state: "empty" });

        const skillId = await ownSkill();
        const pending = await preview(threadId);

        expect(pending).toEqual({ entries: [{ bytes: expect.any(Number), kind: "skill", name: "/review" }], omitted: [], state: "pending" });
        expect(JSON.stringify(pending)).not.toContain("Read the diff");
        // Looking changes nothing: the next send still carries it.
        await sendText(threadId);
        expect(await lastContext()).toContain("## Skill: /review");
        await deliverTurn(device, threadId);
        await expect(preview(threadId)).resolves.toMatchObject({ deliveredAt: expect.any(Number), state: "current" });

        await enableSkill(skillId, false);
        await expect(preview(threadId)).resolves.toMatchObject({ entries: [], state: "pending" });
        await sendText(threadId);
        await deliverTurn(device, threadId);
        await expect(preview(threadId)).resolves.toMatchObject({ entries: [], state: "withdrawn" });
    });

    it("names what was left out and why", async () => {
        const threadId = await hostThread(await pairedDevice(ownerId));

        await ownSkill({ instructions: "x".repeat(70_000), name: "Huge", slug: "huge" });
        await ownSkill();
        await expect(preview(threadId)).resolves.toMatchObject({
            entries: [{ name: "/review" }],
            omitted: [{ kind: "skill", name: "/huge", reason: "size" }],
            state: "pending",
        });
    });

    it("says when the computer shares nothing, or may not work on this project", async () => {
        await ownSkill();

        const off = await hostThread(await pairedDevice(ownerId, { acpContext: false, protocol: 4 }));

        await expect(preview(off)).resolves.toEqual({ entries: [], omitted: [], state: "off" });

        const limited = await pairedDevice(ownerId);
        const threadId = await hostThread(limited, "host-s2");
        const project = await newProject();

        await run(async (ctx) => await ctx.db.patch("devices", limited.deviceId as never, { projectIds: [project] } as never));
        await expect(preview(threadId)).resolves.toEqual({ entries: [], omitted: [], state: "other_projects" });
    });

    it("answers nothing for another person's chat, a deleted one and a locked one", async () => {
        const threadId = await hostThread(await pairedDevice(ownerId));

        await ownSkill();
        await expect(preview(threadId, await insertUser())).resolves.toBeNull();
        await fileUnder(threadId, { lockedAt: 1, passcodeHash: "x" });
        await expect(preview(threadId)).resolves.toBeNull();
    });
});
