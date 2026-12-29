/**
 * Neore's own tools for a coding agent on a paired computer (`acp/own-tools.ts`, through `POST /hosts/mcp`): off until the person turns them on,
 * reads only what the agent's owner may read from that chat, and the one tool that changes something (a pull request watch) asks every time. The harness is one database for every shard, so each refusal of another
 * account's data is proved by an explicit owner comparison, never by shard isolation.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
const { WORDS_MARK_VERSION } = await import("../agent/others-words");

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
    source_control_pr_watch: await import("../source-control/pr-watch"),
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

/** A chat the person types into (`tags: ["chat"]`), with no rows. */
const chat = async (fields: Row): Promise<string> =>
    await run(
        async (ctx) => await ctx.db.insert("threads", { status: "active", tags: ["chat"], title: "A chat", updatedAt: 1, userId: state.owner, ...fields }),
    );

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
                ...(role === "user" && { typedText: text }),
                userId,
                ...extra,
            }),
    );

/** A chat that opens with a prompt the owner typed, as every chat the agent may read does. */
const opened = async (fields: Row, words = "Opening words"): Promise<string> => {
    const id = await chat(fields);

    await say(id, 0, "user", words);

    return id;
};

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

        expect(listed.json.tools.map((tool: Row) => tool.name)).toEqual([
            "list_chats",
            "read_chat",
            "read_pull_request",
            "read_failing_checks",
            "watch_pull_request",
        ]);

        // Every tool but the watch is a read; the watch says it changes something, and that it deletes nothing and reaches no outside server.
        for (const tool of listed.json.tools as Row[]) {
            expect(tool.annotations).toEqual(
                tool.name === "watch_pull_request"
                    ? { destructiveHint: false, openWorldHint: false, readOnlyHint: false }
                    : { openWorldHint: false, readOnlyHint: true },
            );
        }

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
            expect(answer.json.tools.map((tool: Row) => tool.name)).toEqual(["read_pull_request", "read_failing_checks", "watch_pull_request"]);
        }

        await expect(call(device, "read_chat", { chatId: "x" })).resolves.toEqual({ json: { outcome: "refused" }, status: 200 });
        await expect(call(device, "list_chats")).resolves.toEqual({ json: { outcome: "refused" }, status: 200 });
    });

    it("leaves out and refuses a pull request tool the person set to Off", async () => {
        const { device } = await ready();

        await run(
            async (ctx) =>
                await ctx.db.insert("aiUserPreferences", {
                    toolPermissions: { "builtin:readFailingChecks": "off", "builtin:readPullRequest": "off" },
                    userId: state.owner,
                }),
        );

        const listed = await post(device, { request: "tools", server: "neore" });

        expect(listed.json.tools.map((tool: Row) => tool.name)).toEqual(["list_chats", "read_chat", "watch_pull_request"]);

        for (const name of ["read_pull_request", "read_failing_checks"]) {
            await expect(call(device, name, { number: 7, repository: "acme/site" })).resolves.toEqual({ json: { outcome: "refused" }, status: 200 });
        }

        expect(provider.hostOpened).toBe(0);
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
    it("lists the owner's own chats of the same space that they type into, and none of anybody else's", async () => {
        const { device } = await ready();
        const { withNotTypedMarks } = await import("../lib/not-typed-text");
        const mine = await opened({ title: "Mine" });
        const strangers = await run(
            async (ctx) => await ctx.db.insert("threads", { status: "active", tags: ["chat"], title: "Theirs", updatedAt: 1, userId: state.other }),
        );
        const shared = await opened({ orgSharedWith: state.orgId });
        const group = await opened({ groupChat: { mode: "supervisor", participants: [] } });
        const locked = await opened({ lockedAt: 1 });
        const temporary = await opened({ isTemporary: true });
        const deleting = await opened({ deletingAt: 1 });
        const trashed = await opened({ deleted: true });
        const otherSpace = await opened({ organizationId: state.orgId });
        const publicChat = await opened({ isPublic: true });
        const movedOut = await opened({ organizationId: "", title: "Moved out of a team" });
        // Chats nobody types into, or whose words are not all the person's: a copy or branch (untagged), a trigger's, a pull request's.
        const untagged = await opened({ tags: undefined });
        const trigger = await opened({ tags: ["trigger"] });
        const develop = await opened({ tags: ["chat", "develop"] });
        // A chat run on a computer whose first prompt is not marked as typed: one from before the mark, a hook's, an imported transcript's.
        const onComputer = await opened({ runner: "host", tags: ["chat", "host"] });
        // A chat whose first row is no prompt the owner typed: its title may come from someone else's words.
        const noPrompt = await chat({});
        const repliedFirst = await chat({});
        const adminFirst = await chat({});

        await say(repliedFirst, 0, "assistant", "A reply first");
        await say(adminFirst, 0, "user", "An admin's words", state.owner, {
            message: { content: [withNotTypedMarks({ text: "An admin's words", type: "text" }, { impersonated: true })], role: "user" },
        });

        const ids = await listedIds(device);

        expect(ids).toEqual(expect.arrayContaining([mine, movedOut]));

        for (const hidden of [
            strangers,
            shared,
            group,
            locked,
            temporary,
            deleting,
            trashed,
            otherSpace,
            publicChat,
            untagged,
            trigger,
            develop,
            onComputer,
            noPrompt,
            repliedFirst,
            adminFirst,
        ]) {
            expect(ids).not.toContain(hidden);
        }
    });

    it("pages through every chat it may list once, with filtered chats among them", async () => {
        const { device } = await ready();
        const listable = [];

        for (let index = 0; index < 7; index += 1) {
            // Personal chats are unset or `""` once moved out of a team: the pages run across both.
            listable.push(await opened({ ...(index % 2 === 1 && { organizationId: "" }), title: `Mine ${String(index)}` }));
            await chat({ title: `No prompt ${String(index)}` });
        }

        const seen: string[] = [];
        let cursor: string | undefined;

        for (let page = 0; page < 20; page += 1) {
            const answer = output(await call(device, "list_chats", { limit: 3, ...(cursor !== undefined && { cursor }) }));

            seen.push(...(answer.chats as Row[]).map((listed) => listed.id as string));
            cursor = (answer.nextCursor as string | null) ?? undefined;

            if (cursor === undefined) {
                break;
            }
        }

        expect(seen.toSorted((a, b) => a.localeCompare(b))).toEqual(listable.toSorted((a, b) => a.localeCompare(b)));
    });

    it("reads only what the owner typed in a chat it could list, never a reply, and nothing of the others", async () => {
        const { device } = await ready();
        const mine = await opened({ title: "Mine" }, "What is the deploy key called?");
        const strangers = await run(
            async (ctx) => await ctx.db.insert("threads", { status: "active", tags: ["chat"], title: "Theirs", updatedAt: 1, userId: state.other }),
        );
        const locked = await opened({ lockedAt: 1 }, "locked words");
        const otherSpace = await opened({ organizationId: state.orgId }, "other space words");

        await say(mine, 1, "assistant", "It is DEPLOY_TOKEN.");
        await say(strangers, 0, "user", "their words", state.other);

        const read = await call(device, "read_chat", { chatId: mine });

        expect(output(read)).toMatchObject({
            id: mine,
            messages: [{ role: "user", text: "What is the deploy key called?" }],
            more: false,
            replies: false,
            title: "What is the deploy key called?",
        });
        expect(JSON.stringify(read)).not.toContain("DEPLOY_TOKEN");

        for (const hidden of [strangers, locked, otherSpace, "not-an-id"]) {
            const refused = await call(device, "read_chat", { chatId: hidden });

            expect(refused.json.result).toMatchObject({ isError: true, structuredContent: { status: "not_found" } });
            expect(JSON.stringify(refused)).not.toContain("words");
        }
    });

    it("leaves out every prompt the owner did not type, however it was saved", async () => {
        const { device } = await ready();
        const { guestTextPart } = await import("../chat/lib/attached-text");
        const { withNotTypedMarks } = await import("../lib/not-typed-text");
        const mine = await opened({ title: "Once shared" }, "My question");
        const marked = (text: string, marks: Row) => {
            return { message: { content: [withNotTypedMarks({ text, type: "text" }, marks)], role: "user" } };
        };

        await say(mine, 1, "assistant", "My answer");
        await say(mine, 2, "user", "A teammate's words", state.other);
        await say(mine, 3, "user", "A prompt stored with the teammate's terms", state.owner, { maskOwner: state.other });
        await say(mine, 4, "user", "A guest's note", state.owner, { message: { content: [guestTextPart("A guest's note", true)], role: "user" } });
        await say(mine, 5, "user", "An admin's words", state.owner, marked("An admin's words", { impersonated: true }));
        await say(mine, 6, "user", "Forwarded quotes", state.owner, marked("Forwarded quotes", { draft: "forwarded" }));
        await say(mine, 7, "user", "A teammate's message restored", state.owner, marked("A teammate's message restored", { draft: "collaborator" }));
        await say(mine, 8, "user", "No typed words", state.owner, { typedText: undefined });
        await say(mine, 8, "user", "A row with no author", state.owner, { userId: undefined });
        await say(mine, 9, "user", "My next question");

        const read = output(await call(device, "read_chat", { chatId: mine }));

        expect((read.messages as Row[]).map((message) => message.text)).toEqual(["My question", "My next question"]);
    });

    describe("a chat that runs on a computer", () => {
        const typedHere = { typedHere: true };
        const hosted = { runner: "host", tags: ["chat", "host"] };

        /** A chat with an agent on a computer that opens with a prompt its owner typed. */
        const onComputer = async (fields: Row = {}, words = "Fix the deploy"): Promise<string> => {
            const id = await chat({ ...hosted, ...fields });

            await say(id, 0, "user", words, state.owner, typedHere);

            return id;
        };

        it("gives only the prompts marked as typed by its owner, and never a reply, however clean the chat", async () => {
            const { device } = await ready();
            const { withNotTypedMarks } = await import("../lib/not-typed-text");
            const mine = await onComputer({ wordsMarkVersion: WORDS_MARK_VERSION });

            await say(mine, 0, "assistant", "The key in .env is hunter2");
            await say(mine, 1, "user", "A hook's prompt from before the mark");
            await say(mine, 2, "user", "Marked, and not typed", state.owner, {
                ...typedHere,
                message: { content: [withNotTypedMarks({ text: "Marked, and not typed", type: "text" }, { draft: "shellLink" })], role: "user" },
            });
            await say(mine, 3, "user", "Another account's", state.other, typedHere);
            await say(mine, 4, "user", "And the docs", state.owner, typedHere);

            const listed = output(await call(device, "list_chats")).chats as Row[];
            const read = output(await call(device, "read_chat", { chatId: mine }));

            expect(listed).toContainEqual(expect.objectContaining({ id: mine, title: "Fix the deploy" }));
            expect(read).toMatchObject({ replies: false, title: "Fix the deploy" });
            expect((read.messages as Row[]).map((message) => message.text)).toEqual(["Fix the deploy", "And the docs"]);
        });

        it("is read from another of the owner's computers as from its own", async () => {
            const { device } = await ready();
            const other = await pair(state.owner);
            const { threadId } = await seedSession(other, "s2", { organization: "none" });

            await run(async (ctx) => await ctx.db.patch("threads", threadId, hosted));
            await say(threadId, 0, "user", "Typed at the other computer", state.owner, typedHere);

            expect(output(await call(device, "read_chat", { chatId: threadId }))).toMatchObject({ messages: [{ text: "Typed at the other computer" }] });
        });

        it("is not read when it is locked, shared, another account's, of another space or a worker's", async () => {
            const { device } = await ready();
            const hidden = [
                await onComputer({ lockedAt: 1 }),
                await onComputer({ orgSharedWith: state.orgId }),
                await onComputer({ organizationId: state.orgId }),
                await onComputer({ tags: ["chat", "host", "worker"] }),
                await onComputer({ userId: state.other }),
            ];
            const ids = await listedIds(device);

            for (const chatId of hidden) {
                expect(ids).not.toContain(chatId);
                await expect(call(device, "read_chat", { chatId })).resolves.toMatchObject({
                    json: { result: { structuredContent: { status: "not_found" } } },
                });
            }
        });

        it("is not read outside the projects of the computer that asks, whichever computer it runs on", async () => {
            const { device, threadId } = await ready();
            const [inside, outside] = await run(async (ctx) => [
                await ctx.db.insert("projects", { createdAt: 0, title: "In", updatedAt: 0, userId: state.owner }),
                await ctx.db.insert("projects", { createdAt: 0, title: "Out", updatedAt: 0, userId: state.owner }),
            ]);
            const kept = await onComputer({ projectId: inside });
            const left = await onComputer({ projectId: outside });

            await run(async (ctx) => {
                await ctx.db.patch("threads", threadId, { projectId: inside });
                await ctx.db.patch("devices", device.deviceId, { projectIds: [inside] });
            });

            const ids = await listedIds(device);

            expect(ids).toContain(kept);
            expect(ids).not.toContain(left);
        });
    });

    describe("replies", () => {
        const stamped = { wordsMarkVersion: WORDS_MARK_VERSION };

        const texts = async (device: Paired, chatId: string): Promise<{ replies: unknown; texts: unknown[] }> => {
            const read = output(await call(device, "read_chat", { chatId }));

            return { replies: read.replies, texts: (read.messages as Row[]).map((message) => [message.role, message.text]) };
        };

        it("are read, in order, from a chat the owner started and nobody else's words ever reached, without reasoning, tools or files", async () => {
            const { device } = await ready();
            const mine = await opened({ ...stamped, title: "Mine" }, "What is the deploy key called?");

            await say(mine, 0, "assistant", "It is DEPLOY_TOKEN.", state.owner, {
                message: {
                    content: [
                        { text: "hidden thinking", type: "reasoning" },
                        { text: "It is DEPLOY_TOKEN.", type: "text" },
                        { input: {}, toolCallId: "c1", toolName: "webSearch", type: "tool-call" },
                    ],
                    role: "assistant",
                },
            });
            await say(mine, 0, "assistant", "a tool's output", state.owner, { stepOrder: 2, tool: true });
            await say(mine, 1, "user", "And where is it kept?");
            await say(mine, 1, "assistant", "In the vault.");

            expect(await texts(device, mine)).toEqual({
                replies: true,
                texts: [
                    ["user", "What is the deploy key called?"],
                    ["assistant", "It is DEPLOY_TOKEN."],
                    ["user", "And where is it kept?"],
                    ["assistant", "In the vault."],
                ],
            });
        });

        it("leave out a reply another account wrote or masked, one that did not finish, and another writer's report", async () => {
            const { device } = await ready();
            const mine = await opened({ ...stamped, title: "Mine" }, "My question");

            await say(mine, 0, "assistant", "OTHER_AUTHOR", state.other);
            await say(mine, 0, "assistant", "OTHER_MASK", state.owner, { maskOwner: state.other, stepOrder: 2 });
            await say(mine, 0, "assistant", "NOT_FINISHED", state.owner, { status: "failed", stepOrder: 3 });
            await say(mine, 0, "assistant", "A_REPORT", state.owner, { agentName: "Sub-agent", stepOrder: 4 });
            await say(mine, 0, "assistant", "The model's reply.", state.owner, { stepOrder: 5 });

            expect(await texts(device, mine)).toEqual({
                replies: true,
                texts: [
                    ["user", "My question"],
                    ["assistant", "The model's reply."],
                ],
            });
        });

        it("are never read from a chat created before the mark, or under an older mark version", async () => {
            const { device } = await ready();

            for (const fields of [{}, { wordsMarkVersion: WORDS_MARK_VERSION - 1 }]) {
                const old = await opened({ ...fields, title: "Old" }, "My question");

                await say(old, 0, "assistant", "SECRET_REPLY");

                expect(await texts(device, old)).toEqual({ replies: false, texts: [["user", "My question"]] });
            }
        });

        it("stop for good once someone else's words reached the chat, even after those words are gone", async () => {
            const { device } = await ready();
            const mine = await opened({ ...stamped, title: "Mine" }, "My question");

            await say(mine, 0, "assistant", "SECRET_REPLY");

            const theirs = await say(mine, 1, "user", "A teammate's words", state.other);

            await run(async (ctx) => await ctx.db.delete("messages", theirs as never));

            expect(await texts(device, mine)).toEqual({ replies: false, texts: [["user", "My question"]] });
        });

        it("stop for good once the chat was shared, also after the share ended", async () => {
            const { device } = await ready();
            const mine = await opened({ ...stamped, title: "Mine" }, "My question");

            await say(mine, 0, "assistant", "SECRET_REPLY");
            await run(async (ctx) => await ctx.db.patch("threads", mine as never, { isPublic: true, publicAccessToken: "t" }));
            await run(async (ctx) => await ctx.db.patch("threads", mine as never, { isPublic: false, publicAccessToken: null }));

            expect(await texts(device, mine)).toEqual({ replies: false, texts: [["user", "My question"]] });
        });
    });

    it("names a chat by the owner's first prompt, never by a stored title someone else may have set", async () => {
        const { device } = await ready();
        const renamed = await opened({ title: "A grantee's renaming" }, "My\n  own words");

        const listed = output(await call(device, "list_chats"));
        const read = output(await call(device, "read_chat", { chatId: renamed }));

        expect((listed.chats as Row[]).find((entry) => entry.id === renamed)).toMatchObject({ title: "My own words" });
        expect(read.title).toBe("My own words");
        expect(JSON.stringify([listed, read])).not.toContain("grantee");
    });

    it("never lists or reads a sub-agent's or a worker's chat", async () => {
        const { device } = await ready();

        for (const tags of [["sub-agent"], ["worker"]]) {
            const child = await opened({ tags, title: "A brief" }, "A brief the lead's model wrote");
            const read = await call(device, "read_chat", { chatId: child });

            expect(await listedIds(device)).not.toContain(child);
            expect(read.json.result).toMatchObject({ isError: true, structuredContent: { status: "not_found" } });
        }
    });

    it("reads nothing from a worker's chat or from an agent's chat that is shared", async () => {
        const { device, threadId } = await ready();
        const mine = await opened({ title: "Mine" }, "private words");

        for (const patch of [{ tags: ["worker"] }, { orgSharedWith: state.orgId, tags: [] }]) {
            await run(async (ctx) => await ctx.db.patch("threads", threadId, patch));

            const listed = await call(device, "list_chats");
            const read = await call(device, "read_chat", { chatId: mine });

            expect(JSON.stringify([listed, read])).not.toContain("private words");
            expect(JSON.stringify(listed)).not.toContain(mine);
        }
    });

    it("masks the person's sensitive terms in titles and prompts", async () => {
        const { device } = await ready();
        // A term across the point where text is cut is masked whole, never left with its start showing.
        const longTerm = `${"Quokka".repeat(16)}Zeta`;
        const mine = await opened({ title: "Project Bluebird plan" }, "Ship Bluebird on Friday");
        const long = await opened({}, `${"x".repeat(3995)} Bluebird`);
        const longTitle = await opened({}, `${"t".repeat(195)} Bluebird ${"t".repeat(300)}`);
        // A term holding two spaces stays masked in the title, whose whitespace is squeezed only after masking.
        const spaced = await opened({}, "Ask Jane  Doe about it");
        // A long term masked early in the text pulls a term cut in half at the end back inside the limit: that half is never shown.
        const sliding = await opened({ title: "Sliding" }, `${longTerm} ${"x".repeat(3948)} ${longTerm} ${"y".repeat(300)}`);
        const { setSensitiveTerms } = await import("../chat/sensitive-terms-store");

        await as(state.owner).mutation(setSensitiveTerms as never, { terms: ["Bluebird", longTerm, "Jane  Doe"] } as never);

        const answers = JSON.stringify([
            await call(device, "list_chats"),
            await call(device, "read_chat", { chatId: mine }),
            await call(device, "read_chat", { chatId: long }),
            await call(device, "read_chat", { chatId: longTitle }),
            await call(device, "read_chat", { chatId: spaced }),
            await call(device, "read_chat", { chatId: sliding }),
        ]);

        expect(answers).not.toContain("Blue");
        expect(answers).not.toContain("QuokkaQuokka");
        expect(answers).not.toContain("Jane");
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
        const kept = await opened({ projectId: inside });
        const left = await opened({ projectId: outside });
        const none = await opened({});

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

describe("watching a pull request", () => {
    const wanted = { number: 7, repository: "acme/site" };

    const link = async (threadId: string, userId = state.owner) =>
        await run(
            async (ctx) =>
                await ctx.db.insert("pullRequestThreads", {
                    createdAt: 1,
                    kind: "linked",
                    number: 7,
                    repository: "acme/site",
                    threadId: threadId as Id<"threads">,
                    userId,
                }),
        );

    const watching = async (): Promise<Row[]> =>
        await run(async (ctx) => {
            const rows: Row[] = await ctx.db.query("pullRequestThreads").collect();

            return rows.filter((row) => row.watchActive === true);
        });

    it("is listed only while the switch is on", async () => {
        const device = await pair(state.owner);

        await seedSession(device, "s1", { organization: "none" });
        await expect(post(device, { request: "tools", server: "neore" })).resolves.toMatchObject({ status: 403 });

        await turnOn();

        const listed = await post(device, { request: "tools", server: "neore" });

        expect(listed.json.tools.map((tool: Row) => tool.name)).toContain("watch_pull_request");

        await turnOn(false);

        await expect(call(device, "watch_pull_request", wanted)).resolves.toEqual({ json: { error: "server_not_allowed" }, status: 403 });
    });

    it("asks every time: by default, with a stored Always, and in full mode, and starts nothing until the fingerprint comes back", async () => {
        const { device, threadId } = await ready();

        await link(threadId);

        const asked = await call(device, "watch_pull_request", wanted);

        expect(asked.json).toMatchObject({ outcome: "ask", server: "Neore", title: "Watch pull request" });

        await run(async (ctx) => {
            await ctx.db.insert("aiUserPreferences", { toolPermissions: { "builtin:watchPullRequest": "auto" }, userId: state.owner });
            await ctx.db.patch("threads", threadId, { permissionMode: "full" });
        });

        for (const approved of [undefined, "made-up"]) {
            const again = await call(device, "watch_pull_request", wanted, approved === undefined ? {} : { approved });

            expect(again.json).toMatchObject({ fingerprint: asked.json.fingerprint, outcome: "ask" });
        }

        expect(await watching()).toHaveLength(0);
    });

    it("starts the watch for a pull request linked to the chat, once the person was asked", async () => {
        const { device, threadId } = await ready();
        const linked = await link(threadId);
        const asked = await call(device, "watch_pull_request", wanted);
        const started = await call(device, "watch_pull_request", wanted, { approved: asked.json.fingerprint });

        expect(started.json.result).toMatchObject({ structuredContent: { status: "ok" } });
        expect(started.json.result.isError).toBeUndefined();

        const row = await run(async (ctx) => await ctx.db.get("pullRequestThreads", linked));

        expect(row).toMatchObject({ threadId, userId: state.owner, watchActive: true });
        expect(row.watch.stoppedAt).toBeUndefined();

        // A second ask is answered as the cloud tool answers it, and there is no tool to stop it.
        const again = await call(device, "watch_pull_request", wanted, { approved: asked.json.fingerprint });

        expect(again.json.result).toMatchObject({ isError: true, structuredContent: { status: "already" } });

        const listed = await post(device, { request: "tools", server: "neore" });

        expect(listed.json.tools.map((tool: Row) => tool.name).filter((name: string) => name.includes("watch"))).toEqual(["watch_pull_request"]);
    });

    it("refuses a pull request that is not linked to the chat, and another account's link to it", async () => {
        const { device, threadId } = await ready();
        const asked = await call(device, "watch_pull_request", wanted);
        const approved = { approved: asked.json.fingerprint };

        const unlinked = await call(device, "watch_pull_request", wanted, approved);

        expect(unlinked.json.result).toMatchObject({ isError: true, structuredContent: { status: "not_linked" } });

        await link(threadId, state.other);

        const strangers = await call(device, "watch_pull_request", wanted, approved);

        expect(strangers.json.result).toMatchObject({ isError: true, structuredContent: { status: "not_linked" } });
        expect(await watching()).toHaveLength(0);
        expect(provider.hostOpened).toBe(0);
    });

    it("is left out and refused when the person set it to Off", async () => {
        const { device, threadId } = await ready();

        await link(threadId);
        await run(async (ctx) => await ctx.db.insert("aiUserPreferences", { toolPermissions: { "builtin:watchPullRequest": "off" }, userId: state.owner }));

        const listed = await post(device, { request: "tools", server: "neore" });

        expect(listed.json.tools.map((tool: Row) => tool.name)).toEqual(["list_chats", "read_chat", "read_pull_request", "read_failing_checks"]);
        await expect(call(device, "watch_pull_request", wanted, { approved: "anything" })).resolves.toEqual({ json: { outcome: "refused" }, status: 200 });
        expect(await watching()).toHaveLength(0);
    });

    it("is refused for a chat that was locked since", async () => {
        const { device, threadId } = await ready();

        await link(threadId);
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        await expect(call(device, "watch_pull_request", wanted)).resolves.toMatchObject({ json: { error: "locked" }, status: 403 });
        expect(await watching()).toHaveLength(0);
    });

    it("names the pull request in the question: a call without both repository and number is refused before anyone is asked", async () => {
        const { device, threadId } = await ready();

        await link(threadId);

        for (const input of [{}, { number: 7 }, { repository: "acme/site" }]) {
            const refused = await call(device, "watch_pull_request", input);

            expect(refused.json.result).toMatchObject({ isError: true, structuredContent: { status: "bad_input" } });
            expect(refused.json.outcome).not.toBe("ask");
        }

        const listed = await post(device, { request: "tools", server: "neore" });
        const tool = (listed.json.tools as Row[]).find((entry) => entry.name === "watch_pull_request");

        expect(tool?.inputSchema).toMatchObject({ required: ["repository", "number"] });
        expect(await watching()).toHaveLength(0);
    });

    it("binds an approval to the pull request it was asked about: the fingerprint for one never runs another", async () => {
        const { device, threadId } = await ready();
        const second = { number: 8, repository: "acme/site" };

        await link(threadId);
        await run(
            async (ctx) =>
                await ctx.db.insert("pullRequestThreads", {
                    createdAt: 2,
                    kind: "linked",
                    number: 8,
                    repository: "acme/site",
                    threadId: threadId as Id<"threads">,
                    userId: state.owner,
                }),
        );

        const askedSeven = await call(device, "watch_pull_request", wanted);
        const askedEight = await call(device, "watch_pull_request", second);

        expect(askedEight.json.fingerprint).not.toBe(askedSeven.json.fingerprint);

        const crossed = await call(device, "watch_pull_request", second, { approved: askedSeven.json.fingerprint });

        expect(crossed.json).toMatchObject({ fingerprint: askedEight.json.fingerprint, outcome: "ask" });
        expect(await watching()).toHaveLength(0);

        const started = await call(device, "watch_pull_request", second, { approved: askedEight.json.fingerprint });

        expect(started.json.result).toMatchObject({ structuredContent: { status: "ok" } });
        expect(await watching()).toHaveLength(1);
    });

    it("refuses arguments of the wrong shape and keys it does not know", async () => {
        const { device } = await ready();
        const asked = await call(device, "watch_pull_request", wanted);

        for (const input of [{ number: "7" }, { number: 0 }, { repository: 7 }, { extra: true }, { number: 7, repository: "x" }]) {
            const refused = await call(device, "watch_pull_request", input, { approved: asked.json.fingerprint });

            expect(refused.json.result).toMatchObject({ isError: true });
        }
    });
});

describe("what can change something", () => {
    it("keeps the pull request reads away from the watch: their dependencies have no way to start one", async () => {
        const { agentReadDependenciesFor } = await import("../source-control/pr-agent-host");
        const reads = agentReadDependenciesFor({ runMutation: vi.fn(), runQuery: vi.fn() } as never, state.owner, "thread");

        expect("setWatch" in reads).toBe(false);
    });

    it("reaches the dependencies that can start a watch from the one function that starts it, and from nowhere else in the file", async () => {
        const source = readFileSync(join(import.meta.dirname, "own-tools.ts"), "utf8");
        const uses = [...source.matchAll(/\bagentDependenciesFor\(/gu)];
        const start = source.indexOf("const watchPullRequest = async");
        const end = source.indexOf("\n};\n", start);

        expect(start).toBeGreaterThan(-1);
        expect(uses).toHaveLength(1);
        expect(uses[0]?.index).toBeGreaterThan(start);
        expect(uses[0]?.index).toBeLessThan(end);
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
