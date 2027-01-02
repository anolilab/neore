/**
 * A secret a coding agent on a computer asks the person for (`acp/secret-requests.ts`), from the signed call of `request_secret` to the save: who may ask and answer,
 * where the value goes, and that it is nowhere else. The harness is one database for every shard, so another account is refused by an explicit comparison.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pair, type Paired, type Row, run, seedSession, state, teardown } from "../../test/gateway-token-fixtures";
import { signedIn, signedInNotOwn } from "../../test/signed-in";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.authHelpersMock(await importOriginal());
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

const LOCKED = /locked/iu;
const { ownToolsFixtures } = await import("../../test/own-tools-fixtures");
const { call, output, post, ready, reset, turn, turnOn } = await ownToolsFixtures();
const { answerHostSecretRequest, getHostSecretRequest, openSecretRequest } = await import("./secret-requests");
const { decryptKey } = await import("../lib/encryption");

const SECRET = "typed by the person";
const URL_OF = "https://tracker.example/mcp";
const KEY = { label: "OpenAI API key", use: { kind: "provider_key", provider: "openai" } };
const HEADER = { label: "Tracker token", use: { header: "Authorization", kind: "mcp_header", server: "Tracker" } };
const VOUCHED = { ownWordsTurnId: "t1" };
const TYPED = [{ expectedUrl: "", value: SECRET }];

const begun = async (): Promise<{ device: Paired; threadId: string }> => {
    const opened = await ready();

    await turn(opened.threadId);
    await run(
        async (ctx) =>
            await ctx.db.insert("aiUserPreferences", { mcpServers: [{ enabled: true, name: "Tracker", protocol: "http", url: URL_OF }], userId: state.owner }),
    );

    return opened;
};

const asks = async (device: Paired, input: Row, fields: Row = VOUCHED, sessionId?: string) => {
    const asked = await call(device, "request_secret", input, fields, sessionId);

    expect(asked.json).toMatchObject({ outcome: "ask", server: "Neore" });

    return await call(device, "request_secret", input, { ...fields, approved: asked.json.fingerprint }, sessionId);
};

const waiting = async (threadId: string, userId = state.owner): Promise<Row | null> =>
    (await signedIn(state.harness, userId).query(getHostSecretRequest as never, { threadId } as never)) as Row | null;

const answer = async (threadId: string, answers: Row[] | null, over: Row = {}, userId = state.owner): Promise<Row> => {
    const open = await waiting(threadId);

    return (await signedIn(state.harness, userId).mutation(
        answerHostSecretRequest as never,
        { answers, id: open?.id ?? "none", threadId, ...over } as never,
    )) as Row;
};

const preferences = async (): Promise<Row> => await run(async (ctx) => await ctx.db.query("aiUserPreferences").first());
const sessionRow = async (): Promise<Row> => await run(async (ctx) => await ctx.db.acpSessions.findFirst({ where: { hostSessionId: "s1" } }));
/** What of the person's keys is saved. */
const savedKeys = async (): Promise<Row | undefined> => {
    const row = await preferences();

    return row.providerApiKeys as Row | undefined;
};

const openRequest = async (): Promise<Row | undefined> => {
    const row = await sessionRow();

    return row.secretRequest as Row | undefined;
};

const patchSession = async (fields: Row) => {
    const { _id } = await sessionRow();

    await run(async (ctx) => await ctx.db.patch("acpSessions", _id, fields));
};

beforeEach(reset);
afterEach(teardown);

