/**
 * Who may change a project's sub-agent role overrides: the rule of `updateProject` and the rule files, its owner only. Instructions
 * written from a sign-in not the owner's own are marked (`instructionsByOthers`), and no client input sets the mark.
 */
import { lunoraTest } from "@lunora/testing";
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { getSubAgentRoles } from "../sub-agents/role-settings";
import { setProjectSubAgentRole } from "./functions";

const OWNER = "user-owner";
const MEMBER = "user-member";
const ORG = "org-1";

const registry = vi.hoisted(() => new Map<string, unknown>());

const session = vi.hoisted(() => {
    return { notOwn: false };
});

vi.mock("../auth/lib/caller-session", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/caller-session")>()),
        callerSessionNotOwn: async () => session.notOwn,
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, userId: context.auth.userId } : null,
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

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "projects_functions", await import("./functions"));
}, 30_000);

beforeEach(() => {
    session.notOwn = false;
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const insert = async (table: string, fields: Record<string, unknown>) => (await harness.run(async (ctx: any) => await ctx.db.insert(table, fields))) as string;
const as = (userId: string) => harness.withIdentity({ userId });
const setRole = async (userId: string, projectId: string) =>
    await as(userId).mutation(setProjectSubAgentRole as never, { config: { model: DEFAULT_CHAT_MODEL }, projectId, role: "review" } as never);
const editable = async (userId: string, projectId: string) =>
    ((await as(userId).query(getSubAgentRoles as never, { projectId } as never)) as { project: { editable: boolean } | null }).project?.editable;

describe("setProjectSubAgentRole", () => {
    it("lets only the owner change a project's roles: never a member, not even on a project nobody owns", async () => {
        await insert("member", { createdAt: 1, organizationId: ORG, role: "member", userId: MEMBER });

        const owned = await insert("projects", { createdAt: 0, organizationId: ORG, title: "owned", userId: OWNER });
        const shared = await insert("projects", { createdAt: 0, organizationId: ORG, title: "shared" });

        await expect(setRole(OWNER, owned)).resolves.toBeNull();
        await expect(setRole(MEMBER, owned)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(setRole(MEMBER, shared)).rejects.toMatchObject({ code: "NOT_FOUND" });

        expect(await editable(OWNER, owned)).toBe(true);
        expect(await editable(MEMBER, owned)).toBe(false);
        expect(await editable(MEMBER, shared)).toBe(false);
    });

    it("marks instructions written from a sign-in not the owner's own, keeps the mark, and takes it from no client", async () => {
        const projectId = await insert("projects", { createdAt: 0, title: "owned", userId: OWNER });
        const save = async (role: "review" | "security", config: Record<string, unknown> | null) =>
            await as(OWNER).mutation(setProjectSubAgentRole as never, { config, projectId, role } as never);
        // The role's own shape stays as it was; the mark is the project's `subAgentRolesByOthers`.
        const stored = async () => {
            const project = (await harness.run(async (ctx: any) => await ctx.db.get("projects", projectId))) as {
                subAgentRoles?: Record<string, unknown>;
                subAgentRolesByOthers?: string[];
            };

            return { byOthers: project.subAgentRolesByOthers, review: project.subAgentRoles?.review };
        };

        await save("review", { instructions: "The owner's.", instructionsByOthers: true });
        expect(await stored()).toStrictEqual({ byOthers: undefined, review: { instructions: "The owner's." } });

        session.notOwn = true;
        await save("review", { instructions: "The owner's.", mode: "always" });
        expect(await stored()).toStrictEqual({ byOthers: undefined, review: { instructions: "The owner's.", mode: "always" } });

        await save("review", { instructions: "Someone else's." });
        await save("security", { instructions: "Also someone else's." });
        expect(await stored()).toStrictEqual({ byOthers: ["review", "security"], review: { instructions: "Someone else's." } });

        session.notOwn = false;
        await save("review", { instructions: "The owner's again?" });
        expect(await stored()).toStrictEqual({ byOthers: ["review", "security"], review: { instructions: "The owner's again?" } });

        await save("review", null);
        expect(await stored()).toStrictEqual({ byOthers: ["security"], review: undefined });

        await save("security", null);
        expect(await stored()).toStrictEqual({ byOthers: undefined, review: undefined });
    });
});
