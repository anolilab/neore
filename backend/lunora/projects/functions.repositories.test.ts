/**
 * A project's repositories, one row each: changed by its owner only (a member for an organization project nobody
 * owns), stored normalised, listed with one default.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import schema from "../schema";
import {
    addProjectRepo,
    deleteProject,
    findRepoProject,
    listProjectRepos,
    removeProjectRepo,
    repoForRuleFileImport,
    restampProjectRepositories,
    applyDefaultStamp,
    setDefaultProjectRepo,
    stampDefault,
    underDeleteMarker,
    updateProject,
    updateProjectRepo,
} from "./functions";
import { eraseOrganizationRepositories, sweepOrphanedOrganizationRepositories } from "./gdpr";
import { DEFAULT_COUNTER_URL, DELETION_MARKER_URL, MAX_PROJECT_REPOSITORIES } from "./repositories";
import { listRepoRuleFiles, readRepoRuleFiles } from "./rule-file-repo";

const OWNER = "user-owner";
const STRANGER = "user-stranger";
const MEMBER = "user-member";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

// The caller's active organization, for a test that moves a project between organizations.
const { activeOrganization, sessionFrom } = vi.hoisted(() => {
    const active: { id?: string } = {};

    return {
        activeOrganization: active,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? {
                      activeOrganization: active.id ? { id: active.id } : null,
                      id: context.auth.userId,
                      userId: context.auth.userId,
                  }
                : null,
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

// Runs once just before the add re-reads its project from the primary, inside that mutation: a change made meanwhile.
const { meanwhile } = vi.hoisted(() => {
    return { meanwhile: {} as { run?: (db: any) => Promise<void> } };
});

vi.mock("../lib/rls/scope", async (importOriginal) => {
    const original = await importOriginal<typeof import("../lib/rls/scope")>();

    return {
        ...original,
        systemDb: (context: any) => {
            const db: any = original.systemDb(context);
            const findFirst = async (query: { consistency?: string }) => {
                const run = query.consistency === "primary" ? meanwhile.run : undefined;

                if (run) {
                    delete meanwhile.run;
                    await run(db);
                }

                return await db.projects.findFirst(query);
            };

            return new Proxy(db, { get: (target, key) => (key === "projects" ? { ...target.projects, findFirst } : target[key]) });
        },
    };
});

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

// A connected GitHub account, and a listing whose own walk the redirects of a renamed repository spend.
vi.mock("../connectors/lib/github-token", () => {
    return {
        resolveGithubToken: async () => {
            return { accessToken: "token" };
        },
    };
});

vi.mock("../source-control/repo-rule-files", async (importOriginal) => {
    const original = await importOriginal<typeof import("../source-control/repo-rule-files")>();

    return {
        ...original,
        listRepoRuleFiles: async () => {
            throw new original.FetchBudgetSpent();
        },
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "projects_functions", await import("./functions"));
    registerModule(registry, "source_control_host_connections_internal", await import("../source-control/host-connections-internal"));
    registerModule(registry, "agent_projects", await import("../agent/projects"));
}, 30_000);

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    delete meanwhile.run;
    harness.close();
});

describe("project repositories", () => {
    const projectOf = async (fields: Record<string, unknown>) =>
        (await harness.run(async (ctx: any) => await ctx.db.insert("projects", { createdAt: 0, title: "p", ...fields }))) as string;
    const as = (userId: string) => harness.withIdentity({ userId });
    const add = (userId: string, projectId: string, url: string, defaultBranch?: string) =>
        as(userId).mutation(addProjectRepo as never, { projectId, url, ...(defaultBranch && { defaultBranch }) } as never) as Promise<string>;
    const list = (userId: string, projectId: string) =>
        as(userId).query(listProjectRepos as never, { projectId } as never) as Promise<
            { defaultBranch?: string; id: string; isDefault: boolean; url: string }[]
        >;

    it("adds repositories one at a time, stored normalised, the first as the default", async () => {
        const projectId = await projectOf({ userId: OWNER });

        await add(OWNER, projectId, "acme/web");
        await add(OWNER, projectId, "https://github.com/acme/api", " develop ");

        expect(await list(OWNER, projectId)).toMatchObject([
            { isDefault: true, url: "https://github.com/acme/web.git" },
            { defaultBranch: "develop", isDefault: false, url: "https://github.com/acme/api.git" },
        ]);
    });

    it("lets the owner, and a member only on a project nobody owns, change the list; tells a stranger nothing", async () => {
        const organizationId = "org-1";
        const [owned, shared] = (await harness.run(async (ctx: any) => {
            await ctx.db.insert("member", { createdAt: 1, organizationId, role: "member", userId: MEMBER });

            return [
                await ctx.db.insert("projects", { createdAt: 0, organizationId, title: "owned", userId: OWNER }),
                await ctx.db.insert("projects", { createdAt: 0, organizationId, title: "shared" }),
            ];
        })) as [string, string];
        const repoId = await add(OWNER, owned, "acme/web");

        await expect(add(MEMBER, owned, "acme/api")).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(as(MEMBER).mutation(removeProjectRepo as never, { repoId } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(add(MEMBER, shared, "acme/api")).resolves.toBeTypeOf("string");
        await expect(list(MEMBER, owned)).resolves.toHaveLength(1);
        await expect(list(STRANGER, owned)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(as(STRANGER).mutation(setDefaultProjectRepo as never, { repoId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("refuses a repeated repo and a bad entry, naming the field to correct", async () => {
        const projectId = await projectOf({ userId: OWNER });

        await add(OWNER, projectId, "acme/web");

        await expect(add(OWNER, projectId, "https://github.com/acme/web.git")).rejects.toMatchObject({ data: { field: "url", reason: "duplicate" } });
        await expect(add(OWNER, projectId, "ssh://example.com/x")).rejects.toMatchObject({ data: { field: "url", reason: "invalidUrl" } });
        await expect(add(OWNER, projectId, "acme/api", "--upload-pack=x")).rejects.toMatchObject({ data: { field: "defaultBranch", reason: "invalidBranch" } });
        await expect(list(OWNER, projectId)).resolves.toHaveLength(1);
    });

    it("refuses an add that would pass the cap and takes its row back", async () => {
        const projectId = await projectOf({ userId: OWNER });

        // The rows a concurrent writer already holds, staged directly: the harness runs mutations one after another.
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < MAX_PROJECT_REPOSITORIES; index += 1) {
                await ctx.db.insert("projectRepositories", { createdAt: 0, projectId, url: `https://github.com/acme/r${String(index)}.git` });
            }
        });

        await expect(add(OWNER, projectId, "acme/one-more")).rejects.toMatchObject({ data: { reason: "limit" } });
        await expect(list(OWNER, projectId)).resolves.toHaveLength(MAX_PROJECT_REPOSITORIES);
    });

    it("moves the default with one write, falls back to the first when it is removed, and edits a branch", async () => {
        const projectId = await projectOf({ userId: OWNER });

        await add(OWNER, projectId, "acme/web");
        const api = await add(OWNER, projectId, "acme/api");

        await as(OWNER).mutation(setDefaultProjectRepo as never, { repoId: api } as never);
        const afterPick = await list(OWNER, projectId);

        expect(afterPick.find((repo) => repo.isDefault)?.url).toBe("https://github.com/acme/api.git");

        await expect(as(OWNER).mutation(updateProjectRepo as never, { defaultBranch: "main", repoId: api, revision: 0 } as never)).resolves.toBe(1);
        const afterEdit = await list(OWNER, projectId);

        expect(afterEdit.find((repo) => repo.id === api)?.defaultBranch).toBe("main");

        // A save naming a revision older than the stored one arrived late: refused, the newer branch stays.
        await expect(as(OWNER).mutation(updateProjectRepo as never, { defaultBranch: "old", repoId: api, revision: 0 } as never)).rejects.toMatchObject({
            code: "CONFLICT",
            data: { reason: "stale", revision: 1 },
        });
        const afterStale = await list(OWNER, projectId);

        expect(afterStale.find((repo) => repo.id === api)?.defaultBranch).toBe("main");

        // A blank branch clears it with a field-only patch: the default pick on the row stays.
        await as(OWNER).mutation(updateProjectRepo as never, { defaultBranch: " ", repoId: api, revision: 1 } as never);
        const afterClear = await list(OWNER, projectId);

        expect(afterClear.find((repo) => repo.id === api)).toStrictEqual({
            id: api,
            isDefault: true,
            revision: 2,
            url: "https://github.com/acme/api.git",
        });

        await as(OWNER).mutation(removeProjectRepo as never, { repoId: api } as never);
        expect(await list(OWNER, projectId)).toMatchObject([{ isDefault: true, url: "https://github.com/acme/web.git" }]);
    });

    it("lets a later pick win within the same millisecond", async () => {
        vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });

        try {
            const projectId = await projectOf({ userId: OWNER });
            const web = await add(OWNER, projectId, "acme/web");
            const api = await add(OWNER, projectId, "acme/api");

            await as(OWNER).mutation(setDefaultProjectRepo as never, { repoId: api } as never);
            await as(OWNER).mutation(setDefaultProjectRepo as never, { repoId: web } as never);

            const repos = await list(OWNER, projectId);

            expect(repos.find((repo) => repo.isDefault)?.id).toBe(web);
        } finally {
            vi.useRealTimers();
        }
    });

    it("gives two picks made at once stamps of their own, and keeps the counter out of the list and the cap", async () => {
        const projectId = await projectOf({ userId: OWNER });
        // A full list, staged directly: twenty adds would pass the add rate limit.
        const ids = (await harness.run(async (ctx: any) => {
            const inserted: string[] = [];

            for (let index = 0; index < MAX_PROJECT_REPOSITORIES; index += 1) {
                inserted.push(
                    await ctx.db.insert("projectRepositories", {
                        createdAt: index,
                        projectId,
                        url: `https://github.com/acme/r${String(index)}.git`,
                        userId: OWNER,
                    }),
                );
            }

            return inserted;
        })) as string[];

        // A first pick writes the counter; the next two both read it before either claims a stamp from it.
        await as(OWNER).mutation(setDefaultProjectRepo as never, { repoId: ids[1] } as never);
        await harness.run(async (ctx: any) => {
            const [first, second] = await Promise.all([ctx.db.get("projectRepositories", ids[3]), ctx.db.get("projectRepositories", ids[7])]);

            await Promise.all([stampDefault(ctx, first, { userId: OWNER }), stampDefault(ctx, second, { userId: OWNER })]);
        });

        const rows = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

            return page;
        });
        const stamps = rows.filter((row: { defaultAt?: number; url: string }) => row.url !== DEFAULT_COUNTER_URL && row.defaultAt !== undefined);
        const repos = await list(OWNER, projectId);

        expect(new Set(stamps.map((row: { defaultAt?: number }) => row.defaultAt)).size).toBe(3);
        expect(repos).toHaveLength(MAX_PROJECT_REPOSITORIES);
        expect(repos.filter((repo) => repo.isDefault)).toHaveLength(1);
        await expect(add(OWNER, projectId, "acme/one-too-many")).rejects.toMatchObject({ data: { reason: "limit" } });
    });

    it("refuses to remove, edit or pick the default counter or a delete's marker by id", async () => {
        const projectId = await projectOf({ userId: OWNER });
        const web = await add(OWNER, projectId, "acme/web");

        await as(OWNER).mutation(setDefaultProjectRepo as never, { repoId: web } as never);

        const { counter, marker } = (await harness.run(async (ctx: any) => {
            const found = await ctx.db.projectRepositories.findFirst({ where: { projectId, url: DEFAULT_COUNTER_URL } });
            // A marker past its time: only `editableRepo` stands in the way.
            const written = await ctx.db.insert("projectRepositories", { createdAt: 0, deletingAt: 0, projectId, url: DELETION_MARKER_URL, userId: OWNER });

            return { counter: found._id, marker: written };
        })) as { counter: string; marker: string };

        for (const repoId of [counter, marker]) {
            await expect(as(OWNER).mutation(removeProjectRepo as never, { repoId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
            await expect(as(OWNER).mutation(setDefaultProjectRepo as never, { repoId } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
            await expect(as(OWNER).mutation(updateProjectRepo as never, { defaultBranch: "main", repoId, revision: 0 } as never)).rejects.toMatchObject({
                code: "NOT_FOUND",
            });
        }
    });

    it("refuses a default pick while the project is being deleted, and writes no counter", async () => {
        // One clock for the marker's stamp and the mutation's expiry check.
        vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });

        try {
            const projectId = await projectOf({ userId: OWNER });
            const web = await add(OWNER, projectId, "acme/web");

            // A delete in progress has written its marker.
            await harness.run(async (ctx: any) => {
                await ctx.db.insert("projectRepositories", { createdAt: 0, deletingAt: Date.now(), projectId, url: DELETION_MARKER_URL, userId: OWNER });
            });

            await expect(as(OWNER).mutation(setDefaultProjectRepo as never, { repoId: web } as never)).rejects.toMatchObject({ code: "NOT_FOUND" });

            const counters = await harness.run(async (ctx: any) => {
                const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId, url: DEFAULT_COUNTER_URL } });

                return page;
            });

            expect(counters).toStrictEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("settles two first picks at once on the counter's unique URL, each with a stamp of its own", async () => {
        const projectId = await projectOf({ userId: OWNER });
        const ids = (await harness.run(async (ctx: any) => [
            await ctx.db.insert("projectRepositories", { createdAt: 0, projectId, url: "https://github.com/acme/a.git", userId: OWNER }),
            await ctx.db.insert("projectRepositories", { createdAt: 1, projectId, url: "https://github.com/acme/b.git", userId: OWNER }),
        ])) as string[];

        // Neither pick finds a counter: both try to insert it.
        await harness.run(async (ctx: any) => {
            const [first, second] = await Promise.all(ids.map(async (id) => await ctx.db.get("projectRepositories", id)));

            await Promise.all([stampDefault(ctx, first, { userId: OWNER }), stampDefault(ctx, second, { userId: OWNER })]);
        });

        const rows = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

            return page;
        });

        expect(rows.filter((row: { url: string }) => row.url === DEFAULT_COUNTER_URL)).toHaveLength(1);
        expect(new Set(rows.filter((row: { url: string }) => row.url !== DEFAULT_COUNTER_URL).map((row: { defaultAt?: number }) => row.defaultAt)).size).toBe(
            2,
        );
    });

    it("refuses a stamp that keeps losing to picks landing between its read and its write", async () => {
        // Each read finds a lower stamp, and each write finds that another pick changed it meanwhile.
        const losing = {
            db: {
                patchIf: async () => {
                    return { applied: false, doc: { defaultAt: 1 } };
                },
                projectRepositories: {
                    findFirst: async () => {
                        return { defaultAt: 1 };
                    },
                },
            },
        };

        await expect(applyDefaultStamp(losing as never, "r1" as never, 5)).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("never lowers a row's stamp with an older claim, and reports a row removed meanwhile", async () => {
        const projectId = await projectOf({ userId: OWNER });

        await harness.run(async (ctx: any) => {
            const picked = await ctx.db.insert("projectRepositories", {
                createdAt: 0,
                defaultAt: 10,
                projectId,
                url: "https://github.com/acme/a.git",
                userId: OWNER,
            });
            const removed = await ctx.db.insert("projectRepositories", { createdAt: 1, projectId, url: "https://github.com/acme/b.git", userId: OWNER });

            await ctx.db.delete("projectRepositories", removed);

            await expect(applyDefaultStamp(ctx, picked, 5)).resolves.toBe(true);
            const row = await ctx.db.get("projectRepositories", picked);

            expect(row.defaultAt).toBe(10);
            await expect(applyDefaultStamp(ctx, removed, 11)).resolves.toBe(false);
        });
    });

    it("finds the caller's project that lists a repository, past 60 other accounts listing it, and nobody else's", async () => {
        // Other accounts' rows, staged as `addProjectRepo` writes them, created before the caller's.
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 60; index += 1) {
                const userId = `user-other-${String(index)}`;
                const other = await ctx.db.insert("projects", { createdAt: 0, title: "other", userId });

                await ctx.db.insert("projectRepositories", { createdAt: 0, projectId: other, url: "https://github.com/acme/web.git", userId });
            }
        });

        const projectId = await projectOf({ title: "Web", userId: OWNER });

        await add(OWNER, projectId, "acme/web");

        const find = (userId: string, url: string) => as(userId).query(findRepoProject as never, { url } as never);

        await expect(find(OWNER, "https://github.com/acme/web")).resolves.toStrictEqual({ projectId, title: "Web" });
        await expect(find(STRANGER, "acme/web")).resolves.toBeNull();
        await expect(find(OWNER, "not a repo")).resolves.toBeNull();
    });

    it("finds a project on another host by its address, its page or a remote", async () => {
        const projectId = await projectOf({ title: "Shop", userId: OWNER });

        await add(OWNER, projectId, "https://gitlab.com/group/sub/shop");

        for (const url of ["gitlab.com/group/sub/shop", "https://gitlab.com/group/sub/shop.git", "git@gitlab.com:group/sub/shop.git"]) {
            await expect(as(OWNER).query(findRepoProject as never, { url } as never)).resolves.toStrictEqual({ projectId, title: "Shop" });
        }

        // The same path on the connector's host is another repository.
        await expect(as(OWNER).query(findRepoProject as never, { url: "sub/shop" } as never)).resolves.toBeNull();
    });

    it("opens a new chat only in a project it can be filed in, the caller's own first, whatever the case of the address", async () => {
        // A colleague's project of their organization, older than the caller's own.
        const theirs = await projectOf({ organizationId: "org-b", title: "Theirs", userId: OWNER });

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("member", { createdAt: 1, organizationId: "org-b", role: "member", userId: MEMBER });
            await ctx.db.insert("projectRepositories", {
                createdAt: 0,
                organizationId: "org-b",
                projectId: theirs,
                url: "https://github.com/acme/web.git",
                userId: OWNER,
            });
        });

        const find = (url: string) => as(MEMBER).query(findRepoProject as never, { forNewChat: true, url } as never);

        await expect(find("acme/web")).resolves.toBeNull();

        const projectId = await projectOf({ title: "Mine", userId: MEMBER });

        await add(MEMBER, projectId, "https://github.com/Acme/Web");
        await expect(find("acme/web")).resolves.toStrictEqual({ projectId, title: "Mine" });
    });

    it("finds a project in an organization the caller belongs to that is not the active one, and never in another", async () => {
        const projectId = await projectOf({ organizationId: "org-b", title: "Shared" });

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("member", { createdAt: 1, organizationId: "org-b", role: "member", userId: MEMBER });
            await ctx.db.insert("projectRepositories", { createdAt: 0, organizationId: "org-b", projectId, url: "https://github.com/acme/shared.git" });
        });

        const find = (userId: string) => as(userId).query(findRepoProject as never, { url: "acme/shared" } as never);

        // No active organization in the session: org-b is found through the caller's membership alone.
        await expect(find(MEMBER)).resolves.toStrictEqual({ projectId, title: "Shared" });
        await expect(find(STRANGER)).resolves.toBeNull();
    });

    it("finds a project in an organization past the caller's first 90 memberships", async () => {
        const projectId = await projectOf({ organizationId: "org-94", title: "Far" });

        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 95; index += 1) {
                await ctx.db.insert("member", { createdAt: index, organizationId: `org-${String(index)}`, role: "member", userId: MEMBER });
            }

            await ctx.db.insert("projectRepositories", { createdAt: 0, organizationId: "org-94", projectId, url: "https://github.com/acme/far.git" });
        });

        await expect(as(MEMBER).query(findRepoProject as never, { url: "acme/far" } as never)).resolves.toStrictEqual({ projectId, title: "Far" });
    });

    it("leaves no row from an add that races a project delete", async () => {
        const projectId = await projectOf({ userId: OWNER });
        const rows = async () =>
            await harness.run(async (ctx: any) => {
                const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

                return page;
            });

        // A delete in progress has written its marker: the add refuses and writes nothing.
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("projectRepositories", { createdAt: 0, deletingAt: Date.now(), projectId, url: "", userId: OWNER });
        });
        await expect(add(OWNER, projectId, "acme/web")).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await rows()).toHaveLength(1);

        // An add whose row landed before the marker: the delete erases it, and its own marker.
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("projectRepositories", { createdAt: 0, projectId, url: "https://github.com/acme/api.git", userId: OWNER });
        });
        await as(OWNER).mutation(deleteProject as never, { projectId } as never);
        expect(await rows()).toStrictEqual([]);
    });

    it("takes a failed delete's marker back, so the project takes repositories again at once", async () => {
        const projectId = await projectOf({ userId: OWNER });

        // The delete itself fails after its marker is written (a failed check, a thread move, a transient error).
        await harness.run(async (ctx: any) => {
            await expect(
                underDeleteMarker(ctx, projectId as never, { userId: OWNER }, async () => {
                    throw new Error("delete failed");
                }),
            ).rejects.toThrow("delete failed");
        });

        await expect(add(OWNER, projectId, "acme/web")).resolves.toBeTypeOf("string");
    });

    it("refuses an add when the project moved to an organization the member is not in, and keeps no row", async () => {
        const projectId = await projectOf({ organizationId: "org-1" });

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("member", { createdAt: 1, organizationId: "org-1", role: "member", userId: MEMBER });
        });
        // The move lands after the member's access was checked, before the add checks its row.
        meanwhile.run = async (db) => {
            await db.patch("projects", projectId, { organizationId: "org-2" });
        };

        await expect(add(MEMBER, projectId, "acme/web")).rejects.toMatchObject({ code: "NOT_FOUND" });

        const rows = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

            return page;
        });

        expect(rows).toStrictEqual([]);
    });

    it("keeps an owner's add that races a move, stamped with the organization the project moved to", async () => {
        const projectId = await projectOf({ organizationId: "org-1", userId: OWNER });

        meanwhile.run = async (db) => {
            await db.patch("projects", projectId, { organizationId: "org-2" });
        };

        await add(OWNER, projectId, "acme/web");

        const rows = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

            return page;
        });

        expect(rows.map((row: { organizationId?: string }) => row.organizationId)).toStrictEqual(["org-2"]);
    });

    it("keeps the marker a later delete renewed in the same millisecond when the earlier delete fails", async () => {
        const projectId = await projectOf({ userId: OWNER });

        // One mutation context, so both deletes stamp at the same `now`: the second renews while the first still runs.
        await harness.run(async (ctx: any) => {
            await expect(
                underDeleteMarker(ctx, projectId as never, { userId: OWNER }, async () => {
                    await underDeleteMarker(ctx, projectId as never, { userId: OWNER }, async () => undefined);

                    throw new Error("first delete failed");
                }),
            ).rejects.toThrow("first delete failed");
        });

        const markers = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId, url: DELETION_MARKER_URL } });

            return page;
        });

        expect(markers).toHaveLength(1);
    });

    it("stamps the rows with the organization a project ends in when two moves land out of order", async () => {
        const projectId = await projectOf({ organizationId: "org-1", userId: OWNER });

        await add(OWNER, projectId, "acme/web");
        // A later move to org-3 lands after this move's project write, before its rows are stamped.
        meanwhile.run = async (db) => {
            await db.patch("projects", projectId, { organizationId: "org-3" });
        };
        activeOrganization.id = "org-2";

        try {
            await as(OWNER).mutation(updateProject as never, { patch: { organizationId: "org-2" }, projectId } as never);
        } finally {
            delete activeOrganization.id;
        }

        const rows = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

            return page;
        });

        expect(rows.map((row: { organizationId?: string }) => row.organizationId)).toStrictEqual(["org-3"]);
    });

    it("re-stamps rows a move left unsettled when its queued retry runs", async () => {
        const projectId = await projectOf({ organizationId: "org-2" });

        // Rows still on the organization a move left: the passes ran out while moves kept landing.
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("projectRepositories", { createdAt: 0, organizationId: "org-1", projectId, url: "https://github.com/acme/web.git" });
        });
        await harness.run(async (ctx: any) => await ctx.runMutation(restampProjectRepositories, { projectId, retry: 1 }));

        const rows = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

            return page;
        });

        expect(rows.map((row: { organizationId?: string }) => row.organizationId)).toStrictEqual(["org-2"]);
    });

    it("moves a project's repositories with it when the project changes organization", async () => {
        const projectId = await projectOf({ organizationId: "org-1", userId: OWNER });

        await add(OWNER, projectId, "acme/web");
        activeOrganization.id = "org-2";

        try {
            await as(OWNER).mutation(updateProject as never, { patch: { organizationId: "org-2" }, projectId } as never);
        } finally {
            delete activeOrganization.id;
        }

        const rows = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

            return page;
        });

        expect(rows.map((row: { organizationId?: string }) => row.organizationId)).toStrictEqual(["org-2"]);
    });

    it("erases a deleted organization's repository rows, but not those of a project someone in it owns", async () => {
        const urlsLeft = async () =>
            await harness.run(async (ctx: any) => {
                const { page } = await ctx.db.projectRepositories.findMany({});

                return page.map((row: { url: string }) => row.url).toSorted((left: string, right: string) => left.localeCompare(right));
            });
        const organizationId = (await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("organization", { createdAt: 1, name: "Acme", slug: "acme" });
            const projects = [
                await ctx.db.insert("projects", { createdAt: 0, organizationId: id, title: "shared" }),
                await ctx.db.insert("projects", { createdAt: 0, organizationId: id, title: "owned", userId: OWNER }),
            ];

            await ctx.db.insert("projectRepositories", { createdAt: 0, organizationId: id, projectId: projects[0], url: "https://github.com/acme/shared.git" });
            await ctx.db.insert("projectRepositories", {
                createdAt: 0,
                organizationId: id,
                projectId: projects[1],
                url: "https://github.com/acme/owned.git",
                userId: OWNER,
            });

            return id;
        })) as string;

        // The daily sweep leaves an organization that still exists alone.
        await harness.run(async (ctx: any) => await ctx.runMutation(sweepOrphanedOrganizationRepositories, {}));
        expect(await urlsLeft()).toHaveLength(2);

        // Deleting it: the job queued from the delete route, and the sweep behind it, erase only the ownerless rows.
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("organization", organizationId);
        });
        await harness.run(async (ctx: any) => await ctx.runMutation(eraseOrganizationRepositories, { organizationId }));
        expect(await urlsLeft()).toStrictEqual(["https://github.com/acme/owned.git"]);
    });

    it("keeps a moved project's repositories when the organization it left is deleted, and re-stamps them", async () => {
        // The move committed the project to org-b, but re-stamping its row failed: the row still names org-a.
        const projectId = await projectOf({ organizationId: "org-b" });

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("projectRepositories", { createdAt: 0, organizationId: "org-a", projectId, url: "https://github.com/acme/web.git" });
        });

        await harness.run(async (ctx: any) => await ctx.runMutation(eraseOrganizationRepositories, { organizationId: "org-a" }));

        const rows = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

            return page;
        });

        expect(rows.map((row: { organizationId?: string }) => row.organizationId)).toStrictEqual(["org-b"]);
    });

    it("re-stamps in the daily sweep the rows of a project that moved, whether someone owns it or not", async () => {
        const { owned, shared } = (await harness.run(async (ctx: any) => {
            // The organization the rows still name exists: nothing to erase, only a stale copy to repair.
            const left = await ctx.db.insert("organization", { createdAt: 1, name: "Left", slug: "left" });
            const ownedProject = await ctx.db.insert("projects", { createdAt: 0, organizationId: "org-new", title: "owned", userId: OWNER });
            const sharedProject = await ctx.db.insert("projects", { createdAt: 0, organizationId: "org-new", title: "shared" });

            await ctx.db.insert("projectRepositories", {
                createdAt: 0,
                organizationId: left,
                projectId: ownedProject,
                url: "https://github.com/acme/o.git",
                userId: OWNER,
            });
            await ctx.db.insert("projectRepositories", { createdAt: 0, organizationId: left, projectId: sharedProject, url: "https://github.com/acme/s.git" });

            return { owned: ownedProject, shared: sharedProject };
        })) as { owned: string; shared: string };

        await harness.run(async (ctx: any) => await ctx.runMutation(sweepOrphanedOrganizationRepositories, {}));

        const stamped = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId: { in: [owned, shared] } } });

            return page.map((row: { organizationId?: string }) => row.organizationId);
        });

        expect(stamped).toStrictEqual(["org-new", "org-new"]);
    });

    it("sweeps an organization's leftover repository rows once the organization is gone", async () => {
        const projectId = await harness.run(async (ctx: any) => {
            const organizationId = await ctx.db.insert("organization", { createdAt: 1, name: "Gone", slug: "gone" });
            const id = await ctx.db.insert("projects", { createdAt: 0, organizationId, title: "shared" });

            await ctx.db.insert("projectRepositories", { createdAt: 0, organizationId, projectId: id, url: "https://github.com/gone/r.git" });
            // A delete's marker a failed final erase left behind, stamped with the organization like the rows.
            await ctx.db.insert("projectRepositories", { createdAt: 0, deletingAt: 0, organizationId, projectId: id, url: "" });
            await ctx.db.delete("organization", organizationId);

            return id;
        });

        await harness.run(async (ctx: any) => await ctx.runMutation(sweepOrphanedOrganizationRepositories, {}));

        const left = await harness.run(async (ctx: any) => {
            const { page } = await ctx.db.projectRepositories.findMany({ where: { projectId } });

            return page;
        });

        expect(left).toStrictEqual([]);
    });

    it("deletes a project that lists repositories: the delete succeeds and takes every row, its marker included", async () => {
        const projectId = await projectOf({ userId: OWNER });

        await add(OWNER, projectId, "acme/web");
        await add(OWNER, projectId, "acme/api");
        await expect(as(OWNER).mutation(deleteProject as never, { projectId } as never)).resolves.toStrictEqual({ success: true });

        const project = await harness.run(async (ctx: any) => await ctx.db.projects.findFirst({ where: { _id: projectId } }));

        expect(project).toBeNull();

        const left = await harness.run(async (ctx: any) => await ctx.db.projectRepositories.findMany({ where: { projectId } }));

        expect(left.page).toStrictEqual([]);
    });
});

describe("a repository for a rule-file import", () => {
    const forImport = (userId: string, projectId: string, repoId: string) =>
        harness.run(async (ctx: any) => await ctx.runQuery(repoForRuleFileImport as never, { projectId, repoId, userId }));

    it("answers only whoever may save the project's rule files, and only for that project's own repository", async () => {
        const organizationId = "org-1";
        const [owned, other] = (await harness.run(async (ctx: any) => {
            await ctx.db.insert("member", { createdAt: 1, organizationId, role: "member", userId: MEMBER });

            return [
                await ctx.db.insert("projects", { createdAt: 0, organizationId, title: "owned", userId: OWNER }),
                await ctx.db.insert("projects", { createdAt: 0, title: "other", userId: OWNER }),
            ];
        })) as [string, string];
        const repoId = (await harness
            .withIdentity({ userId: OWNER })
            .mutation(addProjectRepo as never, { defaultBranch: "develop", projectId: owned, url: "acme/web" } as never)) as string;

        await expect(forImport(OWNER, owned, repoId)).resolves.toStrictEqual({ defaultBranch: "develop", url: "https://github.com/acme/web.git" });
        // A member reads the project but may not save its rule files; a stranger cannot read it.
        await expect(forImport(MEMBER, owned, repoId)).resolves.toBeNull();
        await expect(forImport(STRANGER, owned, repoId)).resolves.toBeNull();
        // Another project of the same owner does not reach this one's repository.
        await expect(forImport(OWNER, other, repoId)).resolves.toBeNull();
    });

    it("imports through the actions only for the owner, only instruction files, and only from a host that can be read", async () => {
        const organizationId = "org-1";
        const projectId = (await harness.run(async (ctx: any) => {
            await ctx.db.insert("member", { createdAt: 1, organizationId, role: "member", userId: MEMBER });

            return await ctx.db.insert("projects", { createdAt: 0, organizationId, title: "owned", userId: OWNER });
        })) as string;
        const add = (url: string) => harness.withIdentity({ userId: OWNER }).mutation(addProjectRepo as never, { projectId, url } as never) as Promise<string>;
        const elsewhere = await add("https://codeberg.org/acme/web");
        const onServer = await add("https://git.example.com/acme/web");
        const onGithub = await add("acme/web");
        const list = (userId: string, repoId: string) => harness.withIdentity({ userId }).action(listRepoRuleFiles as never, { projectId, repoId } as never);

        await expect(list(MEMBER, onGithub)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(list(OWNER, elsewhere)).resolves.toStrictEqual({ status: "unsupported_host" });
        await expect(list(OWNER, onServer)).resolves.toStrictEqual({ status: "not_connected" });
        // A walk its host requests ran out for is told apart from the host's error: a retry meets the same redirects.
        await expect(list(OWNER, onGithub)).resolves.toStrictEqual({ status: "budget_spent" });
        await expect(
            harness
                .withIdentity({ userId: OWNER })
                .action(readRepoRuleFiles as never, { commit: "a".repeat(40), files: [{ path: "src/index.ts" }], projectId, repoId: onGithub } as never),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        // A branch name in place of the listing's commit: the read would take whatever the branch holds now.
        await expect(
            harness
                .withIdentity({ userId: OWNER })
                .action(readRepoRuleFiles as never, { commit: "main", files: [{ path: "AGENTS.md" }], projectId, repoId: onGithub } as never),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
});