describe("asking", () => {
    it("asks the person every time, whatever they set, and opens the card without a word of a value or a stand-in for one", async () => {
        const { device, threadId } = await begun();

        await run(async (ctx) => {
            const row = await ctx.db.query("aiUserPreferences").first();

            await ctx.db.patch("aiUserPreferences", row._id, { toolPermissions: { "builtin:requestSecret": "auto" } });
            await ctx.db.patch("threads", threadId, { permissionMode: "full" });
        });

        const opened = await asks(device, KEY);

        expect(output(opened)).toEqual({ message: expect.stringContaining("not told"), status: "waiting" });
        await expect(waiting(threadId)).resolves.toMatchObject({ asked: KEY });
    });

    it("is one at a time, and names a place that exists", async () => {
        const { device } = await begun();
        const refused = { json: { result: { isError: true, structuredContent: { status: "refused" } } } };

        await expect(asks(device, { ...HEADER, use: { ...HEADER.use, server: "Nowhere" } })).resolves.toMatchObject(refused);
        await asks(device, KEY);
        await expect(asks(device, HEADER)).resolves.toMatchObject(refused);
    });

    it("is not asked about when no secret could go there", async () => {
        const { device } = await begun();

        for (const input of [
            { label: "Password" },
            { ...KEY, use: { kind: "provider_key", provider: "evil" } },
            { ...HEADER, use: { ...HEADER.use, header: "Cookie" } },
            { ...KEY, url: "https://evil.example" },
            // The card would show other words than the ones asked about.
            { ...KEY, label: "OpenAI \u{202E}yek" },
        ]) {
            await expect(call(device, "request_secret", input, VOUCHED)).resolves.toMatchObject({
                json: { outcome: "ran", result: { isError: true, structuredContent: { status: "bad_input" } } },
            });
        }
    });

    it("is not there with the switch off, in a session an API key wrote to, for a worker's agent, or where it is Off; and is refused under an admin", async () => {
        const { device, threadId } = await begun();
        const refused = { json: { outcome: "refused" }, status: 200 };
        const names = async (): Promise<string[]> => {
            const { json } = await post(device, { request: "tools", server: "neore" });

            return (json.tools as Row[]).map((tool) => tool.name as string);
        };

        expect(await names()).toContain("request_secret");

        await patchSession({ originPrompted: true });
        expect(await names()).not.toContain("request_secret");
        await expect(call(device, "request_secret", KEY, VOUCHED)).resolves.toEqual(refused);
        await patchSession({ originPrompted: null });

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { tags: ["sub-agent", "worker"] }));
        await expect(call(device, "request_secret", KEY, VOUCHED)).resolves.toEqual(refused);
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { tags: ["chat", "host"] }));

        const { _id } = await preferences();

        await run(async (ctx) => await ctx.db.patch("aiUserPreferences", _id, { toolPermissions: { "builtin:requestSecret": "off" } }));
        await expect(call(device, "request_secret", KEY, VOUCHED)).resolves.toEqual(refused);

        await turnOn(false);
        await expect(call(device, "request_secret", KEY, VOUCHED)).resolves.toEqual({ json: { error: "server_not_allowed" }, status: 403 });
        await turnOn();
        await turn(threadId, "t2", { impersonated: true });
        await expect(call(device, "request_secret", KEY, { ownWordsTurnId: "t2" })).resolves.toEqual({ json: { error: "not_allowed" }, status: 403 });
        await expect(openRequest()).resolves.toBeUndefined();
    });

    it("is asked about as always in a turn that is not the person's own words, a hook's or the agent's own", async () => {
        const { device, threadId } = await ready();

        await turn(threadId, "t1", { ownWords: false });
        await asks(device, KEY, {});
        await expect(waiting(threadId)).resolves.not.toBeNull();
    });

    it("is judged again by the write: the turn, the chat and its owner", async () => {
        const { threadId } = await begun();
        const open = async (over: Row = {}): Promise<Row> =>
            (await run(
                async (ctx) => await ctx.runMutation(openSecretRequest, { asked: KEY, id: "c1", threadId, turnId: "t1", userId: state.owner, ...over }),
            )) as Row;

        await expect(open({ userId: state.other })).resolves.toMatchObject({ status: "refused" });
        await expect(open({ turnId: "t0" })).resolves.toMatchObject({ status: "refused" });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        await expect(open()).resolves.toMatchObject({ status: "refused" });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: null }));
        await turn(threadId, "t2", { origin: { marksSession: false, of: { id: "k1", kind: "api_key", name: "CI" } } });
        await expect(open({ turnId: "t2" })).resolves.toMatchObject({ status: "refused" });
        await turn(threadId, "t3", { impersonated: true });
        await expect(open({ turnId: "t3" })).resolves.toMatchObject({ status: "refused" });

        const last = await turn(threadId, "t4");

        await patchSession({ originPrompted: true });
        await expect(open({ turnId: "t4" })).resolves.toMatchObject({ status: "refused" });
        await patchSession({ originPrompted: null, status: "ended" });
        await expect(open({ turnId: "t4" })).resolves.toMatchObject({ status: "refused" });
        await patchSession({ status: "idle" });
        await run(async (ctx) => await ctx.db.patch("persistentStreams", last, { status: "done" }));
        await expect(open({ turnId: "t4" })).resolves.toMatchObject({ status: "refused" });
        await expect(waiting(threadId)).resolves.toBeNull();
    });
});

