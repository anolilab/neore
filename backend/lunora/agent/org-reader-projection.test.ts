/**
 * What an organization reader is sent (`org-reader-projection.ts`): every procedure that admits `via: "organization"`, called as
 * one, returns none of the owner's configuration, account, spending or collaborator ids; the same calls as the owner and as a
 * grantee are unchanged. A procedure that returns a row to an organization reader belongs in this table.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signDocsForDisplay } from "./display-media";
import { anonymousSkillId, orgReaderMessageRow, orgReaderStreamBody, orgReaderUiMessage } from "./org-reader-projection";
import { getAttachment, findAttachmentByKey, getAttachmentsForChat } from "../vault/functions";
import { getGroupChat } from "../chat/group/functions";
import { getThreadWithData } from "../chat/composite";
import { getActiveStreamForThread, getStreamBody, persistentTextStreaming, streamRunThreadHandler } from "../chat/streaming";
import { toStorageRef } from "../lib/storage-ref";
import { getThread as getChatThread, getThreadMessages, getThreadUIMessages, getToolOutput } from "../chat/functions";
import { getThreadAccess, listOrganizationSharedThreads, setThreadOrgShare } from "../chat/sharing";
import { threadGateOutcome } from "../chat/lib/thread-gate";
import schema from "../schema";
import { getDocument, getDocumentsByThread } from "./documents";
import { getVersion, listVersions } from "./document-history";
import { listMessagesByThreadId } from "./messages";
import { list as listStreams } from "./streams";
import { insertThread } from "./table-writes";
import { checkThreadAccessBatch, getThread } from "./threads";
import { requireThreadPermissionInAction } from "./thread-read-access";

const { activeOrganizationOf, sessionFrom } = vi.hoisted(() => {
    // The organization the session of a user names, as the builder would resolve it after its member read; only the list of the
    // organization's shared chats needs one.
    const organizations = new Map<string, string>();

    return {
        activeOrganizationOf: organizations,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;
            const id = userId ? organizations.get(userId) : undefined;

            return userId ? { activeOrganization: id ? { id, name: "Org", role: "member", slug: null } : null, id: userId, isAdmin: false, userId } : null;
        },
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

// The agent is a model client; `getThreadMessages` only asks it to list the thread's messages.
vi.mock("../chat/lib/thread-helpers", async (importOriginal) => {
    const { listMessagesByThreadIdHandler } = await import("./messages");

    return {
        ...(await importOriginal<typeof import("../chat/lib/thread-helpers")>()),
        getAgentForUser: async () => {
            return {
                listMessages: async (ctx: never, args: { paginationOpts: never; threadId: never; unlockProof?: string }) =>
                    await listMessagesByThreadIdHandler(ctx, {
                        order: "desc",
                        paginationOpts: args.paginationOpts,
                        threadId: args.threadId,
                        unlockProof: args.unlockProof,
                    } as never),
            };
        },
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const OWNER = "proj-owner";
const MEMBER = "proj-member";
const GRANTEE = "proj-grantee";
let ORG = "";

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);

/** Field names that belong to the owner's configuration, account or spending, or name a collaborator. */
const ATTACHED_KEY = "vault/attached.png";
const VAULT_KEY = "vault/elsewhere.png";

const PRIVATE_KEYS = [
    "endpoint",
    "pinnedGoal",
    "botId",
    "cost",
    "customSystemPrompt",
    "enabledFeatures",
    "folderId",
    "mcpServerName",
    "heldSteers",
    "mcpToolName",
    "memoryUsage",
    "messengerConnectionId",
    "neoreGateway",
    "orgShareId",
    "organizationId",
    "ownSteers",
    "projectId",
    "providerOptions",
    "publicAccessToken",
    "reasoningEffort",
    "retrievedMemories",
    "shareCard",
    "startedBy",
    "tags",
    "teamId",
    "usage",
    "userId",
    "workerPolicy",
];

const keysDeep = (value: unknown, found = new Set<string>()): Set<string> => {
    if (Array.isArray(value)) {
        for (const item of value) {
            keysDeep(item, found);
        }
    } else if (value !== null && typeof value === "object") {
        for (const [key, inner] of Object.entries(value)) {
            found.add(key);
            keysDeep(inner, found);
        }
    }

    return found;
};

interface Ids {
    attachmentId: string;
    documentId: string;
    key: string;
    persistentStreamId: string;
    threadId: string;
}

