/**
 * The count of who uses a stored file is never too low (`agent/files.ts#changeRefcount`), whatever fails or runs twice.
 * `chatFiles` and `projects` are `.global()` (D1): a throw does not undo what was written, so each write of a create, a gallery copy, a delete
 * and an account erasure is failed in turn, before it takes effect and after, and the count is looked at against the rows that name the file.
 * A count too high is allowed; the unused-file sweep only ever takes a file with no count (`isUnusedFileDue`).
 */
import { DatabaseSync } from "node:sqlite";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";

import { isUnusedFileDue, UNREFERENCED_FILE_GRACE_MS, UNTOUCHED_FILE_RETENTION_MS } from "../agent/files";
import { eraseProjectsForUser, releaseProjectImagesForUser } from "../agent/gdpr";
import { deleteProject } from "../agent/projects";
import schema from "../schema";
import { completeFork } from "./fork";
import { createWorkflow } from "./functions";
import { countedWorkflowFileIds } from "./images";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_projects", await import("../agent/projects"));
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});
// `member` and `user` are `.global()` tables the harness does not fill: nobody is in an organization and every account is open.
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getMemberByOrganizationAndUser: async () => null,
        getMembersByUserId: async () => [],
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

const rawPrepare = DatabaseSync.prototype.prepare;
const WRITE = /^\s*(?:INSERT INTO|UPDATE|DELETE FROM)\s+"?(\w+)"?/iu;
/** The first statement `deleteProject` makes after it has read the project, and the write of a project row. */
const REPOSITORIES_READ = /FROM "projectRepositories"/u;
const PROJECT_WRITE = /^UPDATE "projects" SET/u;

type Fault = { at: number; when: "after" | "before" };

/**
 * Runs `run` and fails the `fault.at`-th write on a `.global()` table: before it reaches the database, or after it took effect (the
 * answer was lost). Returns how many such writes the run made, and whether the fault was reached. Without a fault it only counts.
 */
const withFault = async (
    globalTables: ReadonlySet<string>,
    fault: Fault | undefined,
    run: () => Promise<unknown>,
): Promise<{ fired: boolean; writes: number }> => {
    let writes = 0;
    let fired = false;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function prepareWithFault(this: DatabaseSync, sql: string) {
        const statement = rawPrepare.call(this, sql);
        const table = WRITE.exec(sql)?.[1];

        if (table === undefined || !globalTables.has(table)) {
            return statement;
        }

        for (const method of ["all", "get", "run"] as const) {
            const original = statement[method].bind(statement);

            statement[method] = ((...parameters: never[]) => {
                writes += 1;

                if (fault?.at !== writes) {
                    return original(...parameters);
                }

                fired = true;

                if (fault.when === "before") {
                    throw new Error(`write ${String(writes)} failed before it took effect`);
                }

                original(...parameters);

                throw new Error(`write ${String(writes)} failed after it took effect`);
            }) as never;
        }

        return statement;
    });

    try {
        await run();
    } catch {
        // What the failed write did to the caller is not the question: what it left behind is.
    } finally {
        spy.mockRestore();
    }

    return { fired, writes };
};

/**
 * Runs `rival`, a raw statement, when the first statement that matches `match` is executed: what another call of the same kind does in the
 * gap between the read of a row and the write that follows. It fires once; returns whether it did. What `run` throws is not the question.
 */
const withRivalAt = async (match: RegExp, rival: (database: DatabaseSync) => void, run: () => Promise<unknown>): Promise<boolean> => {
    let fired = false;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function prepareWithRival(this: DatabaseSync, sql: string) {
        const statement = rawPrepare.call(this, sql);

        if (match.test(sql)) {
            for (const method of ["all", "get", "run"] as const) {
                const original = statement[method].bind(statement);

                statement[method] = ((...parameters: never[]) => {
                    if (!fired) {
                        fired = true;
                        rival(this);
                    }

                    return original(...parameters);
                }) as never;
            }
        }

        return statement;
    });

    try {
        await run();
    } catch {
        // See above.
    } finally {
        spy.mockRestore();
    }

    return fired;
};

