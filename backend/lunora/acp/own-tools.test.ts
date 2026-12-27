/**
 * Neore's own tools for a coding agent on a paired computer (`acp/own-tools.ts`, through `POST /hosts/mcp`): off until the person turns them on,
 * reads only, and only what the agent's owner may read from that chat. The harness is one database for every shard, so each refusal of another
 * account's data is proved by an explicit owner comparison, never by shard isolation.
 */
import type { Id } from "../_generated/dataModel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    as,
    fakes,
    httpContext,
    pair,
    type Paired,
    registerModules,
    type Row,
    run,
    seedSession,
    setup,
    state,
    teardown,
} from "../../test/gateway-token-fixtures";

const provider = vi.hoisted(() => {
    return { hostOpened: 0, impersonatedBy: undefined as string | undefined };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const signedInAs = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId
            ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: provider.impersonatedBy, isAdmin: false, userId: context.auth.userId }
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
// No pull request host is reached in these tests: a link check refuses first.
vi.mock("../source-control/open-host", () => {
    return {
        openHost: async () => {
            provider.hostOpened += 1;

            throw new Error("no host in this test");
        },
    };
});

const { signDevicePayload } = await import("../devices/lib/signing");
const connectedServers = await import("./connected-servers");
const { hostMcpHttpAction } = await import("./mcp-proxy");
const { createHostStream } = await import("../chat/streaming/persistent/host");
const { resetFloodGuard, resetOwnerCache } = await import("./http");
const { NEORE_TOOLS_KEY } = await import("./lib/own-tools-key");

const MODULES = {
    acp_connected_servers: connectedServers,
    acp_own_tools_reads: await import("./own-tools-reads"),
    agent_threads: await import("../agent/threads"),
    auth_functions: await import("../auth/functions"),
    auth_organization_policy: await import("../auth/organization-policy"),
    bots_functions: await import("../bots/functions"),
    chat_sensitive_terms_store: await import("../chat/sensitive-terms-store"),
    chat_tool_permissions: await import("../chat/tool-permissions"),
    connectors_store: await import("../connectors/store"),
    projects_tool_choice: await import("../projects/tool-choice"),
    source_control_pr_agent: await import("../source-control/pr-agent"),
};

let nonces = 0;

const post = async (device: Paired, fields: Row, sessionId = "s1") => {
    const payload = JSON.stringify({ check: "mcp", deviceId: device.deviceId, issuedAt: Date.now(), kind: "turn", sessionId, v: 1, ...fields });
    const signature = await signDevicePayload(device.secret, "turn", payload);
    const response = await hostMcpHttpAction(
        httpContext(),
        new Request("https://example.test/hosts/mcp", { body: JSON.stringify({ payload, signature }), method: "POST" }),
    );

    return { json: (await response.json()) as Row, status: response.status };
};

const call = async (device: Paired, tool: string, input: Row = {}, fields: Row = {}, sessionId?: string) => {
    nonces += 1;

    return await post(device, { arguments: input, nonce: `n${String(nonces)}`, request: "call", server: "neore", tool, ...fields }, sessionId);
};

/** What a tool that ran answered. */
const output = (answer: { json: Row }): Row => answer.json.result.structuredContent as Row;

const turnOn = async (allowed = true, userId = state.owner) =>
    await as(userId).mutation(connectedServers.setCodingAgentServer as never, { allowed, serverKey: NEORE_TOOLS_KEY } as never);

const chat = async (fields: Row): Promise<string> =>
    await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "A chat", updatedAt: 1, userId: state.owner, ...fields }));

const say = async (threadId: string, order: number, role: "assistant" | "user", text: string, userId = state.owner, extra: Row = {}) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: role === "user" ? { content: text, role } : { content: [{ text, type: "text" }], role },
                order,
                status: "success",
                stepOrder: role === "user" ? 0 : 1,
                text,
                threadId,
                tool: false,
                userId,
                ...extra,
            }),
    );

/** A paired computer with an open personal chat and Neore's tools turned on. */
const ready = async () => {
    const device = await pair(state.owner);
    const { threadId } = await seedSession(device, "s1", { organization: "none" });

    await turnOn();

    return { device, threadId };
};

const listedIds = async (device: Paired): Promise<string[]> => (output(await call(device, "list_chats")).chats as Row[]).map((listed) => listed.id as string);