let ids: Ids;
let memoryToolRow = "";
let publicSkillId = "";
let sameOrgSkillId = "";
let otherOrgSkillId = "";
let privateSkillId = "";

const seed = async (): Promise<Ids> =>
    await run(async (ctx) => {
        const threadId = await insertThread(ctx.db, {
            createdBy: OWNER,
            customSystemPrompt: "owner prompt",
            enabledFeatures: ["search"],
            mode: "text",
            organizationId: ORG,
            pinnedGoal: { maxRounds: 3, text: "owner goal" },
            publicAccessToken: "public-token",
            reasoningEffort: 3,
            status: "active",
            tags: ["owner-tag"],
            teamId: "team-1",
            title: "T",
            updatedAt: Date.now(),
            userId: OWNER,
            workerPolicy: { allowedSources: ["user"], hostDispatch: "ask" },
        } as never);
        const privateSkill = await ctx.db.insert("skills", {
            description: "owner secret description",
            icon: "owner-icon",
            instructions: "i",
            name: "Owner private",
            slug: "owner-private",
            source: { type: "editor" },
            userId: OWNER,
            visibility: "private",
        });

        const skillOf = async (slug: string, visibility: string, organizationId: string) =>
            await ctx.db.insert("skills", {
                description: `${slug} description`,
                instructions: "i",
                name: slug,
                organizationId,
                slug,
                source: { type: "editor" },
                userId: OWNER,
                visibility,
            });

        publicSkillId = await skillOf("public-skill", "public", ORG);
        sameOrgSkillId = await skillOf("same-org-skill", "organization", ORG);
        otherOrgSkillId = await skillOf("other-org-skill", "organization", "another-organization");
        privateSkillId = privateSkill;

        await ctx.db.patch("threads", threadId, {
            activeAgent: { kind: "model", model: "active-model" },
            groupChat: {
                mode: "round-robin",
                participants: [privateSkill, publicSkillId, sameOrgSkillId, otherOrgSkillId].map((skillId) => {
                    return { addedAt: 1, skillId };
                }),
                synthesizerSkillId: privateSkill,
            },
        } as never);
        await ctx.db.insert("messages", {
            message: { content: "hello", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            text: "hello",
            threadId,
            tool: false,
            userId: OWNER,
        });
        await ctx.db.insert("messages", {
            message: {
                content: [
                    { text: "hi", type: "text" },
                    {
                        input: {},
                        providerOptions: { neore: { mcpServerName: "Owner Connector", mcpToolName: "search" } },
                        toolCallId: "call-labelled",
                        toolName: "mcp_owner_connector__search",
                        type: "tool-call",
                    },
                    { input: { query: "secret query" }, toolCallId: "call-memory", toolName: "searchMemory", type: "tool-call" },
                    { input: { query: "q2" }, toolCallId: "call-error", toolName: "searchMemory", type: "tool-call" },
                    { input: { query: "q3" }, toolCallId: "call-off", toolName: "searchPastChats", type: "tool-call" },
                ],
                role: "assistant",
            },
            order: 0,
            providerMetadata: {
                fal: { endpoint: "fal-ai/owner-endpoint", sampleRate: 1 },
                neoreGateway: { byok: false, costMicrodollars: 5, pricingAvailable: true },
                other: { kept: true },
            },
            providerOptions: { openai: { effort: "high" } },
            retrievedMemories: [{ memoryId: "m1", score: 1 }],
            status: "success",
            stepOrder: 1,
            text: "hi",
            threadId,
            tool: false,
            usage: { completionTokens: 1, promptTokens: 1, totalTokens: 2 },
            userId: OWNER,
        });
        await ctx.db.insert("files", { chatId: threadId, key: ATTACHED_KEY, name: "in-chat", size: 1, type: "image/png", userId: OWNER });
        await ctx.db.insert("files", { key: VAULT_KEY, name: "elsewhere", size: 1, type: "image/png", userId: OWNER });

        // The stored result of a private-chat-only tool: the owner's memories, which were found while the chat was still private.
        memoryToolRow = await ctx.db.insert("messages", {
            message: {
                content: [
                    {
                        output: { type: "json", value: { memories: [{ text: "owner secret memory" }] } },
                        toolCallId: "call-memory",
                        toolName: "searchMemory",
                        type: "tool-result",
                    },
                ],
                role: "tool",
            },
            order: 0,
            status: "success",
            stepOrder: 2,
            threadId,
            tool: true,
            userId: OWNER,
        });

        // An error a private tool stored, and a refusal of its own that holds no private text and keeps its reason.
        await ctx.db.insert("messages", {
            message: {
                content: [
                    {
                        output: { type: "error-text", value: "owner secret error text" },
                        toolCallId: "call-error",
                        toolName: "searchMemory",
                        type: "tool-result",
                    },
                    {
                        output: { type: "json", value: { hits: [], unavailable: "memory_off" } },
                        toolCallId: "call-off",
                        toolName: "searchPastChats",
                        type: "tool-result",
                    },
                ],
                role: "tool",
            },
            order: 0,
            status: "success",
            stepOrder: 3,
            threadId,
            tool: true,
            userId: OWNER,
        });

        await ctx.db.insert("streamingMessages", {
            order: 1,
            providerOptions: { openai: { effort: "high" } },
            state: { kind: "streaming", lastHeartbeat: Date.now() },
            stateKind: "streaming",
            stepOrder: 0,
            threadId,
            userId: OWNER,
        });

        const persistentStreamId = await ctx.db.insert("persistentStreams", {
            expiresAt: Date.now() + 60_000,
            messageId: "m-1",
            status: "streaming",
            streamingConfig: { contentType: "text", model: "test-model" },
            threadId,
            userId: OWNER,
        } as never);

        const documentId = await ctx.db.insert("documents", { content: "c", kind: "text", threadId, title: "Doc", userId: OWNER, version: 2 });

        await ctx.db.insert("documentVersions", { content: "old", createdAt: 1, documentId, userId: OWNER, version: 1 });

        const folderId = await ctx.db.insert("folders", { name: "f", userId: OWNER } as never);
        const key = `vault/${threadId}/a.png`;
        const attachmentId = await ctx.db.insert("files", {
            chatId: threadId,
            folderId,
            key,
            name: "a.png",
            organizationId: ORG,
            projectId: "p1",
            size: 1,
            tags: ["secret"],
            type: "image/png",
            userId: OWNER,
        });

        await ctx.db.insert("threadAccess", {
            expiresAt: Date.now() + 60_000,
            grantedAt: 0,
            grantedBy: OWNER,
            ownerId: OWNER,
            permission: "read",
            threadId,
            userId: GRANTEE,
        });
        await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: OWNER });
        await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: MEMBER });

        return { attachmentId, documentId, key, persistentStreamId, threadId };
    });

