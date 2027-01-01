/**
 * Knowledge collections: CRUD and ownership, organization sharing, filing
 * files, attaching to threads and projects, and the retrieval scope a thread
 * resolves to — driven through the real procedures with row-level security on.
 *
 * The harness is one database standing in for every shard (and `callOnShard`
 * dispatches into it), so "on the owner's shard" is asserted by who may read,
 * not by where rows live.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { registeredApi } from "../../test/registered-api";

import { schemaWithShardedTables } from "../lib/test-schema";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const MODULES = {
    knowledge_agent_assignment: async () => await import("./agent-assignment"),
    knowledge_collections: async () => await import("./collections"),
    knowledge_documents: async () => await import("./documents"),
    knowledge_functions: async () => await import("./functions"),
    knowledge_housekeeping: async () => await import("./housekeeping"),
} as const;

const procedureAt = (module: keyof typeof MODULES, name: string): never => {
    const procedure = registry.get(`${module}:${name}`);

    if (!procedure) {
        throw new Error(`collections.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

beforeAll(async () => {
    for (const [module, load] of Object.entries(MODULES)) {
        const exported = await load();

        for (const [name, value] of Object.entries(exported)) {
            registry.set(`${module}:${name}`, value);
        }
    }
});

const OWNER = "user-owner";
const MATE = "user-mate";
const STRANGER = "user-stranger";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            if (!userId) {
                return null;
            }

            // OWNER and MATE are in the same active organization; STRANGER is in none.
            const org = userId === "user-owner" || userId === "user-mate" ? "org-team" : null;

            return {
                activeOrganization: org ? { id: org, name: "Team", role: "member", slug: org } : null,
                email: `${userId}@example.com`,
                id: userId,
                isAdmin: false,
                name: userId,
                userId,
            };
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

// Membership rows live in the `.global()` better-auth table the harness cannot hold.
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    const members: Record<string, string[]> = { "org-team": ["user-owner", "user-mate"] };

    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getMemberByOrganizationAndUser: async (_context: unknown, organizationId: string, userId: string) =>
            (members[organizationId] ?? []).includes(userId) ? { organizationId, role: "member", userId } : null,
        getMembersByUserId: async (_context: unknown, userId: string) =>
            Object.entries(members)
                .filter(([, ids]) => ids.includes(userId))
                .map(([organizationId]) => {
                    return { organizationId, role: "member", userId };
                }),
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);

const create = async (userId: string, name: string, share = false): Promise<string> =>
    (await as(userId).mutation(procedureAt("knowledge_collections", "createCollection"), { name, shareWithOrganization: share } as never)) as string;

const list = async (userId: string) =>
    (await as(userId).query(procedureAt("knowledge_collections", "listCollections"), {} as never)) as {
        _id: string;
        isOwner: boolean;
        name: string;
        shared: boolean;
    }[];

const newFile = async (userId: string, extra: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (context) =>
            await context.db.insert("knowledgeFiles", { createdAt: 0, mimeType: "text/plain", name: "f.txt", size: 1, status: "indexed", userId, ...extra }),
    );

beforeEach(() => {
    harness = lunoraTest(schemaWithShardedTables(["knowledgeCollections", "projects"]) as never);
});

afterEach(() => {
    harness.close();
});

describe("collection CRUD and ownership", () => {
    it("lists the caller's collections and those shared with their organization, nothing else", async () => {
        await create(OWNER, "Handbook", true);
        await create(OWNER, "Private notes");
        await create(STRANGER, "Stranger's");

        const [ownerRows, mateRows, strangerRows] = await Promise.all([list(OWNER), list(MATE), list(STRANGER)]);

        expect(ownerRows.map((row) => [row.name, row.isOwner, row.shared])).toEqual([
            ["Handbook", true, true],
            ["Private notes", true, false],
        ]);
        expect(mateRows.map((row) => [row.name, row.isOwner, row.shared])).toEqual([["Handbook", false, true]]);
        expect(strangerRows.map((row) => row.name)).toEqual(["Stranger's"]);
    });

    it("validates names and refuses sharing outside an organization", async () => {
        await expect(create(OWNER, " ".repeat(3))).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Collection names are 1-80 characters" });
        await expect(create(OWNER, "x".repeat(81))).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Collection names are 1-80 characters" });
        await expect(create(STRANGER, "Shared", true)).rejects.toThrow("organization");
    });

    it("lets only the owner update, unshare or delete — a member cannot", async () => {
        const id = await create(OWNER, "Handbook", true);

        await expect(
            as(MATE).mutation(procedureAt("knowledge_collections", "updateCollection"), { collectionId: id, name: "Mine now" } as never),
        ).rejects.toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
        await expect(as(MATE).mutation(procedureAt("knowledge_collections", "deleteCollection"), { collectionId: id } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "Collection not found",
        });

        await as(OWNER).mutation(procedureAt("knowledge_collections", "updateCollection"), {
            collectionId: id,
            name: "Handbook v2",
            shareWithOrganization: false,
        } as never);

        expect(await list(MATE)).toEqual([]);
        const [renamed] = await list(OWNER);

        expect(renamed).toMatchObject({ name: "Handbook v2", shared: false });
    });

    it("deleting keeps the files as uncategorised, or removes them with deleteFiles", async () => {
        const keep = await create(OWNER, "Keep");
        const drop = await create(OWNER, "Drop");
        const kept = await newFile(OWNER, { collectionId: keep });
        const dropped = await newFile(OWNER, { collectionId: drop });

        await expect(as(OWNER).mutation(procedureAt("knowledge_collections", "deleteCollection"), { collectionId: keep } as never)).resolves.toEqual({
            filesDeleted: 0,
            filesUnfiled: 1,
        });
        await expect(
            as(OWNER).mutation(procedureAt("knowledge_collections", "deleteCollection"), { collectionId: drop, deleteFiles: true } as never),
        ).resolves.toEqual({
            filesDeleted: 1,
            filesUnfiled: 0,
        });

        // The dropped file is only MARKED: gone from the user's list at once,
        // removed with its chunks by the background drain.
        const listed = (await as(OWNER).query(procedureAt("knowledge_functions", "listFiles"), {} as never)) as { _id: string }[];

        expect(listed.map((file) => file._id)).toEqual([kept]);
        const marked = await run(async (context) => await context.db.get("knowledgeFiles", dropped));

        expect(marked.status).toBe("deleting");

        await run(async (context) => await context.runMutation(procedureAt("knowledge_housekeeping", "drainDeletingFiles"), {}));

        const [keptRow, droppedRow] = await run(async (context) => [
            await context.db.get("knowledgeFiles", kept),
            await context.db.get("knowledgeFiles", dropped),
        ]);

        expect(keptRow).not.toBeNull();
        expect(keptRow.collectionId).toBeUndefined();
        expect(droppedRow).toBeNull();
        expect(await list(OWNER)).toEqual([]);
    });
});

describe("filing files", () => {
    it("files the caller's own files into the caller's own collection, and back out", async () => {
        const collectionId = await create(OWNER, "Docs");
        const fileId = await newFile(OWNER);

        await as(OWNER).mutation(procedureAt("knowledge_collections", "setFileCollection"), { collectionId, fileIds: [fileId] } as never);
        const filed = await run(async (context) => await context.db.get("knowledgeFiles", fileId));

        expect(filed.collectionId).toBe(collectionId);

        await as(OWNER).mutation(procedureAt("knowledge_collections", "setFileCollection"), { fileIds: [fileId] } as never);
        const unfiled = await run(async (context) => await context.db.get("knowledgeFiles", fileId));

        expect(unfiled.collectionId).toBeUndefined();
    });

    it("refuses someone else's file, and a collection the caller does not own even when shared with them", async () => {
        const shared = await create(OWNER, "Shared", true);
        const mine = await create(MATE, "Mine");
        const ownersFile = await newFile(OWNER);
        const matesFile = await newFile(MATE);

        await expect(
            as(MATE).mutation(procedureAt("knowledge_collections", "setFileCollection"), { collectionId: mine, fileIds: [ownersFile] } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Knowledge file not found" });
        await expect(
            as(MATE).mutation(procedureAt("knowledge_collections", "setFileCollection"), { collectionId: shared, fileIds: [matesFile] } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Collection not found" });
        await expect(
            as(MATE).mutation(procedureAt("knowledge_functions", "addFile"), {
                collectionId: shared,
                mimeType: "text/plain",
                name: "x",
                size: 1,
                vaultFileId: "nope",
            } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "File not found" });
    });
});

describe("attaching collections", () => {
    const newThread = async (userId: string, extra: Record<string, unknown> = {}): Promise<string> =>
        await run(async (context) => await context.db.insert("threads", { status: "active", title: "t", userId, ...extra }));

    it("attaches the owner's own and org-shared collections to their thread; never a private one or someone else's thread", async () => {
        const shared = await create(OWNER, "Shared", true);
        const privateOne = await create(OWNER, "Private");
        const own = await create(MATE, "Own");
        const thread = await newThread(MATE);
        const ownersThread = await newThread(OWNER);
        const attach = async (userId: string, collectionId: string, threadId: string) =>
            await as(userId).mutation(procedureAt("knowledge_collections", "attachCollectionToThread"), { collectionId, threadId } as never);

        await expect(attach(MATE, own, thread)).resolves.toEqual({ alreadyAttached: false });
        await expect(attach(MATE, shared, thread)).resolves.toEqual({ alreadyAttached: false });
        await expect(attach(MATE, shared, thread)).resolves.toEqual({ alreadyAttached: true });
        await expect(attach(MATE, privateOne, thread)).rejects.toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
        await expect(attach(MATE, own, ownersThread)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "Thread not found or you do not have access to it.",
        });

        const attached = (await as(MATE).query(procedureAt("knowledge_collections", "getThreadCollections"), { threadId: thread } as never)) as {
            name: string;
        }[];

        expect(attached.map((row) => row.name).toSorted((a, b) => a.localeCompare(b))).toEqual(["Own", "Shared"]);
        await expect(as(STRANGER).query(procedureAt("knowledge_collections", "getThreadCollections"), { threadId: thread } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "Thread not found or you do not have access to it.",
        });

        await as(MATE).mutation(procedureAt("knowledge_collections", "detachCollectionFromThread"), { collectionId: shared, threadId: thread } as never);
        expect(await as(MATE).query(procedureAt("knowledge_collections", "getThreadCollections"), { threadId: thread } as never)).toHaveLength(1);
    });

    it("attaches to a project only for its owner", async () => {
        const collectionId = await create(OWNER, "Docs");
        const projectId = await run(async (context) => await context.db.insert("projects", { createdAt: 0, title: "P", updatedAt: 0, userId: OWNER }));

        await as(OWNER).mutation(procedureAt("knowledge_collections", "attachCollectionToProject"), { collectionId, projectId } as never);
        expect(await as(OWNER).query(procedureAt("knowledge_collections", "getProjectCollections"), { projectId } as never)).toMatchObject([{ name: "Docs" }]);
        await expect(as(STRANGER).query(procedureAt("knowledge_collections", "getProjectCollections"), { projectId } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "Project not found",
        });
        await expect(
            as(MATE).mutation(procedureAt("knowledge_collections", "attachCollectionToProject"), { collectionId, projectId } as never),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Project not found" });
    });
});

describe("what is attached to a project or a chat, read by the batch", () => {
    const newProject = async (userId: string): Promise<string> =>
        await run(async (context) => await context.db.insert("projects", { createdAt: 0, title: "P", updatedAt: 0, userId }));

    const assignedTo = async (projectId: string, fileIds: string[]) =>
        await run(async (context) => {
            for (const [index, knowledgeFileId] of fileIds.entries()) {
                await context.db.insert("projectKnowledge", { assignedAt: (index + 1) * 10, knowledgeFileId, projectId });
            }
        });

    const projectFiles = async (userId: string, projectId: string) =>
        (await as(userId).query(procedureAt("knowledge_agent_assignment", "getProjectKnowledge"), { projectId } as never)) as {
            _id: string;
            assignedAt: number;
            name: string;
        }[];

    it("lists a project's files in link order, drops a deleted file and another owner's, and keeps a repeated link", async () => {
        const projectId = await newProject(OWNER);
        const a = await newFile(OWNER, { name: "a.txt" });
        const b = await newFile(OWNER, { name: "b.txt" });
        const gone = await newFile(OWNER, { name: "gone.txt" });
        const foreign = await newFile(STRANGER, { name: "foreign.txt" });

        await run(async (context) => await context.db.delete("knowledgeFiles", gone));
        await assignedTo(projectId, [a, gone, b, foreign, a]);

        const { cost, result } = await measureDb(async () => await projectFiles(OWNER, projectId));

        expect(result.map((file) => [file._id, file.name, file.assignedAt])).toEqual([
            [a, "a.txt", 10],
            [b, "b.txt", 30],
            [a, "a.txt", 50],
        ]);
        // Four distinct files named by five links: one read for the lot.
        expect(cost.byTable.knowledgeFiles, JSON.stringify(cost)).toBe(1);
        await expect(projectFiles(STRANGER, projectId)).rejects.toMatchObject({ code: "NOT_FOUND", message: "Project not found" });
    });

    it("reads past a batch of ids: 95 assigned files arrive in order in two reads, and none are read for a project with no links", async () => {
        const projectId = await newProject(OWNER);
        const empty = await newProject(OWNER);
        const ids: string[] = [];

        for (let index = 0; index < 95; index += 1) {
            ids.push(await newFile(OWNER, { name: `f${String(index)}.txt` }));
        }

        await assignedTo(projectId, ids);

        const { cost, result } = await measureDb(async () => await projectFiles(OWNER, projectId));

        expect(result.map((file) => [file._id, file.assignedAt])).toEqual(ids.map((id, index) => [id, (index + 1) * 10]));
        expect(cost.byTable.knowledgeFiles, JSON.stringify(cost)).toBe(2);

        const none = await measureDb(async () => await projectFiles(OWNER, empty));

        expect(none.result).toEqual([]);
        expect(none.cost.byTable.knowledgeFiles).toBeUndefined();
    });

    it("names a chat's collections in link order: own and a colleague's shared one, not another owner's unshared or a deleted one", async () => {
        const own = await create(MATE, "Own");
        const shared = await create(OWNER, "Shared", true);
        const unshared = await create(OWNER, "Unshared");
        const gone = await create(MATE, "Gone");
        const thread = await run(async (context) => await context.db.insert("threads", { status: "active", title: "t", userId: MATE }));

        // `attachCollectionToThread` refuses an unshared collection of another owner, so its link is written as it could be left by an unshare.
        await run(async (context) => {
            for (const [index, collectionId] of [own, shared, unshared, gone, own].entries()) {
                await context.db.insert("knowledgeCollectionLinks", { addedAt: (index + 1) * 10, collectionId, threadId: thread, userId: MATE });
            }

            await context.db.delete("knowledgeCollections", gone);
        });

        const listed = await as(MATE).query(procedureAt("knowledge_collections", "getThreadCollections"), { threadId: thread } as never);

        expect(listed).toEqual([
            { addedAt: 10, collectionId: own, isOwner: true, name: "Own" },
            { addedAt: 20, collectionId: shared, isOwner: false, name: "Shared" },
            { addedAt: 50, collectionId: own, isOwner: true, name: "Own" },
        ]);
    });
});

describe("reading and searching a collection", () => {
    it("lists a shared collection's files for an organization member, not for a stranger", async () => {
        const shared = await create(OWNER, "Shared", true);

        await newFile(OWNER, { collectionId: shared, name: "policy.md", relativePath: "handbook/policy.md" });

        const files = (await as(MATE).action(procedureAt("knowledge_collections", "listCollectionFiles"), { collectionId: shared } as never)) as {
            name: string;
        }[];

        expect(files).toMatchObject([{ name: "policy.md", relativePath: "handbook/policy.md" }]);
        await expect(as(STRANGER).action(procedureAt("knowledge_collections", "listCollectionFiles"), { collectionId: shared } as never)).rejects.toThrow(
            expect.objectContaining({ code: "NOT_FOUND" }),
        );
    });

    it("resolves a thread's scope: linked files, own collections to indexed files, shared ones per owner", async () => {
        const own = await create(MATE, "Own");
        const shared = await create(OWNER, "Shared", true);
        const privateOne = await create(OWNER, "Private");
        const indexed = await newFile(MATE, { collectionId: own });

        await newFile(MATE, { collectionId: own, status: "pending" });

        const linked = await newFile(MATE);
        const thread = await run(async (context) => {
            const threadId = await context.db.insert("threads", { status: "active", title: "t", userId: MATE });

            await context.db.insert("threadKnowledge", { addedAt: 0, knowledgeFileId: linked, threadId });

            for (const collectionId of [own, shared, privateOne]) {
                await context.db.insert("knowledgeCollectionLinks", { addedAt: 0, collectionId, threadId, userId: MATE });
            }

            return threadId;
        });
        const { resolveRetrievalScope } = await import("./collections");
        const scope = await run(async (context) => await context.runQuery(resolveRetrievalScope, { threadId: thread, userId: MATE }));

        expect(scope).toEqual({ fileIds: [linked, indexed], foreign: [{ collectionIds: [shared], ownerId: OWNER }], hasExplicitScope: true });
    });

    describe("an organization that lists the models its members may use", () => {
        const scopeOf = async (policy: string | null, threadFields: Record<string, unknown>) => {
            const shared = await create(OWNER, "Shared", true);
            const thread = await run(async (context) => {
                const threadId = await context.db.insert("threads", { status: "active", title: "t", userId: MATE, ...threadFields });

                await context.db.insert("knowledgeCollectionLinks", { addedAt: 0, collectionId: shared, threadId, userId: MATE });

                if (policy !== null) {
                    await context.db.insert("organizationPolicies", {
                        document: policy,
                        organizationId: "org-team",
                        revision: 1,
                        schemaVersion: 1,
                        updatedAt: 1,
                    });
                }

                return threadId;
            });
            const { resolveRetrievalScope } = await import("./collections");

            return { scope: await run(async (context) => await context.runQuery(resolveRetrievalScope, { threadId: thread, userId: MATE })), shared };
        };
        const LIST = JSON.stringify({ models: { allowed: ["openai/gpt-4.1-mini"] }, schemaVersion: 1 });

        it("does not hand its shared collection to a personal chat's model", async () => {
            const { scope } = await scopeOf(LIST, {});

            expect(scope.foreign).toEqual([]);
        });

        it("withholds it from a personal chat when the organization lists providers", async () => {
            const { scope } = await scopeOf(JSON.stringify({ providers: { allowed: ["openrouter"] }, schemaVersion: 1 }), {});

            expect(scope.foreign).toEqual([]);
        });

        it("withholds it when its policy cannot be read to a list, never reading it as no policy", async () => {
            const { scope } = await scopeOf("{ not json", {});

            expect(scope.foreign).toEqual([]);
        });

        it("keeps it in a chat of that organization, whose own run is held to the list", async () => {
            const { scope, shared } = await scopeOf(LIST, { organizationId: "org-team" });

            expect(scope.foreign).toEqual([{ collectionIds: [shared], ownerId: OWNER }]);
        });

        it("keeps it when the organization lists no models", async () => {
            const { scope, shared } = await scopeOf(JSON.stringify({ schemaVersion: 1 }), {});

            expect(scope.foreign).toEqual([{ collectionIds: [shared], ownerId: OWNER }]);
        });
    });

    it("a shared collection's files resolve on the owner's side only for a member", async () => {
        const shared = await create(OWNER, "Shared", true);
        const file = await newFile(OWNER, { collectionId: shared });
        const { resolveSharedCollectionFiles } = await import("./collections");
        const resolve = async (requesterId: string, ownerId = OWNER) =>
            await run(async (context) => await context.runQuery(resolveSharedCollectionFiles, { collectionIds: [shared], ownerId, requesterId }));

        expect(await resolve(MATE)).toEqual([file]);
        expect(await resolve(STRANGER)).toEqual([]);
        // A caller naming the wrong owner gets nothing either.
        expect(await resolve(MATE, MATE)).toEqual([]);
    });
});

describe("adding a URL", () => {
    it("accepts a public page into the caller's collection and refuses private addresses", async () => {
        const collectionId = await create(OWNER, "Web");
        const id = await as(OWNER).mutation(procedureAt("knowledge_documents", "addUrl"), { collectionId, url: "https://example.com/docs#top" } as never);
        const row = await run(async (context) => await context.db.get("knowledgeFiles", id));

        expect(row).toMatchObject({ collectionId, name: "example.com/docs", sourceUrl: "https://example.com/docs", userId: OWNER });

        for (const url of ["http://169.254.169.254/latest", "http://localhost:8788/", "ftp://example.com/x"]) {
            await expect(as(OWNER).mutation(procedureAt("knowledge_documents", "addUrl"), { url } as never)).rejects.toMatchObject({
                code: "BAD_REQUEST",
                message: "Only public http(s) URLs can be added",
            });
        }

        await expect(
            as(STRANGER).mutation(procedureAt("knowledge_documents", "addUrl"), { collectionId, url: "https://example.com" } as never),
        ).rejects.toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    });
});