beforeEach(async () => {
    await setup();
    await registerModules(MODULES);
    provider.hostOpened = 0;
    provider.impersonatedBy = undefined;
    fakes.jobs.length = 0;
    resetFloodGuard();
    resetOwnerCache();
});

afterEach(teardown);

describe("the switch", () => {
    it("is off until the person turns it on, and stops when they turn it off", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "s1", { organization: "none" });

        await expect(post(device, { request: "servers" })).resolves.toEqual({ json: { servers: [] }, status: 200 });
        await expect(call(device, "list_chats")).resolves.toEqual({ json: { error: "server_not_allowed" }, status: 403 });

        await turnOn();

        await expect(post(device, { request: "servers" })).resolves.toEqual({ json: { servers: [{ id: "neore", name: "Neore" }] }, status: 200 });

        const listed = await post(device, { request: "tools", server: "neore" });

        expect(listed.json.tools.map((tool: Row) => tool.name)).toEqual(["list_chats", "read_chat", "read_pull_request", "read_failing_checks"]);
        expect(listed.json.tools.every((tool: Row) => (tool.annotations as Row).readOnlyHint === true)).toBe(true);

        await turnOn(false);

        await expect(call(device, "list_chats")).resolves.toEqual({ json: { error: "server_not_allowed" }, status: 403 });
    });

    it("is the person's own to set, and not while an admin acts as them", async () => {
        provider.impersonatedBy = "admin";

        await expect(turnOn()).rejects.toThrow("acting as another person");
    });

    it("survives a change of another server's switch", async () => {
        const { device } = await ready();
        const url = "https://tracker.example/mcp";
        const { mcpServerKey } = await import("../bots/tool-selectors");

        await run(
            async (ctx) =>
                await ctx.db.insert("aiUserPreferences", { mcpServers: [{ enabled: true, name: "Tracker", protocol: "http", url }], userId: state.owner }),
        );
        await as(state.owner).mutation(connectedServers.setCodingAgentServer as never, { allowed: true, serverKey: mcpServerKey(url) } as never);

        await expect(post(device, { request: "servers" })).resolves.toMatchObject({ json: { servers: [{ id: "neore" }, { id: "server:Tracker" }] } });
    });

    it("leaves out and refuses both chat tools when the person set List Chats to Off, also for a session not saved yet", async () => {
        const { device } = await ready();

        await run(async (ctx) => await ctx.db.insert("aiUserPreferences", { toolPermissions: { "builtin:listChats": "off" }, userId: state.owner }));

        const listed = await post(device, { request: "tools", server: "neore" });
        const unsaved = await post(device, { request: "tools", server: "neore" }, "typed-here");

        for (const answer of [listed, unsaved]) {
            expect(answer.json.tools.map((tool: Row) => tool.name)).toEqual(["read_pull_request", "read_failing_checks"]);
        }

        await expect(call(device, "read_chat", { chatId: "x" })).resolves.toEqual({ json: { outcome: "refused" }, status: 200 });
        await expect(call(device, "list_chats")).resolves.toEqual({ json: { outcome: "refused" }, status: 200 });
    });

    it("asks when the person set a tool to Ask, and runs it only with the fingerprint they were asked with, whatever the chat's mode", async () => {
        const { device, threadId } = await ready();

        await run(async (ctx) => {
            await ctx.db.insert("aiUserPreferences", { toolPermissions: { "builtin:readPullRequest": "ask" }, userId: state.owner });
            await ctx.db.patch("threads", threadId, { permissionMode: "full" });
        });

        const asked = await call(device, "read_pull_request", { number: 7, repository: "acme/site" });

        expect(asked.json).toMatchObject({ outcome: "ask", server: "Neore", title: "Read pull request" });
        await expect(call(device, "read_pull_request", { number: 7, repository: "acme/site" }, { approved: "made-up" })).resolves.toMatchObject({
            json: { outcome: "ask" },
        });

        const approved = await call(device, "read_pull_request", { number: 7, repository: "acme/site" }, { approved: asked.json.fingerprint });

        expect(approved.json.result).toMatchObject({ structuredContent: { status: "not_linked" } });
    });
});