interface Case {
    /** Keys allowed in an organization reader's answer on top of the private list (the thread's own owner id). */
    allowed?: string[];
    call: (userId: string) => Promise<unknown>;
    granteeKeeps?: boolean;
    name: string;
    /** Keys the owner (and a grantee, when `granteeKeeps`) still receive, proving the call returns what it did. */
    ownerKeeps: string[];
    /** Text the answer must carry, so an answer that is present but emptied of what was seeded fails. */
    text?: string;
}

const query = async (function_: unknown, userId: string, args: Record<string, unknown>) => await as(userId).query(function_ as never, args as never);

/**
 * A chat another member shared with the organization, owned by a real user row (the list names the owner); made once per test. Its own
 * case, since the seeded chat's owner has no user row. `listThreadsSharedWithMe` is not here: an organization-only reader is never in its
 * answer, so the table's "returned content" check cannot hold for it (it is tested in `shared-lists.test.ts`).
 */
let sharer: string | undefined;

const sharedByAnotherMember = async (): Promise<unknown> => {
    if (sharer === undefined) {
        sharer = (await run(
            async (ctx) => await ctx.db.insert("user", { createdAt: 0, email: "sharer@example.com", emailVerified: true, name: "Sharer", updatedAt: 0 }),
        )) as string;

        const owner = sharer;
        const threadId = await run(
            async (ctx) =>
                await insertThread(ctx.db, {
                    createdBy: owner,
                    mode: "text",
                    organizationId: ORG,
                    status: "active",
                    title: "Shared by a member",
                    updatedAt: 0,
                    userId: owner,
                }),
        );

        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: owner }));
        await as(owner).mutation(setThreadOrgShare as never, { share: true, threadId } as never);
    }

    return await query(listOrganizationSharedThreads, MEMBER, {});
};

