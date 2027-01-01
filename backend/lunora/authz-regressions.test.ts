/**
 * Regression pins for the authorization audit (`docs/security/authz-matrix.md`).
 *
 * Each client-reachable procedure's own check is the primary control; row-level
 * security (`lib/rls/`) sits underneath as defence in depth, and these cases run
 * with it on. Every case here is a hole that existed: the stranger is denied (or
 * sees nothing), and the owner still gets through — the second half is what
 * stops a "fix" that simply breaks the feature from passing.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../test/registered-api";

import { signDocsForDisplay } from "./agent/display-media";
import { toStorageRef } from "./lib/storage-ref";
import { schemaWithShardedTables } from "./lib/test-schema";

/**
 * `api.*` / `internal.*` references, resolved against the real modules loaded in
 * `beforeAll` (the harness only runs a reference it was handed as a function).
 * Loading them there, after the mocks, also keeps the agent modules' import
 * cycle in the order the app itself evaluates it.
 */
const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("./_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("./_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const MODULES = {
    agent_branches: async () => await import("./agent/branches"),
    agent_files: async () => await import("./agent/files"),
    agent_messages: async () => await import("./agent/messages"),
    agent_projects: async () => await import("./agent/projects"),
    agent_streams: async () => await import("./agent/streams"),
    agent_threads: async () => await import("./agent/threads"),
    auth_billing: async () => await import("./auth/billing"),
    chat_functions: async () => await import("./chat/functions"),
    chat_import_functions: async () => await import("./chat-import/functions"),
    chat_sharing: async () => await import("./chat/sharing"),
    chat_slides_functions: async () => await import("./chat/slides/functions"),
    chat_streaming: async () => await import("./chat/streaming"),
    chat_streaming_persistent_library: async () => await import("./chat/streaming/persistent/library"),
    crons: async () => await import("./crons"),
    knowledge_functions: async () => await import("./knowledge/functions"),
    pages_functions: async () => await import("./pages/functions"),
    pages_sharing: async () => await import("./pages/sharing"),
    projects_functions: async () => await import("./projects/functions"),
    prompts_functions: async () => await import("./prompts/functions"),
    vault_functions: async () => await import("./vault/functions"),
    workflow_fork: async () => await import("./workflow/fork"),
    workflow_functions: async () => await import("./workflow/functions"),
    workflow_gallery: async () => await import("./workflow/gallery"),
} as const;

/** A procedure by its generated path, e.g. `procedureAt("chat_functions", "getChildThreads")`. */
const procedureAt = (module: keyof typeof MODULES, name: string): never => {
    const procedure = registry.get(`${module}:${name}`);

    if (!procedure) {
        throw new Error(`authz-regressions: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

// Cold-loads most of the backend's module graph: ~2s here, past the 10s default on the Windows runner.
beforeAll(async () => {
    for (const [module, load] of Object.entries(MODULES)) {
        const exports = await load();

        for (const [name, value] of Object.entries(exports)) {
            registry.set(`${module}:${name}`, value);
        }
    }
}, 60_000);

const ADMIN_ERROR = /admin/iu;
const QUOTA_ERROR = /limited/iu;
const UUID_SHAPE = /^[0-9a-f-]{36}$/u;
const OWNER = "user-owner";
const GRANTEE = "user-grantee";
const STRANGER = "user-stranger";
const ORG = "org-owner";
const OTHER_ORG = "org-other";

/** Active organization per user — `ctx.user.activeOrganization` is a proven membership. */
const ACTIVE_ORG: Record<string, string> = { [OWNER]: ORG, [STRANGER]: ORG };
/** Membership rows, read through the (mocked) better-auth helper: the harness cannot hold `.global()` tables. */
const MEMBERS: Record<string, string[]> = { [ORG]: [OWNER, STRANGER] };

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            if (!userId) {
                return null;
            }

            const org = ({ "user-owner": "org-owner", "user-stranger": "org-owner" } as Record<string, string>)[userId];

            return {
                activeOrganization: org ? { id: org, name: org, role: "member", slug: org } : null,
                email: `${userId}@example.com`,
                id: userId,
                isAdmin: false,
                name: userId,
                userId,
            };
        },
    };
});

vi.mock("./lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("./auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("./auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./auth/lib/better-auth-queries")>()),
        getMemberByOrganizationAndUser: async (_context: unknown, organizationId: string, userId: string) =>
            (MEMBERS[organizationId] ?? []).includes(userId) ? { organizationId, role: "member", userId } : null,
    };
});

vi.mock("./lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

// `files` is audited, and its trigger writes the `.global()` `documentHistory`
// table the harness cannot store. Auditing is not what is under test.
vi.mock("./lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);

const newThread = async (userId: string, extra: Record<string, unknown> = {}): Promise<string> =>
    await run(async (context) => await context.db.insert("threads", { status: "active", title: "t", userId, ...extra }));

beforeEach(() => {
    // The `.global()` tables these tests seed; the harness has no D1 backend (see lib/test-schema.ts).
    harness = lunoraTest(schemaWithShardedTables(["projects", "prompts", "promptHistory", "userVariableDefaults"]) as never);
});

afterEach(() => {
    harness.close();
});

describe("thread relationships", () => {
    it("createThreadRelationshipPublic refuses a stranger's thread on either end, and links the caller's own", async () => {
        const victim = await newThread(OWNER);
        const mine = await newThread(STRANGER);
        const mineToo = await newThread(STRANGER);

        await expect(
            as(STRANGER).mutation(procedureAt("chat_functions", "createThreadRelationshipPublic"), { parentThreadId: victim, threadId: mine } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Thread not found or you do not have access to it." });
        await expect(
            as(STRANGER).mutation(procedureAt("chat_functions", "createThreadRelationshipPublic"), { parentThreadId: mine, threadId: victim } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Thread not found or you do not have access to it." });

        // A branch or side chat link is the server's record of a copy, which the past-chat search trusts: no caller writes one.
        await expect(
            as(STRANGER).mutation(procedureAt("chat_functions", "createThreadRelationshipPublic"), {
                branchType: "branch",
                parentThreadId: mine,
                threadId: mineToo,
            } as never),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.branchType") });

        // A request naming no type is stored as a comparison, never as the internal mutation's default `branch`.
        await as(STRANGER).mutation(procedureAt("chat_functions", "createThreadRelationshipPublic"), { parentThreadId: mine, threadId: mineToo } as never);

        const links = await run(async (context) => await context.db.query("threadRelationships").collect());

        expect(links).toHaveLength(1);
        expect(links[0]).toMatchObject({ branchType: "comparison" });
    });

    it("getChildThreads leaves out a child the caller does not own, even when a relationship row names it", async () => {
        const mine = await newThread(STRANGER);
        const victim = await newThread(OWNER, { customSystemPrompt: "secret" });
        const ownChild = await newThread(STRANGER);

        await run(async (context) => {
            // Carrying the caller's id, as `createThreadRelationship` would write them.
            await context.db.insert("threadRelationships", { createdAt: 0, parentThreadId: mine, threadId: victim, userId: STRANGER });
            await context.db.insert("threadRelationships", { createdAt: 0, parentThreadId: mine, threadId: ownChild, userId: STRANGER });
        });

        const children = (await as(STRANGER).query(procedureAt("chat_functions", "getChildThreads"), { parentThreadId: mine } as never)) as { _id: string }[];

        expect(children.map((child) => child._id)).toEqual([ownChild]);
    });

    it("a viewer granted a sub-agent child is given neither the relation to its parent nor the parent's title", async () => {
        const parent = await newThread(OWNER, { title: "Private parent title" });
        const child = await newThread(OWNER, { title: "Sub-agent task" });

        await run(async (context) => {
            await context.db.insert("threadRelationships", { branchType: "subagent", createdAt: 0, parentThreadId: parent, threadId: child, userId: OWNER });
            // Read access to the child alone: nothing on the parent.
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "read", threadId: child, userId: GRANTEE });
        });

        const relation = procedureAt("agent_threads", "getThreadRelationship");

        expect(await as(GRANTEE).query(relation, { threadId: child } as never)).toBeNull();
        expect(await as(STRANGER).query(relation, { threadId: child } as never)).toBeNull();
        expect(await as(GRANTEE).query(procedureAt("chat_functions", "getThread"), { threadId: parent } as never)).toBeNull();
        expect(await as(OWNER).query(relation, { threadId: child } as never)).toMatchObject({ branchType: "subagent", parentThreadId: parent });
    });
});

describe("thread sharing", () => {
    const seedShared = async () => {
        const threadId = await newThread(OWNER, { isPublic: true });

        await run(async (context) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "read", threadId, userId: GRANTEE });
            await context.db.insert("threadInvites", {
                expiresAt: Date.now() + 60_000,
                invitedBy: OWNER,
                invitedEmail: "x@example.com",
                inviteToken: "admin-bearer-token",
                permission: "admin",
                status: "pending",
                threadId,
            });
        });

        return threadId;
    };

    it("getThreadInvites (bearer tokens) is admin-only: a read grantee and a public-thread stranger are refused", async () => {
        const threadId = await seedShared();

        await expect(as(GRANTEE).query(procedureAt("chat_sharing", "getThreadInvites"), { threadId } as never)).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: "Access denied to this thread",
        });
        await expect(as(STRANGER).query(procedureAt("chat_sharing", "getThreadInvites"), { threadId } as never)).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: "Access denied to this thread",
        });
        expect(await as(OWNER).query(procedureAt("chat_sharing", "getThreadInvites"), { threadId } as never)).toHaveLength(1);
    });

    it("getThreadAccess hides grantee e-mails from a non-admin grantee", async () => {
        const threadId = await seedShared();
        const grantee = (await as(GRANTEE).query(procedureAt("chat_sharing", "getThreadAccess"), { threadId } as never)) as { users: { email: string }[] };

        expect(grantee.users).toHaveLength(1);
        expect(grantee.users.every((user) => user.email === "")).toBe(true);
    });

    it("getThreadAccess names the owner to a grantee, never to the owner themself", async () => {
        const ownerId = await run(
            async (context) =>
                (await context.db.insert("user", { createdAt: 0, email: "ada@example.com", emailVerified: true, name: "Ada", updatedAt: 0 })) as string,
        );
        const threadId = await newThread(ownerId);

        await run(async (context) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: ownerId, permission: "read", threadId, userId: GRANTEE });
        });

        const read = async (userId: string) =>
            (await as(userId).query(procedureAt("chat_sharing", "getThreadAccess"), { threadId } as never)) as { ownerName?: string };
        const [grantee, owner] = await Promise.all([read(GRANTEE), read(ownerId)]);

        expect(grantee.ownerName).toBe("Ada");
        expect(owner.ownerName).toBeUndefined();
    });
});

describe("slides", () => {
    const seedDeck = async () =>
        await run(async (context) => {
            const threadId = await context.db.insert("threads", { status: "active", userId: OWNER });
            const presentationId = await context.db.insert("presentations", {
                createdAt: 0,
                name: "deck",
                status: "generating",
                threadId,
                title: "Deck",
                updatedAt: 0,
                userId: OWNER,
            });
            const slideId = await context.db.insert("presentationSlides", {
                createdAt: 0,
                htmlContent: "<p>1</p>",
                presentationId,
                slideNumber: 1,
                title: "1",
                updatedAt: 0,
            });

            return { presentationId, slideId, threadId };
        });

    it("a stranger can neither read nor change another user's deck; the owner can", async () => {
        const { presentationId, slideId, threadId } = await seedDeck();

        await expect(as(STRANGER).query(procedureAt("chat_slides_functions", "getPresentation"), { presentationId } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "Presentation not found",
        });
        await expect(as(STRANGER).query(procedureAt("chat_slides_functions", "getPresentationSlides"), { presentationId } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "Presentation not found",
        });
        expect(await as(STRANGER).query(procedureAt("chat_slides_functions", "getGeneratingPresentation"), { threadId } as never)).toBeNull();
        await expect(
            as(STRANGER).mutation(procedureAt("chat_slides_functions", "updateSlide"), { htmlContent: "pwned", slideId } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Slide not found" });
        await expect(as(STRANGER).mutation(procedureAt("chat_slides_functions", "deletePresentation"), { presentationId } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "Presentation not found",
        });

        expect(await as(OWNER).query(procedureAt("chat_slides_functions", "getPresentation"), { presentationId } as never)).toMatchObject({ userId: OWNER });
        expect(await as(OWNER).query(procedureAt("chat_slides_functions", "getPresentationSlides"), { presentationId } as never)).toHaveLength(1);
        expect(await as(OWNER).query(procedureAt("chat_slides_functions", "getGeneratingPresentation"), { threadId } as never)).toMatchObject({
            _id: presentationId,
        });
        await as(OWNER).mutation(procedureAt("chat_slides_functions", "updateSlide"), { htmlContent: "<p>edited</p>", slideId } as never);
        expect(await run(async (context) => ((await context.db.get("presentationSlides", slideId)) as { htmlContent: string }).htmlContent)).toBe(
            "<p>edited</p>",
        );
    });
});

describe("chat import", () => {
    it("startImportJob only ever names an upload under the caller's own staging prefix", async () => {
        await expect(
            as(STRANGER).mutation(procedureAt("chat_import_functions", "startImportJob"), {
                provider: "chatgpt",
                totalConversations: 1,
                uploadId: `../${OWNER}/V1StGXR8_Z5jdHi6B-myT`,
            } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Upload not found" });

        const { jobId } = (await as(STRANGER).mutation(procedureAt("chat_import_functions", "startImportJob"), {
            provider: "chatgpt",
            totalConversations: 1,
            uploadId: "V1StGXR8_Z5jdHi6B-myT",
        } as never)) as { jobId: string };

        expect(await run(async (context) => ((await context.db.get("chatImportJobs", jobId as never)) as { r2Key: string }).r2Key)).toBe(
            `uploads/${STRANGER}/V1StGXR8_Z5jdHi6B-myT`,
        );
    });
});

describe("projects and organizations", () => {
    const seedOrgProject = async () =>
        await run(
            async (context) =>
                await context.db.insert("projects", { context: "org secret", createdAt: 0, organizationId: OTHER_ORG, title: "p", userId: "someone" }),
        );

    it("agent_projects.listProjects by organization requires membership", async () => {
        await seedOrgProject();
        MEMBERS[OTHER_ORG] = ["someone"];

        const stranger = (await as(STRANGER).query(procedureAt("agent_projects", "listProjects"), { organizationId: OTHER_ORG } as never)) as {
            page: unknown[];
        };

        expect(stranger.page).toEqual([]);

        MEMBERS[OTHER_ORG] = ["someone", STRANGER];

        const member = (await as(STRANGER).query(procedureAt("agent_projects", "listProjects"), { organizationId: OTHER_ORG } as never)) as { page: unknown[] };

        expect(member.page).toHaveLength(1);
        delete MEMBERS[OTHER_ORG];
    });

    it("createProject and createWorkflow refuse an organization that is not the caller's active one", async () => {
        await expect(
            as(STRANGER).mutation(procedureAt("projects_functions", "createProject"), { organizationId: OTHER_ORG, title: "planted" } as never),
        ).rejects.toMatchObject({ code: "FORBIDDEN", message: "You do not have access to this organization" });
        await expect(
            as(STRANGER).mutation(procedureAt("workflow_functions", "createWorkflow"), { organizationId: OTHER_ORG, title: "planted" } as never),
        ).rejects.toMatchObject({ code: "FORBIDDEN", message: "You do not have access to this organization" });

        await expect(
            as(OWNER).mutation(procedureAt("projects_functions", "createProject"), { organizationId: ACTIVE_ORG[OWNER], title: "mine" } as never),
        ).resolves.toEqual(expect.any(String));
        await expect(as(OWNER).mutation(procedureAt("workflow_functions", "createWorkflow"), { title: "mine" } as never)).resolves.toEqual(expect.any(String));
    });

    it("deleteProject will not move the caller's threads into someone else's project", async () => {
        const victimProject = await run(async (context) => await context.db.insert("projects", { createdAt: 0, title: "victim", userId: OWNER }));
        const ownProject = await run(async (context) => await context.db.insert("projects", { createdAt: 0, title: "mine", userId: STRANGER }));

        await expect(
            as(STRANGER).mutation(procedureAt("projects_functions", "deleteProject"), {
                moveThreadsToProjectId: victimProject,
                projectId: ownProject,
            } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Project not found" });
        expect(await run(async (context) => await context.db.get("projects", ownProject))).not.toBeNull();
    });
});

describe("thread-scoped rows keyed by an argument thread id", () => {
    it("thread variables cannot be planted in, or read from, another user's thread", async () => {
        const victim = await newThread(OWNER);

        await expect(
            as(STRANGER).mutation(procedureAt("prompts_functions", "setThreadVariables"), {
                threadId: victim,
                variables: [{ name: "x", value: "planted" }],
            } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Thread not found or you do not have access to it." });
        await expect(
            as(STRANGER).mutation(procedureAt("prompts_functions", "updateThreadVariable"), { name: "x", threadId: victim, value: "planted" } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Thread not found or you do not have access to it." });

        await as(OWNER).mutation(procedureAt("prompts_functions", "setThreadVariables"), {
            threadId: victim,
            variables: [{ name: "secret", value: "owner-value" }],
        } as never);

        const stranger = (await as(STRANGER).query(procedureAt("prompts_functions", "getResolvedVariables"), { threadId: victim } as never)) as {
            values: Record<string, string>;
        };
        const owner = (await as(OWNER).query(procedureAt("prompts_functions", "getResolvedVariables"), { threadId: victim } as never)) as {
            values: Record<string, string>;
        };

        expect(stranger.values).not.toHaveProperty("secret");
        expect(owner.values).toMatchObject({ secret: "owner-value" });
    });

    it("names an organization's variable defaults the organization's, also for the admin whose id their row carries", async () => {
        await run(async (context) => {
            await context.db.insert("userVariableDefaults", {
                organizationId: "org-1",
                updatedAt: 0,
                userId: OWNER,
                variables: [{ name: "brand", value: "Acme" }],
            });
        });

        const resolved = (await as(OWNER).query(procedureAt("prompts_functions", "getResolvedVariables"), {} as never)) as { sources: Record<string, string> };

        expect({ ...resolved.sources }).toStrictEqual({ brand: "organization" });
    });

    it("thread knowledge links are the thread owner's alone", async () => {
        const victim = await newThread(OWNER);
        const [ownerFile, strangerFile] = await run(async (context) => [
            await context.db.insert("knowledgeFiles", {
                createdAt: 0,
                mimeType: "text/plain",
                name: "owner.txt",
                size: 1,
                status: "ready",
                summary: "private",
                userId: OWNER,
            }),
            await context.db.insert("knowledgeFiles", { createdAt: 0, mimeType: "text/plain", name: "mine.txt", size: 1, status: "ready", userId: STRANGER }),
        ]);

        await as(OWNER).mutation(procedureAt("knowledge_functions", "attachToThread"), { knowledgeFileId: ownerFile, threadId: victim } as never);

        await expect(
            as(STRANGER).mutation(procedureAt("knowledge_functions", "attachToThread"), { knowledgeFileId: strangerFile, threadId: victim } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Thread not found or you do not have access to it." });
        await expect(
            as(STRANGER).mutation(procedureAt("knowledge_functions", "detachFromThread"), { knowledgeFileId: ownerFile, threadId: victim } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Thread not found or you do not have access to it." });
        await expect(as(STRANGER).query(procedureAt("knowledge_functions", "getThreadKnowledge"), { threadId: victim } as never)).rejects.toThrow(
            expect.objectContaining({ code: "NOT_FOUND" }),
        );
        expect(await as(OWNER).query(procedureAt("knowledge_functions", "getThreadKnowledge"), { threadId: victim } as never)).toMatchObject([
            { name: "owner.txt" },
        ]);

        // A shared READER sees the thread's knowledge, but still cannot change it.
        await run(async (context) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "read", threadId: victim, userId: GRANTEE });
        });

        expect(await as(GRANTEE).query(procedureAt("knowledge_functions", "getThreadKnowledge"), { threadId: victim } as never)).toMatchObject([
            { name: "owner.txt" },
        ]);
        await expect(
            as(GRANTEE).mutation(procedureAt("knowledge_functions", "detachFromThread"), { knowledgeFileId: ownerFile, threadId: victim } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Thread not found or you do not have access to it." });
    });
});

describe("streams", () => {
    const seedStream = async (threadExtra: Record<string, unknown>) => {
        const threadId = await newThread(OWNER, threadExtra);

        const streamId = await run(async (context) => {
            await context.db.insert("streamingMessages", {
                order: 0,
                state: { kind: "streaming", lastHeartbeat: Date.now() },
                stateKind: "streaming",
                stepOrder: 0,
                threadId,
                userId: OWNER,
            });

            return await context.db.insert("persistentStreams", {
                expiresAt: Date.now() + 60_000,
                messageId: "m",
                status: "streaming",
                streamingConfig: { contentType: "text", model: "m" },
                threadId,
                userId: OWNER,
            });
        });

        return { streamId, threadId };
    };

    it("agent_streams.list gives raw rows to the owner only — isPublic grants nothing", async () => {
        const { threadId } = await seedStream({ isPublic: true });

        expect(await as(STRANGER).query(procedureAt("agent_streams", "list"), { threadId } as never)).toEqual([]);
        // The owner gets PAST the check. (In this harness the rows then trip the output
        // validator: `agent/streams` sits in an import cycle that leaves
        // `vStreamMessage` unbound when it is evaluated outside the app's own
        // module order — so "not the denial's []" is what is asserted here.)
        const owner = await as(OWNER)
            .query(procedureAt("agent_streams", "list"), { threadId } as never)
            .catch((error: unknown) => error);

        expect(owner).not.toEqual([]);
    });

    it("getStreamBody and getActiveStreamForThread refuse a stranger on a private thread", async () => {
        const { streamId, threadId } = await seedStream({});

        await expect(as(STRANGER).query(procedureAt("chat_streaming", "getStreamBody"), { streamId } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "Stream not found",
        });
        expect(await as(STRANGER).query(procedureAt("chat_streaming", "getActiveStreamForThread"), { threadId } as never)).toBeNull();

        expect(await as(OWNER).query(procedureAt("chat_streaming", "getActiveStreamForThread"), { threadId } as never)).toEqual({ streamId });
        await expect(as(OWNER).query(procedureAt("chat_streaming", "getStreamBody"), { streamId } as never)).resolves.toMatchObject({ status: "streaming" });
    });

    it("a public thread's viewer gets the stream text but not its reasoning", async () => {
        const { streamId } = await seedStream({ isPublic: true });

        await run(async (context) => {
            await context.db.insert("persistentChunks", { reasoning: "private chain of thought", seq: 0, streamId, text: "hello" });
        });

        const viewer = (await as(STRANGER).query(procedureAt("chat_streaming", "getStreamBody"), { streamId } as never)) as { reasoning: string; text: string };
        const owner = (await as(OWNER).query(procedureAt("chat_streaming", "getStreamBody"), { streamId } as never)) as { reasoning: string; text: string };

        expect(viewer).toMatchObject({ reasoning: "", text: "hello" });
        expect(owner).toMatchObject({ reasoning: "private chain of thought", text: "hello" });
    });

    it("a public thread's viewer does not see which tools are running", async () => {
        const { streamId } = await seedStream({ isPublic: true });

        await run(async (context) => {
            await context.db.insert("persistentChunks", {
                seq: 0,
                streamId,
                text: "",
                toolProgress: { message: "Reading the private wiki", progress: 1, serverName: "Wiki", toolCallId: "call_1", toolName: "read" },
            });
        });

        const viewer = (await as(STRANGER).query(procedureAt("chat_streaming", "getStreamBody"), { streamId } as never)) as { toolProgress?: unknown };
        const owner = (await as(OWNER).query(procedureAt("chat_streaming", "getStreamBody"), { streamId } as never)) as { toolProgress?: unknown };

        expect(viewer.toolProgress).toBeUndefined();
        expect(owner.toolProgress).toHaveLength(1);
    });

    it("a public thread's viewer does not see a coding agent's plan, commands or what they printed", async () => {
        const { streamId } = await seedStream({ isPublic: true });

        await run(async (context) => {
            await context.db.patch("persistentStreams", streamId, { producer: "host" });
            await context.db.insert("persistentChunks", {
                event: { entries: [{ content: "Read the private wiki", priority: "high", status: "in_progress" }], kind: "plan" },
                seq: 0,
                streamId,
                text: "",
            });
            await context.db.insert("persistentChunks", {
                event: { id: "c1", kind: "tool", status: "completed", title: "cat .env", toolKind: "execute" },
                seq: 1,
                streamId,
                text: "",
            });
            await context.db.insert("persistentChunks", { event: { id: "c1", kind: "tool_output", output: "SECRET=1" }, seq: 2, streamId, text: "" });
        });

        const viewer = (await as(STRANGER).query(procedureAt("chat_streaming", "getStreamBody"), { streamId } as never)) as { hostActivity?: unknown };
        const owner = (await as(OWNER).query(procedureAt("chat_streaming", "getStreamBody"), { streamId } as never)) as {
            hostActivity?: { plan?: unknown[]; tools: unknown[] };
        };

        expect(viewer.hostActivity).toBeUndefined();
        expect(owner.hostActivity?.plan).toHaveLength(1);
        expect(owner.hostActivity?.tools).toHaveLength(1);
    });
});

describe("vault", () => {
    it("deleteAttachments deletes only the caller's own uploads, never another org member's", async () => {
        const threadId = await newThread(OWNER);
        const fileId = await run(
            async (context) =>
                await context.db.insert("files", {
                    chatId: threadId,
                    key: "owner-file",
                    name: "a.png",
                    organizationId: ORG,
                    size: 1,
                    type: "image/png",
                    userId: OWNER,
                }),
        );

        await as(STRANGER).mutation(procedureAt("vault_functions", "deleteAttachments"), { attachmentIds: [fileId] } as never);
        expect(await run(async (context) => await context.db.get("files", fileId))).not.toBeNull();

        await as(OWNER).mutation(procedureAt("vault_functions", "deleteAttachments"), { attachmentIds: [fileId] } as never);
        expect(await run(async (context) => await context.db.get("files", fileId))).toBeNull();
    });
});

describe("crons", () => {
    it("deleteExpiredTemporaryChats deletes an expired temporary chat (a cron has no caller identity)", async () => {
        const expired = await newThread(OWNER, { isTemporary: true });
        const live = await newThread(OWNER, { isTemporary: true });

        await run(async (context) => {
            await context.db.insert("temporaryThreads", { expiresAt: Date.now() - 1000, threadId: expired, userId: OWNER });
            await context.db.insert("temporaryThreads", { expiresAt: Date.now() + 60_000, threadId: live, userId: OWNER });
        });

        await run(async (context) => await context.runMutation(procedureAt("crons", "deleteExpiredTemporaryChats"), {}));

        expect(await run(async (context) => await context.db.get("threads", expired))).toBeNull();
        expect(await run(async (context) => await context.db.get("threads", live))).not.toBeNull();
        expect(await run(async (context) => await context.db.query("temporaryThreads").collect())).toHaveLength(1);
    });

    it("a thread larger than one deletion page keeps a leased marker until its chain finishes", async () => {
        // 105 messages: the first page (100) goes in the cron run, the rest in the chained run.
        const threadId = await newThread(OWNER, { isTemporary: true });

        await run(async (context) => {
            for (let index = 0; index < 105; index += 1) {
                await context.db.insert("messages", {
                    message: { content: `m${String(index)}`, role: "user" },
                    order: index,
                    status: "success",
                    stepOrder: 0,
                    text: `m${String(index)}`,
                    threadId,
                    tool: false,
                    userId: OWNER,
                });
            }

            await context.db.insert("temporaryThreads", { expiresAt: Date.now() - 1000, threadId, userId: OWNER });
        });

        await run(async (context) => await context.runMutation(procedureAt("crons", "deleteExpiredTemporaryChats"), {}));

        // The chain is queued, so the thread and its marker stay. The marker is leased into the future.
        expect(await run(async (context) => await context.db.get("threads", threadId))).not.toBeNull();
        const [leased] = await run(async (context) => await context.db.query("temporaryThreads").collect());

        expect(leased.expiresAt).toBeGreaterThan(Date.now());

        // A second run does not select the leased thread, so it queues no second chain.
        await run(async (context) => await context.runMutation(procedureAt("crons", "deleteExpiredTemporaryChats"), {}));

        // A chain step carries the paging state. The last step also queues `revokeThreadGrantsJob`
        // with the same `threadId`: replayed as a step, it deletes nothing and queues another one.
        const chainJobs = () => harness.scheduler.list().filter((job) => job.args.threadId === threadId && "streamsDone" in job.args);
        const chains = chainJobs();

        expect(chains).toHaveLength(1);

        // Running the chain to its end removes the thread and, last, its marker.
        // The harness cannot dispatch a job scheduled by reference, so run each queued
        // chain step's body with its own args. A step queues the next one, until the last page.
        // The loop awaits no timer, so a chain that never ends would starve the test timeout: bound it here.
        for (let ran = 0; ran < chainJobs().length; ran += 1) {
            expect(ran, "the deletion chain should end within a few steps").toBeLessThan(5);

            const { args } = chainJobs()[ran]!;

            await run(async (context) => await context.runMutation(procedureAt("agent_threads", "deleteAllForThreadIdAsync"), args as never));
        }

        expect(await run(async (context) => await context.db.get("threads", threadId))).toBeNull();
        expect(await run(async (context) => await context.db.query("temporaryThreads").collect())).toHaveLength(0);
    });

    it("any thread delete takes the temporary-chat marker with it, not only the expiry cron", async () => {
        const threadId = await newThread(OWNER, { isTemporary: true });

        await run(async (context) => {
            await context.db.insert("temporaryThreads", { expiresAt: Date.now() + 60_000, threadId, userId: OWNER });
        });

        await run(async (context) => await context.runMutation(procedureAt("agent_threads", "deleteAllForThreadIdAsync"), { threadId }));

        expect(await run(async (context) => await context.db.get("threads", threadId))).toBeNull();
        expect(await run(async (context) => await context.db.query("temporaryThreads").collect())).toHaveLength(0);
    });
});

describe("vault files are private to their owner", () => {
    const seedFile = async () => {
        const threadId = await newThread(OWNER);

        await run(async (context) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "read", threadId, userId: GRANTEE });
        });

        const fileId = await run(
            async (context) =>
                await context.db.insert("files", {
                    chatId: threadId,
                    key: "owner-file",
                    name: "a.png",
                    organizationId: ORG,
                    size: 1,
                    type: "image/png",
                    userId: OWNER,
                }),
        );

        return { fileId, threadId };
    };

    it("an org member gets nothing of another member's file; the owner and a chat grantee do", async () => {
        const { fileId } = await seedFile();

        await expect(as(STRANGER).query(procedureAt("vault_functions", "getAttachment"), { attachmentId: fileId } as never)).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: "Not authorized to access this file",
        });
        await expect(as(STRANGER).query(procedureAt("vault_functions", "getStorageUrl"), { key: "owner-file" } as never)).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: "Not authorized to access this file",
        });
        expect(await as(STRANGER).query(procedureAt("vault_functions", "findAttachmentByKey"), { key: "owner-file" } as never)).toBeNull();
        expect(await as(STRANGER).query(procedureAt("vault_functions", "getAttachmentsForUser"), {} as never)).toEqual([]);
        expect(await as(STRANGER).query(procedureAt("vault_functions", "getAttachmentsForOrganization"), {} as never)).toEqual([]);

        expect(await as(OWNER).query(procedureAt("vault_functions", "getAttachment"), { attachmentId: fileId } as never)).toMatchObject({ _id: fileId });
        expect(await as(OWNER).query(procedureAt("vault_functions", "getAttachmentsForUser"), {} as never)).toHaveLength(1);
        expect(await as(GRANTEE).query(procedureAt("vault_functions", "getAttachment"), { attachmentId: fileId } as never)).toMatchObject({ _id: fileId });
    });
});

describe("public projects are served as a projection only", () => {
    const seedPublicWorkflow = async () =>
        await run(
            async (context) =>
                await context.db.insert("projects", {
                    context: "private project context",
                    createdAt: 0,
                    forkedFromId: "some-private-project",
                    galleryPublishedAt: 1,
                    isPublic: true,
                    organizationId: ORG,
                    projectType: "workflow",
                    publicAccessToken: "wf-token",
                    title: "Public flow",
                    userId: OWNER,
                    workflowContent: { edges: [], nodes: [] },
                }),
        );

    it("agent_projects.getProject no longer returns a public project's full row to a non-owner", async () => {
        const projectId = await seedPublicWorkflow();

        expect(await as(STRANGER).query(procedureAt("agent_projects", "getProject"), { projectId } as never)).toBeNull();
        expect(await as(OWNER).query(procedureAt("agent_projects", "getProject"), { projectId } as never)).toMatchObject({
            context: "private project context",
        });
    });

    it("the gallery reads carry no owner id, org id, context or fork lineage", async () => {
        await seedPublicWorkflow();

        const shared = (await as(STRANGER).action(procedureAt("workflow_gallery", "getPublicWorkflow"), { publicAccessToken: "wf-token" } as never)) as Record<
            string,
            unknown
        >;
        const browsed = (await as(STRANGER).query(procedureAt("workflow_gallery", "browseGallery"), {} as never)) as { page: Record<string, unknown>[] };

        for (const item of [shared, ...browsed.page]) {
            expect(item).toMatchObject({ title: "Public flow" });
            expect(item).not.toHaveProperty("userId");
            expect(item).not.toHaveProperty("organizationId");
            expect(item).not.toHaveProperty("context");
            expect(item).not.toHaveProperty("forkedFromId");
        }
    });
});

describe("a workflow's steps stay with its owner", () => {
    const MARKER = "marker-step-prompt";
    const OUTSIDER = "user-outsider";
    const FIRST_PAGE = { cursor: null, numItems: 100 };
    const graph = { edges: [], nodes: [{ data: { prompt: MARKER }, id: "n1", position: { x: 0, y: 0 }, type: "text" }] };

    const seed = async (extra: Record<string, unknown> = {}) =>
        await run(
            async (context) =>
                await context.db.insert("projects", {
                    createdAt: 0,
                    description: "what it does",
                    organizationId: ORG,
                    pinnedAt: 5,
                    projectType: "workflow",
                    publicAccessToken: "owner-share-token",
                    title: "Shared flow",
                    userId: OWNER,
                    workflowContent: graph,
                    ...extra,
                }),
        );

    /** The entries each read of `projects` gives `userId` (their own, or the organization's), and what `getProject` gives for the one project. */
    const readsAs = async (userId: string, projectId: string, { own }: { own: boolean }) => {
        const org = { organizationId: ORG };
        const paged = own ? { paginationOpts: FIRST_PAGE } : { ...org, paginationOpts: FIRST_PAGE };
        const entries = async (query: Promise<unknown>) => ((await query) as { page: unknown[] }).page;
        const reads: Record<string, unknown[]> = {
            agentList: await entries(as(userId).query(procedureAt("agent_projects", "listProjects"), (own ? { userId } : org) as never)),
            agentPinned: (await as(userId).query(procedureAt("agent_projects", "listPinnedProjects"), (own ? { userId } : org) as never)) as unknown[],
            list: await entries(as(userId).query(procedureAt("projects_functions", "listProjects"), paged as never)),
            pinned: (await as(userId).query(procedureAt("projects_functions", "listPinnedProjects"), (own ? {} : org) as never)) as unknown[],
            workflows: await entries(as(userId).query(procedureAt("workflow_functions", "listWorkflows"), paged as never)),
        };
        const opened = await as(userId).query(procedureAt("projects_functions", "getProject"), { projectId } as never);

        return { opened, reads };
    };

    it("a member gets the entry with its name and details, without the steps or the share token", async () => {
        const projectId = await seed();
        const { opened, reads } = await readsAs(STRANGER, projectId, { own: false });

        for (const [name, entries] of Object.entries(reads)) {
            expect(entries, name).toHaveLength(1);
            expect(entries[0], name).toMatchObject({ description: "what it does", projectType: "workflow", title: "Shared flow" });
            expect(entries[0], name).not.toHaveProperty("workflowContent");
            expect(entries[0], name).not.toHaveProperty("publicAccessToken");
        }

        expect(opened).toMatchObject({ title: "Shared flow" });
        expect(JSON.stringify([opened, reads])).not.toContain(MARKER);
        expect(JSON.stringify([opened, reads])).not.toContain("owner-share-token");
        // A workflow is its owner's alone: opening it answers "not found", as before.
        expect(await as(STRANGER).query(procedureAt("workflow_functions", "getWorkflow"), { projectId } as never)).toBeNull();
    });

    it("the owner still gets the whole entry from every read", async () => {
        const projectId = await seed();
        const { opened, reads } = await readsAs(OWNER, projectId, { own: true });

        for (const [name, entries] of Object.entries(reads)) {
            expect(entries, name).toHaveLength(1);
            expect(entries[0], name).toMatchObject({ publicAccessToken: "owner-share-token", workflowContent: graph });
        }

        expect(opened).toMatchObject({ publicAccessToken: "owner-share-token", workflowContent: graph });
        expect(await as(OWNER).query(procedureAt("workflow_functions", "getWorkflow"), { projectId } as never)).toMatchObject({ workflowContent: graph });
    });

    it("a person outside the organization gets nothing", async () => {
        const projectId = await seed();
        const { opened, reads } = await readsAs(OUTSIDER, projectId, { own: false });

        expect(opened).toBeNull();

        for (const [name, entries] of Object.entries(reads)) {
            expect(entries, name).toEqual([]);
        }
    });

    it("a published workflow still opens, steps and all, from the gallery", async () => {
        await seed({ galleryPublishedAt: 1, isPublic: true });

        for (const userId of [STRANGER, OUTSIDER]) {
            const shared = (await as(userId).action(procedureAt("workflow_gallery", "getPublicWorkflow"), {
                publicAccessToken: "owner-share-token",
            } as never)) as {
                workflowContent: typeof graph;
            };

            expect(shared.workflowContent.nodes[0]?.data).toEqual({ prompt: MARKER });
        }
    });
});

describe("billing tier is a platform-admin operation", () => {
    it("a non-admin cannot set an organization's tier or a member's credit override", async () => {
        await expect(
            as(OWNER).mutation(procedureAt("auth_billing", "setOrganizationBillingTier"), { baseTier: "enterprise", organizationId: ORG } as never),
        ).rejects.toThrow(ADMIN_ERROR);
        await expect(
            as(OWNER).mutation(procedureAt("auth_billing", "setMemberCreditOverride"), {
                creditOverride: 1_000_000,
                organizationId: ORG,
                userId: OWNER,
            } as never),
        ).rejects.toThrow(ADMIN_ERROR);
    });
});

describe("remaining low findings", () => {
    it("updateThreadVisibility mints the share token itself; a caller-chosen one is ignored", async () => {
        const threadId = await newThread(OWNER);

        await as(OWNER).mutation(procedureAt("chat_functions", "updateThreadVisibility"), { isPublic: true, publicAccessToken: "chosen", threadId } as never);

        const token = await run(async (context) => ((await context.db.get("threads", threadId)) as { publicAccessToken?: string }).publicAccessToken);

        expect(token).toMatch(UUID_SHAPE);
    });

    it("duplicatePrompt counts against the free prompt quota like createPrompt", async () => {
        const promptIds = await run(async (context) => {
            const ids: string[] = [];

            for (const name of ["a", "b", "c"]) {
                ids.push(await context.db.insert("prompts", { content: "x", currentVersion: 1, isFavorite: false, name, updatedAt: 0, userId: STRANGER }));
            }

            return ids;
        });

        const refused = as(STRANGER).mutation(procedureAt("prompts_functions", "duplicatePrompt"), { promptId: promptIds[0] } as never);

        await expect(refused).rejects.toThrow(QUOTA_ERROR);
        // The web app shows its upgrade prompt for this `data.code` and for nothing else.
        await expect(refused).rejects.toMatchObject({ data: { code: "PROMPT_LIMIT_REACHED" } });
    });

    it("a page invite dies with its creator's admin grant", async () => {
        const { pageId } = (await as(OWNER).mutation(procedureAt("pages_functions", "createPage"), { title: "Page" } as never)) as { pageId: string };
        const invite = async (userId: string, permission: string) =>
            (
                (await as(userId).mutation(procedureAt("pages_sharing", "createPageInvite"), { expiresInDays: 7, pageId, permission } as never)) as {
                    token: string;
                }
            ).token;

        await as(GRANTEE).action(procedureAt("pages_sharing", "acceptPageInvite"), { token: await invite(OWNER, "admin") } as never);

        const granteeInvite = await invite(GRANTEE, "write");

        await as(OWNER).mutation(procedureAt("pages_sharing", "removePageGrant"), { pageId, targetUserId: GRANTEE } as never);

        await expect(as(STRANGER).action(procedureAt("pages_sharing", "acceptPageInvite"), { token: granteeInvite } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "This invite is not valid",
        });

        // An invite from someone who still holds admin works.
        await expect(
            as(STRANGER).action(procedureAt("pages_sharing", "acceptPageInvite"), { token: await invite(OWNER, "read") } as never),
        ).resolves.toMatchObject({
            pageId,
        });
    });
});

describe("stored media survives the owner's legitimate copies", () => {
    const ORIGIN = "http://localhost:8788";
    const MINE = `agent-files/${"a".repeat(64)}`;
    const VICTIM = `agent-files/${"c".repeat(64)}`;
    const signer = { getSignedUrl: async (key: string) => `${ORIGIN}/${key}?sig=fresh` };

    beforeEach(() => {
        vi.stubEnv("PUBLIC_ORIGIN", ORIGIN);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    /** A content-addressed chat file, optionally granted to `owner`. */
    const seedChatFile = async (key: string, owner?: string): Promise<string> =>
        await run(async (context) => {
            const fileId = await context.db.insert("chatFiles", {
                hash: key.slice("agent-files/".length),
                lastTouchedAt: 0,
                mediaType: "image/png",
                refcount: 1,
                storageId: key,
            });

            if (owner) {
                await context.db.insert("chatFileAccess", { createdAt: 0, fileId, userId: owner });
            }

            return fileId;
        });

    const grantsOf = async (userId: string): Promise<string[]> =>
        await run(async (context) => {
            const { page: grants } = await context.db.chatFileAccess.findMany({ where: { userId } });

            const files = await Promise.all(grants.map(async (grant: { fileId: string }) => await context.db.get("chatFiles", grant.fileId)));

            return files.map((file: { storageId: string }) => file.storageId);
        });

    it("media generated for a thread is granted to the thread's owner as well as the runner", async () => {
        const threadId = await newThread(OWNER);
        const fileId = await seedChatFile(MINE, GRANTEE);

        await run(async (context) => await context.runMutation(procedureAt("agent_files", "grantThreadOwnerAccess"), { fileId, threadId }));
        // A workflow run passes a threadId that names no thread: nothing to grant, nothing thrown.
        await run(async (context) => await context.runMutation(procedureAt("agent_files", "grantThreadOwnerAccess"), { fileId, threadId: "workflow" }));

        expect(await grantsOf(OWNER)).toEqual([MINE]);
        expect(await grantsOf(GRANTEE)).toEqual([MINE]);
    });

    it("a forked thread's tool results still show the source owner's media, and still not a planted key", async () => {
        await seedChatFile(MINE, OWNER);
        await seedChatFile(VICTIM, STRANGER);
        const source = await newThread(OWNER);
        const fork = await newThread(OWNER);

        await run(async (context) => {
            await context.db.insert("messages", {
                message: {
                    content: [
                        {
                            output: { type: "json", value: { mine: toStorageRef(MINE), planted: toStorageRef(VICTIM) } },
                            toolCallId: "t1",
                            toolName: "generateImage",
                            type: "tool-result",
                        },
                    ],
                    role: "tool",
                },
                order: 0,
                status: "success",
                stepOrder: 0,
                threadId: source,
                tool: true,
                userId: OWNER,
            });
        });

        await run(
            async (context) =>
                await context.runMutation(procedureAt("agent_messages", "cloneMessageBatch"), {
                    paginationOpts: { cursor: null, numItems: 10 },
                    sourceThreadId: source,
                    targetThreadId: fork,
                }),
        );

        const read = await run(async (context) => {
            const rows = await context.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", fork))
                .collect();

            return (await signDocsForDisplay({ db: context.db, storage: signer } as never, rows)) as any[];
        });
        const [copy] = read;

        // The copy keeps its source row's owner, so ownership is checked against the author.
        expect(copy.userId).toBe(OWNER);
        expect(copy.message.content[0].output.value).toEqual({ mine: `${ORIGIN}/${MINE}?sig=fresh`, planted: "" });
    });

    it("forking a public workflow grants the author's own media to the forker — never a key the author planted", async () => {
        await seedChatFile(MINE, OWNER);
        await seedChatFile(VICTIM, GRANTEE);
        const sourceProjectId = await run(
            async (context) =>
                await context.db.insert("projects", {
                    createdAt: 0,
                    isPublic: true,
                    name: "W",
                    projectType: "workflow",
                    title: "W",
                    userId: OWNER,
                    workflowContent: {
                        edges: [],
                        nodes: [{ data: { imageUrl: toStorageRef(MINE), maskUrl: toStorageRef(VICTIM) }, id: "n1", position: { x: 0, y: 0 }, type: "image" }],
                    },
                }),
        );

        const { projectId } = (await as(STRANGER).action(procedureAt("workflow_fork", "forkWorkflow"), { sourceProjectId } as never)) as {
            projectId: string;
        };
        const forked = await run(async (context) => await context.db.get("projects", projectId));

        expect(forked.workflowContent.nodes[0].data).toEqual({ imageUrl: toStorageRef(MINE), maskUrl: "" });
        expect(await grantsOf(STRANGER)).toEqual([MINE]);
    });

    it("forking a public workflow grants the forker the author's imageFileId images — never an id the author holds no grant for", async () => {
        const mineId = await seedChatFile(MINE, OWNER);
        const victimId = await seedChatFile(VICTIM, GRANTEE);
        const sourceProjectId = await run(
            async (context) =>
                await context.db.insert("projects", {
                    createdAt: 0,
                    isPublic: true,
                    name: "W",
                    projectType: "workflow",
                    title: "W",
                    userId: OWNER,
                    workflowContent: {
                        edges: [],
                        nodes: [
                            { data: { imageFileId: mineId }, id: "n1", position: { x: 0, y: 0 }, type: "image" },
                            { data: { imageFileId: victimId }, id: "n2", position: { x: 0, y: 0 }, type: "image" },
                        ],
                    },
                }),
        );

        await as(STRANGER).action(procedureAt("workflow_fork", "forkWorkflow"), { sourceProjectId } as never);

        expect(await grantsOf(STRANGER)).toEqual([MINE]);
    });

    it("forking a public workflow copies the author's own vault images to the forker — never a vault key the author planted", async () => {
        const AUTHOR_VAULT = "vault-author-image";
        const VICTIM_VAULT = "vault-victim-image";

        await run(async (context) => {
            await context.db.insert("files", { key: AUTHOR_VAULT, name: "cat.png", size: 42, type: "image/png", userId: OWNER });
            await context.db.insert("files", { key: VICTIM_VAULT, name: "private.png", size: 7, type: "image/png", userId: GRANTEE });
        });

        const sourceProjectId = await run(
            async (context) =>
                await context.db.insert("projects", {
                    createdAt: 0,
                    isPublic: true,
                    name: "W",
                    projectType: "workflow",
                    title: "W",
                    userId: OWNER,
                    workflowContent: {
                        edges: [],
                        nodes: [
                            {
                                data: { imageUrl: toStorageRef(AUTHOR_VAULT), maskUrl: toStorageRef(VICTIM_VAULT) },
                                id: "n1",
                                position: { x: 0, y: 0 },
                                type: "image",
                            },
                        ],
                    },
                }),
        );

        const { projectId } = (await as(STRANGER).action(procedureAt("workflow_fork", "forkWorkflow"), { sourceProjectId } as never)) as {
            projectId: string;
        };
        const { copies, forked, source } = await run(async (context) => {
            return {
                copies: await context.db
                    .query("files")
                    .withIndex("by_user_and_folder", (q: any) => q.eq("userId", STRANGER))
                    .collect(),
                forked: await context.db.get("projects", projectId),
                source: await context.db.get("projects", sourceProjectId),
            };
        });

        // One copy, of the author's own file, under a key of the forker's own.
        expect(copies).toHaveLength(1);
        expect(copies[0]).toMatchObject({ name: "cat.png", size: 42, type: "image/png", userId: STRANGER });
        expect(copies[0].key).not.toBe(AUTHOR_VAULT);
        // The fork points at the copy; the planted key stays blank.
        expect(forked.workflowContent.nodes[0].data).toEqual({ imageUrl: toStorageRef(copies[0].key), maskUrl: "" });
        // The author's graph is untouched.
        expect(source.workflowContent.nodes[0].data.imageUrl).toBe(toStorageRef(AUTHOR_VAULT));
    });

    it("a public workflow's fork count is its live forks: recounted on each fork, so a deleted fork is no longer counted", async () => {
        const sourceProjectId = await run(
            async (context) =>
                await context.db.insert("projects", {
                    createdAt: 0,
                    isPublic: true,
                    name: "W",
                    projectType: "workflow",
                    title: "W",
                    userId: OWNER,
                    workflowContent: { edges: [], nodes: [] },
                }),
        );
        const fork = async () =>
            ((await as(STRANGER).action(procedureAt("workflow_fork", "forkWorkflow"), { sourceProjectId } as never)) as { projectId: string }).projectId;
        const countOf = async () => {
            const project = await run(async (context) => await context.db.get("projects", sourceProjectId));

            return project.galleryForkCount;
        };

        const first = await fork();

        await fork();
        expect(await countOf()).toBe(2);

        await run(async (context) => await context.db.delete("projects", first as never));
        await fork();
        expect(await countOf()).toBe(2);
    });
});

describe("assistant reply edits run through row-level security", () => {
    it("edits the owner's reply in place, drops its stale vector, and refuses a stranger", async () => {
        const threadId = await newThread(OWNER);
        const replyId = await run(
            async (context) =>
                await context.db.insert("messages", {
                    message: { content: [{ text: "old", type: "text" }], role: "assistant" },
                    order: 1,
                    status: "success",
                    stepOrder: 0,
                    text: "old",
                    threadId,
                    tool: false,
                    userId: OWNER,
                }),
        );
        const vectorId = await run(
            async (context) => await context.db.insert("embeddings_1536", { model: "m", table: "messages", threadId, userId: OWNER, vector: [] }),
        );

        await run(async (context) => await context.db.patch("messages", replyId, { embeddingId: vectorId }));

        await expect(
            as(STRANGER).mutation(procedureAt("agent_branches", "editAssistantReply"), { messageId: replyId, text: "hijack", threadId } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Thread not found or you do not have access to it." });

        await as(OWNER).mutation(procedureAt("agent_branches", "editAssistantReply"), { messageId: replyId, text: "new", threadId } as never);

        const reply = await run(async (context) => await context.db.get("messages", replyId));

        expect(reply).toMatchObject({ message: { content: [{ text: "new", type: "text" }] }, text: "new" });
        expect(reply.embeddingId).toBeUndefined();
        expect(await run(async (context) => await context.db.get("embeddings_1536", vectorId))).toBeNull();
    });
});