describe("which chats an agent reads", () => {
    it("lists the owner's own chats of the same space, and none of anybody else's", async () => {
        const { device, threadId } = await ready();
        const mine = await chat({ title: "Mine" });
        const strangers = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Theirs", updatedAt: 1, userId: state.other }));
        const shared = await chat({ orgSharedWith: state.orgId });
        const group = await chat({ groupChat: { mode: "supervisor", participants: [] } });
        const locked = await chat({ lockedAt: 1 });
        const temporary = await chat({ isTemporary: true });
        const deleting = await chat({ deletingAt: 1 });
        const otherSpace = await chat({ organizationId: state.orgId });
        const publicChat = await chat({ isPublic: true });
        const movedOut = await chat({ organizationId: "", title: "Moved out of a team" });

        const ids = await listedIds(device);

        expect(ids).toEqual(expect.arrayContaining([mine, threadId, movedOut]));

        for (const hidden of [strangers, shared, group, locked, temporary, deleting, otherSpace, publicChat]) {
            expect(ids).not.toContain(hidden);
        }
    });

    it("reads only a chat it could list, as if the others did not exist", async () => {
        const { device } = await ready();
        const mine = await chat({ title: "Mine" });
        const strangers = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Theirs", updatedAt: 1, userId: state.other }));
        const locked = await chat({ lockedAt: 1 });
        const otherSpace = await chat({ organizationId: state.orgId });

        await say(mine, 0, "user", "What is the deploy key called?");
        await say(mine, 1, "assistant", "It is DEPLOY_TOKEN.");
        await say(strangers, 0, "user", "their words", state.other);
        await say(locked, 0, "user", "locked words");

        const read = await call(device, "read_chat", { chatId: mine });

        expect(output(read)).toMatchObject({
            id: mine,
            messages: [
                { role: "user", text: "What is the deploy key called?" },
                { role: "assistant", text: "It is DEPLOY_TOKEN." },
            ],
            more: false,
            title: "Mine",
        });

        for (const hidden of [strangers, locked, otherSpace, "not-an-id"]) {
            const refused = await call(device, "read_chat", { chatId: hidden });

            expect(refused.json.result).toMatchObject({ isError: true, structuredContent: { status: "not_found" } });
            expect(JSON.stringify(refused)).not.toContain("words");
        }
    });

    it("returns only the owner's own turns of a chat that was shared once", async () => {
        const { device } = await ready();
        const once = await chat({ title: "Once shared" });

        await say(once, 0, "user", "My question");
        await say(once, 1, "assistant", "My answer");
        await say(once, 2, "user", "A teammate's words", state.other);
        await say(once, 3, "assistant", "A reply stored with the teammate's terms", state.owner, { maskOwner: state.other });
        // A continuation after an approval is saved under the owner, whoever's turn it continues.
        await say(once, 4, "assistant", "A reply to the teammate saved under the owner");
        await say(once, 5, "user", "My next question");
        await say(once, 6, "assistant", "My next answer");

        const read = output(await call(device, "read_chat", { chatId: once }));

        expect((read.messages as Row[]).map((message) => message.text)).toEqual(["My question", "My answer", "My next question", "My next answer"]);
    });

    it("leaves out a reply whose prompt lies before the rows it read", async () => {
        const { device } = await ready();
        const once = await chat({ title: "Once shared" });

        await say(once, 0, "user", "A teammate's words", state.other);

        for (const order of [1, 2, 3]) {
            await say(once, order, "assistant", `A reply to the teammate saved under the owner ${String(order)}`);
        }

        const read = output(await call(device, "read_chat", { chatId: once, limit: 1 }));

        expect(read).toMatchObject({ messages: [], more: true });
    });

    it("leaves out the turn a prompt marked as someone else's words began, though it is saved under the owner", async () => {
        const { device } = await ready();
        const { guestTextPart } = await import("../chat/lib/attached-text");
        const mine = await chat({ title: "Mine" });
        const guest = (text: string) => {
            return { message: { content: [guestTextPart(text, true)], role: "user" } };
        };

        await say(mine, 0, "user", "My question");
        await say(mine, 1, "assistant", "My answer");
        await say(mine, 2, "user", "A guest's note", state.owner, guest("A guest's note"));
        await say(mine, 3, "assistant", "A reply to the guest's note");
        await say(mine, 4, "user", "My next question");
        await say(mine, 5, "assistant", "My next answer");

        const read = output(await call(device, "read_chat", { chatId: mine }));

        expect((read.messages as Row[]).map((message) => message.text)).toEqual(["My question", "My answer", "My next question", "My next answer"]);
    });

    it("never lists or reads a chat that opens with someone else's words, such as a copy of their shared chat", async () => {
        const { device } = await ready();
        const { guestTextPart } = await import("../chat/lib/attached-text");
        const copy = await chat({ title: "Their plan" });

        await say(copy, 1, "user", "Their prompt", state.owner, { message: { content: [guestTextPart("Their prompt", true)], role: "user" } });
        await say(copy, 1, "assistant", "The reply they got");

        const read = await call(device, "read_chat", { chatId: copy });

        expect(await listedIds(device)).not.toContain(copy);
        expect(read.json.result).toMatchObject({ isError: true, structuredContent: { status: "not_found" } });
        expect(JSON.stringify(read)).not.toContain("Their");
    });

    it("never lists or reads a sub-agent's or a worker's chat", async () => {
        const { device } = await ready();

        for (const tags of [["sub-agent"], ["worker"]]) {
            const child = await chat({ tags, title: "A brief" });

            await say(child, 0, "user", "A brief the lead's model wrote");

            const read = await call(device, "read_chat", { chatId: child });

            expect(await listedIds(device)).not.toContain(child);
            expect(read.json.result).toMatchObject({ isError: true, structuredContent: { status: "not_found" } });
        }
    });

    it("reads nothing from a worker's chat or from an agent's chat that is shared", async () => {
        const { device, threadId } = await ready();
        const mine = await chat({ title: "Mine" });

        await say(mine, 0, "user", "private words");

        for (const patch of [{ tags: ["worker"] }, { orgSharedWith: state.orgId, tags: [] }]) {
            await run(async (ctx) => await ctx.db.patch("threads", threadId, patch));

            const listed = await call(device, "list_chats");
            const read = await call(device, "read_chat", { chatId: mine });

            expect(JSON.stringify([listed, read])).not.toContain("private words");
            expect(JSON.stringify(listed)).not.toContain(mine);
        }
    });

    it("masks the person's sensitive terms in titles and messages", async () => {
        const { device } = await ready();
        const mine = await chat({ title: "Project Bluebird plan" });
        // A term across the point where text is cut is masked whole, never left with its start showing.
        const long = await chat({ title: `${"t".repeat(195)} Bluebird` });

        // A long term masked early in the text pulls a term cut in half at the end back inside the limit: that half is never shown.
        const longTerm = `${"Quokka".repeat(16)}Zeta`;
        const sliding = await chat({ title: "Sliding" });

        await say(mine, 0, "user", "Ship Bluebird on Friday");
        await say(long, 0, "user", `${"x".repeat(3995)} Bluebird`);
        await say(sliding, 0, "user", `${longTerm} ${"x".repeat(3948)} ${longTerm} ${"y".repeat(300)}`);
        const { setSensitiveTerms } = await import("../chat/sensitive-terms-store");

        await as(state.owner).mutation(setSensitiveTerms as never, { terms: ["Bluebird", longTerm] } as never);

        const answers = JSON.stringify([
            await call(device, "list_chats"),
            await call(device, "read_chat", { chatId: mine }),
            await call(device, "read_chat", { chatId: long }),
            await call(device, "read_chat", { chatId: sliding }),
        ]);

        expect(answers).not.toContain("Blue");
        expect(answers).not.toContain("QuokkaQuokka");
        expect(answers).toContain("Ship ");
    });

    it("refuses a cursor that no earlier call gave", async () => {
        const { device } = await ready();

        const refused = await call(device, "list_chats", { cursor: "not-a-cursor" });

        expect(refused.json.result).toMatchObject({ isError: true, structuredContent: { status: "bad_input" } });
    });

    it("keeps to the computer's projects", async () => {
        const { device, threadId } = await ready();
        const [inside, outside] = await run(async (ctx) => [
            await ctx.db.insert("projects", { createdAt: 0, title: "In", updatedAt: 0, userId: state.owner }),
            await ctx.db.insert("projects", { createdAt: 0, title: "Out", updatedAt: 0, userId: state.owner }),
        ]);
        const kept = await chat({ projectId: inside });
        const left = await chat({ projectId: outside });
        const none = await chat({});

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { projectId: inside });
            await ctx.db.patch("devices", device.deviceId, { projectIds: [inside] });
        });

        const ids = await listedIds(device);

        expect(ids).toContain(kept);
        expect(ids).not.toContain(left);
        expect(ids).not.toContain(none);
        await expect(call(device, "read_chat", { chatId: left })).resolves.toMatchObject({ json: { result: { structuredContent: { status: "not_found" } } } });
    });

    it("refuses arguments of the wrong shape and keys it does not know", async () => {
        const { device } = await ready();

        for (const input of [{ chatId: 7 }, { chatId: "x", limit: 0 }, { chatId: "x", limit: 51 }, { chatId: "x", extra: true }, {}]) {
            const refused = await call(device, "read_chat", input);

            expect(refused.json.result).toMatchObject({ isError: true, structuredContent: { status: "bad_input" } });
        }
    });
});