const picture = (index: number, fileId: string) => {
    return { data: { imageFileId: fileId, label: `picture ${String(index)}` }, id: `p${String(index)}`, position: { x: 0, y: 0 }, type: "image" };
};

const graphOf = (fileIds: string[]) => {
    return { edges: [], nodes: fileIds.map((fileId, index) => picture(index, fileId)) };
};

/** Far enough past the last touch and the last release that the sweep would take any file whose count is 0. */
const SWEEP_TIME = Date.now() + UNTOUCHED_FILE_RETENTION_MS + UNREFERENCED_FILE_GRACE_MS + 1;

describe("the count of who uses a file is never too low", () => {
    let harness: ReturnType<typeof lunoraTest>;
    let globalTables: ReadonlySet<string>;

    beforeAll(async () => {
        const actual = await vi.importActual<{ default: { tables: Record<string, { shardMode?: { kind?: string } }> } }>("../schema");

        globalTables = new Set(
            Object.entries(actual.default.tables)
                .filter(([, table]) => table.shardMode?.kind === "global")
                .map(([name]) => name),
        );
    });

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <R>(body: (ctx: any) => Promise<R>): Promise<R> => await harness.run(body);
    const owner = () => harness.withIdentity({ userId: "owner" });

    /** Files the accounts hold a grant for, each counted `refcount` times to begin with. */
    const seedFiles = async (count: number, { holders = ["owner"], refcount = 0 }: { holders?: string[]; refcount?: number } = {}): Promise<string[]> =>
        await run(async (ctx) => {
            const ids: string[] = [];

            for (let index = 0; index < count; index += 1) {
                const id = (await ctx.db.insert("chatFiles", {
                    hash: `h${String(ids.length)}${String(Math.random())}`,
                    lastTouchedAt: 0,
                    mediaType: "image/png",
                    refcount,
                    storageId: `agent-files/${String(Math.random())}`,
                })) as string;

                for (const userId of holders) {
                    await ctx.db.insert("chatFileAccess", { createdAt: 0, fileId: id, userId });
                }

                ids.push(id);
            }

            return ids;
        });

    const seedProject = async (userId: string, fileIds: string[], fields: Record<string, unknown> = {}): Promise<string> =>
        await run(
            async (ctx) =>
                (await ctx.db.insert("projects", {
                    createdAt: 1,
                    isPublic: false,
                    projectType: "workflow",
                    title: "W",
                    userId,
                    workflowContent: graphOf(fileIds),
                    ...fields,
                })) as string,
        );

    const refcountOf = async (fileId: string): Promise<number> =>
        await run(async (ctx) => ((await ctx.db.chatFiles.findFirst({ consistency: "primary", where: { _id: fileId } })) as { refcount: number }).refcount);

    const projectIds = async (): Promise<string[]> =>
        await run(async (ctx) => {
            const { page } = await ctx.db.projects.findMany({ consistency: "primary" });

            return (page as { _id: string }[]).map((project) => project._id);
        });

    /** What each stored graph counts for a file, and what the sweep would do with the file. */
    const expectNeverLow = async (label: string) => {
        await run(async (ctx) => {
            const needed = new Map<string, number>();
            const { page: projects } = await ctx.db.projects.findMany({ consistency: "primary" });

            for (const project of projects as { userId?: string; workflowContent?: unknown }[]) {
                if (!project.userId) {
                    continue;
                }

                const { previous } = await countedWorkflowFileIds(ctx.db, project.userId, project.workflowContent, undefined);

                for (const fileId of previous) {
                    needed.set(fileId, (needed.get(fileId) ?? 0) + 1);
                }
            }

            const { page: files } = await ctx.db.chatFiles.findMany({ consistency: "primary" });

            for (const file of files as { _id: string; lastTouchedAt: number; refcount: number; unreferencedSince?: number }[]) {
                const used = needed.get(file._id) ?? 0;

                expect(file.refcount, `${label}: a file named by ${String(used)} stored graph(s) counts ${String(file.refcount)}`).toBeGreaterThanOrEqual(used);

                if (used > 0) {
                    expect(isUnusedFileDue(file, SWEEP_TIME), `${label}: the sweep would take a file a stored graph names`).toBe(false);
                }
            }
        });
    };

    /**
     * Each write of `operation` in turn, failed before it took effect and after; `check` runs on what is left, then the operation runs again.
     * Returns how many writes it failed in turn.
     */
    const failingEachWrite = async (
        label: string,
        setup: () => Promise<void>,
        operation: () => Promise<unknown>,
        check: (when: string) => Promise<void> = async (when) => await expectNeverLow(when),
    ): Promise<number> => {
        await setup();

        const { writes } = await withFault(globalTables, undefined, operation);

        harness.close();

        expect(writes, `${label} writes something`).toBeGreaterThan(0);

        for (let at = 1; at <= writes; at += 1) {
            for (const when of ["before", "after"] as const) {
                harness = lunoraTest(schema as never);
                await setup();

                const where = `${label}, write ${String(at)} of ${String(writes)} failed ${when}`;
                const { fired } = await withFault(globalTables, { at, when }, operation);

                expect(fired, `${where} was reached`).toBe(true);
                await check(where);

                // What a person or the workflow does next: the same call again.
                await withFault(globalTables, undefined, operation);
                await check(`${where}, then run again`);
                harness.close();
            }
        }

        harness = lunoraTest(schema as never);

        return writes;
    };

    describe("creating a workflow", () => {
        it("never leaves a workflow that names a file nobody counts, whichever write fails", async () => {
            let files: string[] = [];

            const writes = await failingEachWrite(
                "create",
                async () => {
                    files = await seedFiles(3);
                },
                async () => await owner().mutation(createWorkflow as never, { title: "New", workflowContent: graphOf(files) } as never),
            );

            expect(writes).toBeGreaterThan(1);
        });
    });

    describe("copying a workflow from the gallery", () => {
        it("never leaves a copy that names a file nobody counts, whichever write fails", async () => {
            let source = "";

            const writes = await failingEachWrite(
                "gallery copy",
                async () => {
                    const files = await seedFiles(3, { holders: ["author"], refcount: 1 });

                    source = await seedProject("author", files, { isPublic: true });
                },
                async () => await run(async (ctx) => await ctx.runMutation(completeFork, { sourceProjectId: source, userId: "forker", vaultRows: [] })),
            );

            expect(writes).toBeGreaterThan(1);
        });
    });

    describe("deleting a workflow", () => {
        it("never takes a file off that another workflow still names, whichever write fails, and however often it is run", async () => {
            let mine = "";
            let shared: string[] = [];

            const writes = await failingEachWrite(
                "delete",
                async () => {
                    // Two files, each counted by this workflow and by somebody else's copy of it.
                    shared = await seedFiles(2, { holders: ["owner", "other"], refcount: 2 });
                    mine = await seedProject("owner", shared);
                    await seedProject("other", shared);
                },
                async () => await run(async (ctx) => await ctx.runMutation(deleteProject, { projectId: mine })),
            );

            expect(writes).toBeGreaterThan(1);
        });

        it("releases nothing when another delete of the same workflow got there first", async () => {
            const shared = await seedFiles(1, { holders: ["owner", "other"], refcount: 2 });
            const mine = await seedProject("owner", shared);

            await seedProject("other", shared);

            // The other delete read the same row, and it deletes the row and releases between this one's read and its own delete.
            const fired = await withRivalAt(
                REPOSITORIES_READ,
                (database) => {
                    rawPrepare.call(database, 'DELETE FROM "projects" WHERE "id" = ?').run(mine);
                    rawPrepare.call(database, 'UPDATE "chatFiles" SET "refcount" = "refcount" - 1 WHERE "id" = ?').run(shared[0]!);
                },
                async () => await run(async (ctx) => await ctx.runMutation(deleteProject, { projectId: mine })),
            );

            expect(fired).toBe(true);
            expect(await refcountOf(shared[0]!)).toBe(1);
        });
    });

    describe("erasing an account", () => {
        const erase = async () => {
            await run(async (ctx) => await releaseProjectImagesForUser(ctx, "owner"));
            await run(async (ctx) => await eraseProjectsForUser(ctx, "owner"));
        };

        it("never takes a file off that a copy of somebody else still names, whichever write fails and however often it is run", async () => {
            const writes = await failingEachWrite(
                "erasure",
                async () => {
                    const shared = await seedFiles(2, { holders: ["owner", "other"], refcount: 2 });

                    await seedProject("owner", shared);
                    await seedProject("other", shared);
                },
                erase,
            );

            expect(writes).toBeGreaterThan(1);
        });

        it("releases a file once, however often the step is run", async () => {
            const shared = await seedFiles(1, { holders: ["owner", "other"], refcount: 2 });

            await seedProject("owner", shared);
            await seedProject("other", shared);

            for (let round = 0; round < 3; round += 1) {
                await run(async (ctx) => await releaseProjectImagesForUser(ctx, "owner"));
            }

            expect(await refcountOf(shared[0]!)).toBe(1);
            expect(await projectIds()).toHaveLength(2);
        });

        it("releases nothing for a file that a save dropped between the read of the graph and the write that empties it", async () => {
            const [kept] = await seedFiles(1, { refcount: 1 });
            const [dropped] = await seedFiles(1, { holders: ["owner", "other"], refcount: 2 });

            await seedProject("owner", [kept!, dropped!]);
            await seedProject("other", [dropped!]);

            // The save drops `dropped` from the graph and releases it; the step had read the graph before it.
            const fired = await withRivalAt(
                PROJECT_WRITE,
                (database) => {
                    rawPrepare
                        .call(database, 'UPDATE "projects" SET "workflowContent" = ?, "workflowRevision" = 1 WHERE "userId" = ?')
                        .run(JSON.stringify(graphOf([kept!])), "owner");
                    rawPrepare.call(database, 'UPDATE "chatFiles" SET "refcount" = "refcount" - 1 WHERE "id" = ?').run(dropped!);
                },
                async () => await run(async (ctx) => await releaseProjectImagesForUser(ctx, "owner")),
            );

            expect(fired).toBe(true);
            await run(async (ctx) => await releaseProjectImagesForUser(ctx, "owner"));
            expect(await refcountOf(dropped!)).toBe(1);
            await expectNeverLow("a save in the gap");
        });
    });

    describe("what the statements cost for ten files", () => {
        const TEN = 10;

        it("creating a workflow", async () => {
            const files = await seedFiles(TEN);

            await warmGlobalDb(harness);

            const { cost } = await measureDb(
                async () => await owner().mutation(createWorkflow as never, { title: "New", workflowContent: graphOf(files) } as never),
            );

            expect(cost.global).toBe(25);
        });

        it("erasing an account", async () => {
            const files = await seedFiles(TEN, { refcount: 1 });

            await seedProject("owner", files);
            await warmGlobalDb(harness);

            const { cost } = await measureDb(async () => await run(async (ctx) => await releaseProjectImagesForUser(ctx, "owner")));

            expect(cost.global).toBe(26);
        });

        it("deleting a workflow", async () => {
            const files = await seedFiles(TEN, { refcount: 1 });
            const projectId = await seedProject("owner", files);

            await warmGlobalDb(harness);

            const { cost } = await measureDb(async () => await run(async (ctx) => await ctx.runMutation(deleteProject, { projectId })));

            expect(cost.global).toBe(32);
        });
    });
});
