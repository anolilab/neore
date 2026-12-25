/** The pinned projects of an organization, however many projects it holds. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { listPinnedProjects } from "./projects";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_projects", await import("./projects"));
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

const ORG = "org-1";
const OTHERS = 210;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("listPinnedProjects of an organization", () => {
    it("lists a pinned project created after more than 200 unpinned ones", async () => {
        const { member, pinned } = await harness.run(async (ctx: any) => {
            const insertUser = async (name: string) =>
                (await ctx.db.insert("user", { createdAt: 0, email: `${name}@example.com`, emailVerified: true, name, updatedAt: 0 })) as string;
            const owner = await insertUser("owner");
            const person = await insertUser("member");

            await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "owner", userId: owner });
            await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "member", userId: person });

            for (let index = 0; index < OTHERS; index += 1) {
                await ctx.db.insert("projects", { createdAt: index, organizationId: ORG, title: `Plain ${String(index)}`, userId: owner });
            }

            const id = await ctx.db.insert("projects", { createdAt: OTHERS, organizationId: ORG, pinnedAt: 5, title: "Pinned", userId: owner });

            return { member: person, pinned: id as string };
        });

        const rows = (await harness.withIdentity({ userId: member } as never).query(listPinnedProjects as never, { organizationId: ORG } as never)) as {
            _id: string;
        }[];

        expect(rows.map((row) => row._id)).toEqual([pinned]);
    });
});