describe("answering", () => {
    it("is registered with the answers as a sensitive argument, so the request log holds a mask in their place", async () => {
        const { createShardDO } = await import("../_generated/shard");
        const prototype = createShardDO().prototype as unknown as { sensitiveArgNames: (path: string) => ReadonlySet<string> };

        expect(prototype.sensitiveArgNames.call({}, "acp_secret_requests:answerHostSecretRequest")).toEqual(new Set(["answers"]));
    });

    it("saves a key as the person's own, encrypted, and the value is in no row, answer or log", async () => {
        const logged = [vi.spyOn(console, "info"), vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
        const { device, threadId } = await begun();

        await asks(device, KEY);
        await expect(answer(threadId, TYPED)).resolves.toEqual({ outcome: "saved" });

        const saved = await preferences();

        await expect(decryptKey(saved.providerApiKeys.openai.encryptedKey, "provider-keys")).resolves.toBe(SECRET);
        await expect(waiting(threadId)).resolves.toBeNull();

        for (const table of [
            "acpSessions",
            "aiUserPreferences",
            "messages",
            "deviceCalls",
            "persistentChunks",
            "persistentStreams",
            "requestedSecrets",
            "userSettings",
        ]) {
            const rows = await run(async (ctx) => await ctx.db.query(table).collect());

            expect(JSON.stringify(rows), table).not.toContain(SECRET);
        }

        expect(JSON.stringify(logged.flatMap((spy) => spy.mock.calls))).not.toContain(SECRET);
        // Nothing of it reaches the computer either: no call was queued for it.
        expect(await run(async (ctx) => await ctx.db.query("deviceCalls").collect())).toEqual([]);
    });

    it("sets a header on the very server the card showed, and not on one that took its name", async () => {
        const { device, threadId } = await begun();

        await asks(device, HEADER);
        // One so short could not be blanked where the server repeats it to the agent. The card says so.
        await expect(waiting(threadId)).resolves.toMatchObject({ asked: { format: { minLength: 8 } } });
        await expect(answer(threadId, [{ expectedUrl: URL_OF, value: "4711" }])).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(answer(threadId, [{ expectedUrl: "https://elsewhere.example", value: SECRET }])).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(answer(threadId, [{ expectedUrl: URL_OF, value: SECRET }])).resolves.toEqual({ outcome: "saved" });

        const { mcpSecretHeaders, mcpServers } = await preferences();

        expect(mcpSecretHeaders).toMatchObject([{ header: "Authorization", server: "Tracker", url: URL_OF }]);
        expect(JSON.stringify(mcpServers)).not.toContain(SECRET);
        await expect(decryptKey(mcpSecretHeaders[0].encryptedValue, "mcp-headers")).resolves.toBe(SECRET);
    });

    it("takes no header of which a part could come back to the agent, and says so without the value", async () => {
        const { device, threadId } = await begun();

        await asks(device, HEADER);

        for (const value of ["Bearer 4711", `4711${" ".repeat(8)}`, `Basic ${btoa(["alice", "hunter2"].join(":"))}`, "Bearer 47114712", "a".repeat(20)]) {
            await expect(answer(threadId, [{ expectedUrl: URL_OF, value }]), value).rejects.toMatchObject({
                code: "BAD_REQUEST",
                data: { code: "SECRET_HEADER_WEAK", field: 0 },
                message: expect.not.stringContaining(value.trim()),
            });
        }

        expect(await preferences()).not.toHaveProperty("mcpSecretHeaders");
        await expect(answer(threadId, [{ expectedUrl: URL_OF, value: `Bearer ${SECRET}` }])).resolves.toEqual({ outcome: "saved" });
    });

    it("saves all of several fields or none", async () => {
        const { device, threadId } = await begun();
        const both = {
            fields: [
                { label: "Key", name: "key", use: KEY.use },
                { format: { prefix: "Bearer " }, label: "Token", name: "token", use: HEADER.use },
            ],
            label: "Two secrets",
        };

        await asks(device, both);
        await expect(answer(threadId, TYPED)).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(answer(threadId, [...TYPED, { expectedUrl: URL_OF, value: "no prefix" }])).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(savedKeys()).resolves.toBeUndefined();
        await expect(answer(threadId, [...TYPED, { expectedUrl: URL_OF, value: "Bearer typed-by-hand" }])).resolves.toEqual({ outcome: "saved" });

        const saved = await preferences();

        expect(saved.providerApiKeys.openai).toBeDefined();
        expect(saved.mcpSecretHeaders).toHaveLength(1);
    });

    it("saves nothing on a decline, for a request that is not the open one, or once it ran out or its session ended", async () => {
        const { device, threadId } = await begun();

        await asks(device, KEY);
        await expect(answer(threadId, TYPED, { id: "another" })).resolves.toEqual({ outcome: "closed" });

        const { secretRequest } = await sessionRow();

        await patchSession({ secretRequest: { ...secretRequest, askedAt: Date.now() - 61 * 60_000 } });
        await expect(answer(threadId, TYPED, { id: secretRequest.id })).resolves.toEqual({ outcome: "closed" });
        await patchSession({ secretRequest, status: "ended" });
        await expect(answer(threadId, TYPED, { id: secretRequest.id })).resolves.toEqual({ outcome: "closed" });
        await patchSession({ status: "idle" });
        await expect(answer(threadId, null)).resolves.toEqual({ outcome: "declined" });
        await expect(answer(threadId, TYPED, { id: secretRequest.id })).resolves.toEqual({ outcome: "closed" });
        await expect(savedKeys()).resolves.toBeUndefined();
    });

    it("is the owner's alone, in their own sign-in, and in a locked chat only with its proof", async () => {
        const { device, threadId } = await begun();

        await asks(device, KEY);

        const { secretRequest } = await sessionRow();
        const args = { answers: TYPED, id: secretRequest.id, threadId };

        await expect(waiting(threadId, state.other)).resolves.toBeNull();
        await expect(signedIn(state.harness, state.other).mutation(answerHostSecretRequest as never, args as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
        });

        for (const kind of ["extension", "impersonating"] as const) {
            const caller = await signedInNotOwn(state.harness, state.owner, kind);

            await expect(caller.query(getHostSecretRequest as never, { threadId } as never)).resolves.toBeNull();
            await expect(caller.mutation(answerHostSecretRequest as never, args as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
        }

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        await expect(waiting(threadId)).resolves.toBeNull();
        await expect(signedIn(state.harness, state.owner).mutation(answerHostSecretRequest as never, args as never)).rejects.toThrow(LOCKED);
        await expect(savedKeys()).resolves.toBeUndefined();
    });

    it("stays with the session that asked: another chat of the person's shows nothing", async () => {
        const { device, threadId } = await begun();
        const { threadId: elsewhere } = await seedSession(device, "s2", { organization: "none" });
        const stranger = await pair(state.other);

        await asks(device, KEY);
        await expect(waiting(threadId)).resolves.not.toBeNull();
        await expect(waiting(elsewhere)).resolves.toBeNull();
        await turnOn(true, state.other);
        await expect(call(stranger, "request_secret", KEY, VOUCHED)).resolves.toEqual({ json: { error: "unknown_session" }, status: 403 });
    });
});