const buildCases = (): Case[] => [
    {
        allowed: ["userId"],
        call: (u) => query(getThread, u, { threadId: ids.threadId }),
        name: "agent getThread",
        ownerKeeps: ["organizationId", "customSystemPrompt", "pinnedGoal"],
        text: '"title":"T"',
    },
    {
        allowed: ["userId"],
        call: (u) => query(getChatThread, u, { threadId: ids.threadId }),
        name: "chat getThread",
        ownerKeeps: ["organizationId", "customSystemPrompt", "pinnedGoal"],
        text: '"title":"T"',
    },
    {
        // `usage` is the chat's token total, zero for an organization reader (below); `userId` the thread's owner.
        allowed: ["userId", "usage"],
        call: (u) => query(getThreadWithData, u, { threadId: ids.threadId }),
        name: "getThreadWithData",
        ownerKeeps: ["organizationId", "userId"],
        text: "hello",
    },
    { call: (u) => query(getThreadAccess, u, { threadId: ids.threadId }), name: "getThreadAccess", ownerKeeps: ["publicAccessToken"] },
    {
        call: (u) => query(getThreadMessages, u, { model: "m", paginationOpts: { cursor: null, numItems: 10 }, threadId: ids.threadId }),
        granteeKeeps: true,
        name: "getThreadMessages",
        ownerKeeps: ["providerOptions", "retrievedMemories", "usage", "userId", "mcpServerName"],
        text: "hello",
    },
    {
        call: (u) => query(listMessagesByThreadId, u, { order: "asc", threadId: ids.threadId }),
        granteeKeeps: true,
        name: "listMessagesByThreadId",
        ownerKeeps: ["providerOptions", "retrievedMemories", "usage", "userId", "mcpServerName"],
        text: "hello",
    },
    {
        call: (u) => query(getThreadUIMessages, u, { paginationOpts: { cursor: null, numItems: 10 }, threadId: ids.threadId }),
        granteeKeeps: true,
        name: "getThreadUIMessages",
        ownerKeeps: ["userId", "mcpServerName"],
        text: "hello",
    },
    {
        allowed: [],
        // The owner's connector name: its entry is kept for the owner and a grantee, and blanked for an organization reader (below).
        call: async (u) => {
            const body: any = await query(getStreamBody, u, { streamId: ids.persistentStreamId });

            return u === MEMBER
                ? {
                      ...body,
                      toolProgress: body.toolProgress.map((entry: any) => {
                          return { ...entry, connectorShown: entry.serverName !== "" };
                      }),
                  }
                : body;
        },
        granteeKeeps: true,
        name: "getStreamBody",
        ownerKeeps: ["serverName"],
        text: "partial",
    },
    // The seeded stream is the owner's; the owner's own run names no one, so the gate on `startedBy` is proved by the reader's answer alone.
    { call: (u) => query(getActiveStreamForThread, u, { threadId: ids.threadId }), name: "getActiveStreamForThread", ownerKeeps: ["streamId"] },
    { call: (u) => query(listStreams, u, { threadId: ids.threadId }), granteeKeeps: true, name: "streams.list", ownerKeeps: ["providerOptions", "userId"] },
    {
        call: (u) => query(getDocument, u, { documentId: ids.documentId, threadId: ids.threadId }),
        granteeKeeps: true,
        name: "getDocument",
        ownerKeeps: ["userId"],
    },
    { call: (u) => query(getDocumentsByThread, u, { threadId: ids.threadId }), granteeKeeps: true, name: "getDocumentsByThread", ownerKeeps: ["userId"] },
    {
        call: (u) => query(listVersions, u, { documentId: ids.documentId, threadId: ids.threadId }),
        granteeKeeps: true,
        name: "listVersions",
        ownerKeeps: ["userId"],
    },
    {
        call: (u) => query(getVersion, u, { documentId: ids.documentId, threadId: ids.threadId, version: 1 }),
        granteeKeeps: true,
        name: "getVersion",
        ownerKeeps: ["userId"],
    },
    {
        call: (u) => query(getAttachmentsForChat, u, { chatId: ids.threadId }),
        granteeKeeps: true,
        name: "getAttachmentsForChat",
        ownerKeeps: ["userId", "organizationId", "tags"],
    },
    {
        call: (u) => query(getAttachment, u, { attachmentId: ids.attachmentId }),
        granteeKeeps: true,
        name: "getAttachment",
        ownerKeeps: ["userId", "organizationId", "tags"],
    },
    { call: (u) => query(findAttachmentByKey, u, { key: ids.key }), granteeKeeps: true, name: "findAttachmentByKey", ownerKeeps: ["userId", "organizationId"] },
    {
        // `ownerId` is the sharer's id, which the list names on purpose (the web opens the chat on the owner's shard); only the reader has an organization.
        allowed: ["userId"],
        call: async (u) => (u === MEMBER ? await sharedByAnotherMember() : { page: [] }),
        name: "listOrganizationSharedThreads",
        ownerKeeps: [],
        text: "Shared by a member",
    },
];