describe("pull requests", () => {
    it("reads only a pull request linked to the agent's chat: anything else is refused before a host is reached", async () => {
        const { device } = await ready();

        const refused = await call(device, "read_pull_request", { number: 7, repository: "acme/site" });

        expect(refused.json.result).toMatchObject({ isError: true, structuredContent: { status: "not_linked" } });

        const failing = await call(device, "read_failing_checks", {});

        expect(failing.json.result).toMatchObject({ isError: true, structuredContent: { status: "none_linked" } });
        expect(provider.hostOpened).toBe(0);
    });

    it("does not read another account's link to the same chat id", async () => {
        const { device, threadId } = await ready();

        await run(
            async (ctx) =>
                await ctx.db.insert("pullRequestThreads", {
                    createdAt: 1,
                    kind: "linked",
                    number: 7,
                    repository: "acme/site",
                    threadId: threadId as Id<"threads">,
                    userId: state.other,
                }),
        );

        const refused = await call(device, "read_pull_request", { number: 7, repository: "acme/site" });

        expect(refused.json.result).toMatchObject({ structuredContent: { status: "not_linked" } });
        expect(provider.hostOpened).toBe(0);
    });
});

describe("who may ask", () => {
    it("calls nothing for a session the backend does not know yet, or another account's computer", async () => {
        const { device } = await ready();
        const stranger = await pair(state.other);

        await expect(post(device, { request: "tools", server: "neore" }, "typed-here")).resolves.toMatchObject({ status: 200 });
        await expect(call(device, "list_chats", {}, {}, "typed-here")).resolves.toMatchObject({ json: { error: "unknown_session" } });
        await expect(call(stranger, "list_chats")).resolves.toEqual({ json: { error: "unknown_session" }, status: 403 });
    });

    it("does nothing in a turn an admin acting as the person began", async () => {
        const { device, threadId } = await ready();

        await run(
            async (ctx) =>
                await createHostStream(
                    ctx,
                    {
                        hostState: "accepted",
                        impersonated: true,
                        messageId: "m",
                        threadId: threadId as Id<"threads">,
                        turnId: crypto.randomUUID(),
                        userId: state.owner,
                    },
                    Date.now(),
                ),
        );

        await expect(call(device, "list_chats")).resolves.toMatchObject({ json: { error: "not_allowed" }, status: 403 });
    });

    it("runs a signed call once", async () => {
        const { device } = await ready();

        await call(device, "list_chats", {}, { nonce: "same" });

        await expect(call(device, "list_chats", {}, { nonce: "same" })).resolves.toEqual({ json: { error: "replayed" }, status: 403 });
    });

    it("stops for an ended session", async () => {
        const { device } = await ready();

        await run(async (ctx) => {
            const session = await ctx.db.acpSessions.findFirst({ where: { hostSessionId: "s1" } });

            await ctx.db.patch("acpSessions", session._id, { status: "ended" });
        });

        await expect(call(device, "list_chats")).resolves.toMatchObject({ json: { error: "ended" }, status: 403 });
    });

    it("stops for a locked chat", async () => {
        const { device, threadId } = await ready();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        await expect(call(device, "list_chats")).resolves.toMatchObject({ json: { error: "locked" }, status: 403 });
    });
});
