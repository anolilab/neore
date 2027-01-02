/** `createProject` with the machine and folder a project lives in. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import { MAX_PROJECT_PATH_BYTES } from "./machine-location";
import { createProject, getProject, listPinnedProjects, listProjects } from "./functions";
import { listPinnedProjects as listAgentPinnedProjects, listProjects as listAgentProjects } from "../agent/projects";
import schema from "../schema";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_projects", await import("../agent/projects"));
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const OWNER = "owner";
const STRANGER = "stranger";
const NOT_FOUND = /machine not found/iu;
const BAD_PATH = /absolute path/iu;

let harness: ReturnType<typeof lunoraTest>;

const as = (userId: string) => harness.withIdentity({ userId } as never);

const insertDevice = async (userId: string, fields: Record<string, unknown> = {}) =>
    (await harness.run(async (ctx: any) => await ctx.db.insert("devices", { createdAt: 0, name: "Laptop", platform: "linux", userId, ...fields }))) as string;

const create = async (args: Record<string, unknown>) => (await as(OWNER).mutation(createProject as never, { title: "Project", ...args } as never)) as string;

const stored = async (id: string) => await harness.run(async (ctx: any) => await ctx.db.projects.findFirst({ where: { _id: id } }));

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("createProject machine and folder", () => {
    it("stores the machine and folder of an owned, live device", async () => {
        const machineId = await insertDevice(OWNER);
        const id = await create({ machineId, path: "/Users/me/code/app" });

        expect(await stored(id)).toMatchObject({ machineId, path: "/Users/me/code/app" });
    });

    it("accepts a Windows drive path", async () => {
        const machineId = await insertDevice(OWNER);
        const id = await create({ machineId, path: String.raw`C:\Users\me\app` });

        const row = await stored(id);

        expect(row?.path).toBe(String.raw`C:\Users\me\app`);
    });

    it("refuses another user's device", async () => {
        const machineId = await insertDevice(STRANGER);

        await expect(create({ machineId, path: "/tmp/app" })).rejects.toThrow(NOT_FOUND);
    });

    it("refuses a revoked device", async () => {
        const machineId = await insertDevice(OWNER, { revokedAt: 1 });

        await expect(create({ machineId, path: "/tmp/app" })).rejects.toThrow(NOT_FOUND);
    });

    it("refuses a relative path", async () => {
        const machineId = await insertDevice(OWNER);

        await expect(create({ machineId, path: "code/app" })).rejects.toThrow(BAD_PATH);
    });

    it("refuses a path with a NUL", async () => {
        const machineId = await insertDevice(OWNER);

        await expect(create({ machineId, path: "/tmp/a\u{0}b" })).rejects.toThrow(BAD_PATH);
    });

    it("refuses a path over 1024 bytes, counting bytes and not characters", async () => {
        const machineId = await insertDevice(OWNER);

        await expect(create({ machineId, path: `/${"a".repeat(MAX_PROJECT_PATH_BYTES)}` })).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.path"),
        });
        // 600 characters of 2 bytes each fit the argument cap but not the byte cap.
        await expect(create({ machineId, path: `/${"é".repeat(600)}` })).rejects.toThrow(BAD_PATH);
        expect(await stored(await create({ machineId, path: `/${"a".repeat(MAX_PROJECT_PATH_BYTES - 1)}` }))).toBeTruthy();
    });

    it("requires a path with a machine, and a machine with a path", async () => {
        const machineId = await insertDevice(OWNER);

        await expect(create({ machineId })).rejects.toThrow(BAD_PATH);
        await expect(create({ path: "/tmp/app" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "A folder needs a machine" });
    });

    describe("reads by an organization member", () => {
        const ORG = "org-1";
        const PATH = "/Users/me/code/app";

        // The identity's user row must exist for the list reads, so the ids come from real rows.
        const seed = async () => {
            const insertUser = async (name: string) =>
                (await harness.run(
                    async (ctx: any) => await ctx.db.insert("user", { createdAt: 0, email: `${name}@example.com`, emailVerified: true, name, updatedAt: 0 }),
                )) as string;
            const owner = await insertUser("owner");
            const member = await insertUser("member");
            const machineId = await insertDevice(owner);
            const projectId = (await harness.run(async (ctx: any) => {
                await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "owner", userId: owner });
                await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "member", userId: member });

                return await ctx.db.insert("projects", {
                    createdAt: 0,
                    machineId,
                    organizationId: ORG,
                    path: PATH,
                    pinnedAt: 5,
                    title: "Shared",
                    userId: owner,
                });
            })) as string;

            return { machineId, member, owner, projectId };
        };

        it("shows the owner the machine and folder from getProject", async () => {
            const { machineId, owner, projectId } = await seed();
            const project = (await as(owner).query(getProject as never, { projectId } as never)) as Record<string, unknown>;

            expect(project).toMatchObject({ machineId, path: PATH });
        });

        it("hides the machine and folder from a member who is not the owner", async () => {
            const { member, projectId } = await seed();
            const project = (await as(member).query(getProject as never, { projectId } as never)) as Record<string, unknown>;

            expect(project.title).toBe("Shared");
            expect(project).not.toHaveProperty("machineId");
            expect(project).not.toHaveProperty("path");
        });

        it("hides the files a workflow counted from a member, in a project and in a list, and keeps them for the owner", async () => {
            const { member, owner, projectId } = await seed();

            await harness.run(async (ctx: any) => await ctx.db.patch("projects", projectId, { workflowCountedFiles: ["file-1"] }));

            const seen = (await as(member).query(getProject as never, { projectId } as never)) as Record<string, unknown>;
            const own = (await as(owner).query(getProject as never, { projectId } as never)) as Record<string, unknown>;
            const listed = (await as(member).query(
                listProjects as never,
                { organizationId: ORG, paginationOpts: { cursor: null, numItems: 10 } } as never,
            )) as {
                page: Record<string, unknown>[];
            };

            expect(seen).not.toHaveProperty("workflowCountedFiles");
            expect(listed.page.length).toBeGreaterThan(0);
            expect(listed.page.every((project) => !("workflowCountedFiles" in project))).toBe(true);
            expect(own.workflowCountedFiles).toEqual(["file-1"]);
        });

        it("hides the owner's runner from a member, and keeps it for the owner", async () => {
            const { member, owner, projectId } = await seed();
            const runner = { runnerKind: "host", runnerThreadAt: 7, runnerThreadId: "thread-1" };

            // What a move into the organization leaves on the row (`updateProject` empties only the device, agent and folder).
            await harness.run(
                async (ctx: any) => await ctx.db.patch("projects", projectId, { ...runner, runnerAgentKey: "", runnerDeviceId: "", runnerFolderId: "" }),
            );

            const seen = (await as(member).query(getProject as never, { projectId } as never)) as Record<string, unknown>;
            const own = (await as(owner).query(getProject as never, { projectId } as never)) as Record<string, unknown>;

            for (const key of ["runnerAgentKey", "runnerDeviceId", "runnerFolderId", "runnerKind", "runnerThreadAt", "runnerThreadId"]) {
                expect(seen).not.toHaveProperty(key);
            }

            expect(own).toMatchObject(runner);
        });

        it.each([
            ["projects", listProjects, listPinnedProjects],
            ["agent", listAgentProjects, listAgentPinnedProjects],
        ])("omits them from a member's %s listing and pinned listing, and keeps them for the owner's", async (_name, list, pinnedList) => {
            const { machineId, member, owner } = await seed();
            const paginationOptions = { cursor: null, numItems: 10 };
            const memberPage = (await as(member).query(list as never, { organizationId: ORG, paginationOpts: paginationOptions } as never)) as {
                page: Record<string, unknown>[];
            };
            const memberPinned = (await as(member).query(pinnedList as never, { organizationId: ORG } as never)) as Record<string, unknown>[];
            const ownerPage = (await as(owner).query(list as never, { organizationId: ORG, paginationOpts: paginationOptions } as never)) as {
                page: Record<string, unknown>[];
            };
            const ownerPinned = (await as(owner).query(pinnedList as never, { organizationId: ORG } as never)) as Record<string, unknown>[];

            expect(memberPage.page).toHaveLength(1);
            expect(memberPinned).toHaveLength(1);

            for (const row of [...memberPage.page, ...memberPinned]) {
                expect(row).not.toHaveProperty("machineId");
                expect(row).not.toHaveProperty("path");
            }

            expect(ownerPage.page[0]).toMatchObject({ machineId, path: PATH });
            expect(ownerPinned[0]).toMatchObject({ machineId, path: PATH });
        });
    });

    it("still creates a project without a machine", async () => {
        const id = await create({});
        const row = await stored(id);

        expect(row?.title).toBe("Project");
        expect(row?.machineId).toBeUndefined();
        expect(row?.path).toBeUndefined();
    });
});