const cases = buildCases();

beforeEach(async () => {
    process.env.STORAGE_SIGNING_SECRET = "test-storage-signing-secret";
    harness = lunoraTest(schema as never);
    ORG = (await run(async (ctx) => await ctx.db.insert("organization", { createdAt: 0, name: "Org", slug: "org" }))) as string;
    // The harness cannot run the stream library's own query, so the stored body it would assemble is given as it would be.
    vi.spyOn(persistentTextStreaming, "getStreamBody").mockResolvedValue({
        reasoning: "",
        status: "streaming",
        text: "partial",
        toolProgress: [{ progress: 1, serverName: "Owner Connector", toolCallId: "tc", toolName: "search" }],
        // The stream's author, as the stream library's query returns it; `getStreamBody` decides on it and never sends it.
        userId: OWNER,
    } as never);
    ids = await seed();
    sharer = undefined;
    activeOrganizationOf.set(MEMBER, ORG);
    await as(OWNER).mutation(setThreadOrgShare as never, { share: true, threadId: ids.threadId } as never);
});

afterEach(() => {
    activeOrganizationOf.clear();
    vi.restoreAllMocks();
    harness.close();
});

describe("what an organization reader is sent", () => {
    it.each(cases.map((entry, index) => [entry.name, index] as const))(
        "%s carries none of the owner's configuration, spending or ids",
        async (_name, index) => {
            const entry = cases[index]!;
            const answer = await entry.call(MEMBER);
            const keys = keysDeep(answer);
            const allowed = new Set(entry.allowed);
            const leaked = PRIVATE_KEYS.filter((key) => keys.has(key) && !allowed.has(key));

            expect(leaked).toEqual([]);
            // The call returned content: an empty list or page (also inside an object, as the chat's `messages.page`) is a refusal, which
            // would pass the check above for the wrong reason, and so is an object whose seeded text is gone.
            const holder = answer as { messages?: { page?: unknown[] }; page?: unknown[] };
            const rows = Array.isArray(answer) ? answer : (holder.page ?? holder.messages?.page ?? [answer]);

            expect(rows.length).toBeGreaterThan(0);

            if (entry.text !== undefined) {
                expect(JSON.stringify(answer)).toContain(entry.text);
            }
        },
    );

    it.each(cases.map((entry, index) => [entry.name, index] as const))("%s is unchanged for the owner", async (_name, index) => {
        const entry = cases[index]!;
        const keys = keysDeep(await entry.call(OWNER));

        for (const key of entry.ownerKeeps) {
            expect(keys.has(key)).toBe(true);
        }
    });

    it.each(cases.flatMap((entry, index) => (entry.granteeKeeps ? [[entry.name, index] as const] : [])))(
        "%s is unchanged for a grantee",
        async (_name, index) => {
            const entry = cases[index]!;
            const keys = keysDeep(await entry.call(GRANTEE));

            for (const key of entry.ownerKeeps) {
                expect(keys.has(key)).toBe(true);
            }
        },
    );

    it("keeps the thread's owner id and renders what the chat view needs", async () => {
        const thread: any = await query(getChatThread, MEMBER, { threadId: ids.threadId });

        expect(thread).toMatchObject({ _id: ids.threadId, mode: "text", status: "active", title: "T", userId: OWNER });
    });

    it("blanks the owner's connector name in a running reply's tool progress", async () => {
        const body: any = await query(getStreamBody, MEMBER, { streamId: ids.persistentStreamId });

        expect(body.toolProgress).toEqual([expect.objectContaining({ serverName: "", toolName: "search" })]);
    });

    it("leaves no provider options on any content part, and no connector stamp in a call's metadata", async () => {
        const page: any = await query(listMessagesByThreadId, MEMBER, { order: "asc", threadId: ids.threadId });

        expect(JSON.stringify(page)).not.toContain("Owner Connector");
        expect(JSON.stringify(page)).not.toContain("providerOptions");

        const ui: any = await query(getThreadUIMessages, MEMBER, { paginationOpts: { cursor: null, numItems: 10 }, threadId: ids.threadId });

        expect(JSON.stringify(ui)).not.toContain("Owner Connector");
    });

    it("keeps the rest of a message's provider metadata", async () => {
        const [, row]: any[] = pageRows(await query(listMessagesByThreadId, MEMBER, { order: "asc", threadId: ids.threadId }));

        expect(row.providerMetadata).toEqual({ fal: { sampleRate: 1 }, other: { kept: true } });
        expect(row.text).toBe("hi");
    });

    it("returns zero usage and no suggestions with the chat", async () => {
        const data: any = await query(getThreadWithData, MEMBER, { threadId: ids.threadId });

        expect(data.usage).toMatchObject({ totalTokens: 0 });
        expect(data.suggestions).toEqual({ suggestions: [] });
        expect(data.permission).toBe("read");
    });

    it("shows a skill the reader could not read by name only, whether or not it is usable, and the rest whole", async () => {
        const group: any = await query(getGroupChat, MEMBER, { threadId: ids.threadId });
        const asOwner: any = await query(getGroupChat, OWNER, { threadId: ids.threadId });
        const byName = (name: string) => group.participants.find((participant: any) => participant.name === name);

        // Private, and shared with ANOTHER organization: a reader of this chat could read neither, so only the name (the label of its replies).
        for (const name of ["Owner private", "other-org-skill"]) {
            expect(byName(name)).toEqual({
                available: true,
                description: "",
                name,
                skillId: anonymousSkillId(name === "Owner private" ? privateSkillId : otherOrgSkillId),
                slug: "",
            });
        }

        // Public, and shared with the chat's own organization: shown whole, under the same anonymous ids.
        expect(byName("public-skill")).toMatchObject({
            description: "public-skill description",
            skillId: anonymousSkillId(publicSkillId),
            slug: "public-skill",
        });
        expect(byName("same-org-skill")).toMatchObject({
            description: "same-org-skill description",
            skillId: anonymousSkillId(sameOrgSkillId),
            slug: "same-org-skill",
        });
        expect(group.synthesizerSkillId).toBe(anonymousSkillId(privateSkillId));
        expect(JSON.stringify(group)).not.toContain("owner secret description");
        expect(JSON.stringify(group)).not.toContain("owner-icon");
        expect(JSON.stringify(group)).not.toContain(privateSkillId);
        expect(asOwner.participants[0]).toMatchObject({
            description: "owner secret description",
            icon: "owner-icon",
            name: "Owner private",
            skillId: privateSkillId,
            slug: "owner-private",
        });
    });

    it("sends the same anonymous skill ids in the thread, on the replies and in a running reply, and keeps the active model", async () => {
        const thread: any = await query(getChatThread, MEMBER, { threadId: ids.threadId });
        const asOwner: any = await query(getChatThread, OWNER, { threadId: ids.threadId });

        expect(thread.activeAgent).toEqual({ kind: "model", model: "active-model" });
        expect(thread.groupChat.participants.map((participant: any) => participant.skillId)).toEqual(
            [privateSkillId, publicSkillId, sameOrgSkillId, otherOrgSkillId].map((id) => anonymousSkillId(id)),
        );
        expect(thread.groupChat.synthesizerSkillId).toBe(anonymousSkillId(privateSkillId));
        expect(asOwner.groupChat.synthesizerSkillId).toBe(privateSkillId);

        await run(async (ctx) => {
            await ctx.db.insert("messages", {
                message: { content: "x", role: "user" },
                order: 5,
                speakerSkillId: privateSkillId,
                status: "success",
                stepOrder: 0,
                text: "x",
                threadId: ids.threadId,
                tool: false,
            });
        });

        const page: any = await query(listMessagesByThreadId, MEMBER, { order: "asc", threadId: ids.threadId });

        expect(JSON.stringify(page)).toContain(anonymousSkillId(privateSkillId));
        expect(JSON.stringify(page)).not.toContain(privateSkillId);
        expect(orgReaderStreamBody({ speaker: { name: "n", skillId: privateSkillId } }).speaker?.skillId).toBe(anonymousSkillId(privateSkillId));
    });
});

describe("the check line of a coding agent's reply", () => {
    it("is not sent, on a stored row or on a message: its commands are the owner's", () => {
        const hostCheck = { labels: ["pnpm test"], result: "failed" };

        expect(orgReaderMessageRow({ providerMetadata: { neore: { billed: false, hostCheck } } })).toEqual({ providerMetadata: { neore: { billed: false } } });
        expect(orgReaderUiMessage({ hostCheck, id: "m1" })).toEqual({ id: "m1" });
    });
});

describe("the step counts of a coding agent's reply", () => {
    it("are not sent, on a stored row or on a message: they are the chat owner's", () => {
        const hostSteps = { durationMs: 73_000, failed: 1, kinds: { execute: 4 } };

        expect(orgReaderMessageRow({ providerMetadata: { neore: { billed: false, hostSteps } } })).toEqual({ providerMetadata: { neore: { billed: false } } });
        expect(orgReaderUiMessage({ hostSteps, id: "m1" })).toEqual({ id: "m1" });
    });
});

describe("a private-chat-only tool's stored result", () => {
    const reads: [string, (userId: string) => Promise<unknown>][] = [
        ["listMessagesByThreadId", (u) => query(listMessagesByThreadId, u, { order: "asc", threadId: ids.threadId })],
        ["getThreadMessages", (u) => query(getThreadMessages, u, { model: "m", paginationOpts: { cursor: null, numItems: 10 }, threadId: ids.threadId })],
        [
            "getThreadUIMessages",
            (u) => query(getThreadUIMessages, u, { fullToolOutputs: true, paginationOpts: { cursor: null, numItems: 10 }, threadId: ids.threadId }),
        ],
        ["getThreadWithData", (u) => query(getThreadWithData, u, { threadId: ids.threadId })],
        ["getToolOutput", (u) => query(getToolOutput, u, { messageId: memoryToolRow, threadId: ids.threadId, toolCallId: "call-memory" })],
    ];

    it.each(reads.map(([name], index) => [name, index] as const))(
        "%s redacts it, and the call itself stays, for an organization reader",
        async (_name, index) => {
            const text = JSON.stringify(await reads[index]![1](MEMBER));

            expect(text).not.toContain("owner secret memory");
            expect(text).not.toContain("secret query");

            if (reads[index]![0] !== "getToolOutput") {
                expect(text).toContain("searchMemory");
            }
        },
    );

    it.each(reads.map(([name], index) => [name, index] as const))("%s is unchanged for the owner", async (_name, index) => {
        const text = JSON.stringify(await reads[index]![1](OWNER));

        expect(text).toContain("owner secret memory");
    });

    it("never shows an error text a private tool stored, and keeps the reason of a refusal that was already safe", async () => {
        for (const [, read] of reads.slice(0, 4)) {
            const text = JSON.stringify(await read(MEMBER));

            expect(text).not.toContain("owner secret error text");
            expect(text).toContain("memory_off");
        }

        expect(JSON.stringify(await reads[2]![1](OWNER))).toContain("owner secret error text");
    });

    it("answers the refusal the tool itself stores, in the tool output", async () => {
        const answer: any = await query(getToolOutput, MEMBER, { messageId: memoryToolRow, threadId: ids.threadId, toolCallId: "call-memory" });

        expect(answer.output).toMatchObject({ memories: [] });
    });
});

describe("a background run is admitted only while its user may still write", () => {
    const admitted = async (userId: string) =>
        await run(async (ctx) => await streamRunThreadHandler(ctx, { streamId: ids.persistentStreamId as never, userId }));

    it("admits the owner and a write grantee, and refuses a read grantee and an organization reader", async () => {
        const writer = "proj-writer";

        await run(async (ctx) => {
            await ctx.db.insert("threadAccess", {
                expiresAt: Date.now() + 60_000,
                grantedAt: 0,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission: "write",
                threadId: ids.threadId,
                userId: writer,
            });
        });

        expect(await admitted(OWNER)).toMatchObject({ _id: ids.threadId });
        expect(await admitted(writer)).toMatchObject({ _id: ids.threadId });
        expect(await admitted(GRANTEE)).toBeNull();
        expect(await admitted(MEMBER)).toBeNull();
    });

    it("refuses a collaborator whose write grant was removed after the run was queued, who is still a member of the organization", async () => {
        await run(async (ctx) => {
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: "proj-removed" });
        });

        expect(await admitted("proj-removed")).toBeNull();
    });
});

describe("an action that runs a model on the chat", () => {
    // The action's `runQuery`, answered by the registered internal query itself.
    const asAction = (_userId: string) =>
        ({ runQuery: async (_reference: unknown, args: unknown) => await run(async (ctx) => await ctx.runQuery(checkThreadAccessBatch, args)) }) as never;
    const ask = async (userId: string) =>
        await requireThreadPermissionInAction(asAction(userId), ids.threadId as never, userId, "read", { refuseOrganization: true });

    it("refuses an organization reader, as not found", async () => {
        await expect(ask(MEMBER)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("admits the owner and a grantee", async () => {
        await expect(ask(OWNER)).resolves.toBe("admin");
        await expect(ask(GRANTEE)).resolves.toBe("read");
    });
});

describe("an organization reader is signed only the chat's own files", () => {
    // The harness has no object storage, so the signing step (which `getToolOutput`, `getThreadUIMessages` and `getThreadWithData` all
    // call) is run on its own, over a tool result that names one vault file attached to the chat and one that is only in the vault.
    const toolRow = () => {
        return {
            message: {
                content: [
                    {
                        output: { type: "json", value: { attached: toStorageRef(ATTACHED_KEY), other: toStorageRef(VAULT_KEY) } },
                        toolCallId: "call-1",
                        toolName: "t",
                        type: "tool-result",
                    },
                ],
                role: "tool",
            },
            threadId: ids.threadId,
            userId: OWNER,
        };
    };
    const signed = async (options: { chatOnly?: string }): Promise<any> =>
        await run(async (ctx) => {
            const storage = { getSignedUrl: async (key: string) => `https://signed.example/${key}` };
            const [row] = await signDocsForDisplay({ db: ctx.db, storage } as never, [toolRow() as never], options);

            return (row as any).message.content[0].output.value;
        });

    it("signs the vault file attached to the chat and not the rest of the owner's vault", async () => {
        const output = await signed({ chatOnly: ids.threadId });

        expect(output.attached).toBe(`https://signed.example/${ATTACHED_KEY}`);
        expect(output.other).toBe("");
    });

    it("signs every file of a chat that has more of them than one read returns", async () => {
        const keys = Array.from({ length: 130 }, (_value, index) => `vault/many-${index}.png`);

        await run(async (ctx) => {
            for (const key of keys) {
                await ctx.db.insert("files", { chatId: ids.threadId, key, name: key, size: 1, type: "image/png", userId: OWNER });
            }
        });

        const output = await run(async (ctx) => {
            const storage = { getSignedUrl: async (key: string) => `https://signed.example/${key}` };
            const value = Object.fromEntries(keys.map((key, index) => [`k${index}`, toStorageRef(key)]));
            const row = {
                message: { content: [{ output: { type: "json", value }, toolCallId: "c", toolName: "t", type: "tool-result" }], role: "tool" },
                threadId: ids.threadId,
                userId: OWNER,
            };
            const [signedRow] = await signDocsForDisplay({ db: ctx.db, storage } as never, [row as never], { chatOnly: ids.threadId });

            return (signedRow as any).message.content[0].output.value;
        });

        expect(Object.values(output).filter((value) => value === "")).toEqual([]);
    });

    it("signs both for the owner and for a grantee, who are not limited to the chat's files", async () => {
        const output = await signed({});

        expect(output.attached).toBe(`https://signed.example/${ATTACHED_KEY}`);
        expect(output.other).toBe(`https://signed.example/${VAULT_KEY}`);
    });
});

describe("a gate that does not project refuses an organization reader", () => {
    it("denies a read-level gate, and admits the owner and a grantee", async () => {
        const gate = async (userId: string) =>
            await run(async (ctx) => await threadGateOutcome(ctx, { level: "read", threadId: ids.threadId as never, unlockProof: undefined, userId }));

        expect(await gate(MEMBER)).toBe("denied");
        expect(await gate(OWNER)).toBe("ok");
        expect(await gate(GRANTEE)).toBe("ok");
    });
});

const pageRows = (result: any): any[] => result.page;
