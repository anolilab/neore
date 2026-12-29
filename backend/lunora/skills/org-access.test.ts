/**
 * The access level of an organization skill through the procedures and the row-level policy: who sets it, what a member at each
 * level writes, and what the sharing history records.
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authMutation } from "../lib/crpc";
import schema from "../schema";
import { createSkill, deleteSkill, setSkillOrgAccess, updateSkill } from "./functions";

const { history, impersonation, organizations, race, sessionFrom } = vi.hoisted(() => {
    const memberOf = new Map<string, { id: string; role: string }>();
    const acting: { by: string | undefined } = { by: undefined };
    const concurrent: { write: ((ctx: any) => Promise<unknown>) | undefined } = { write: undefined };

    return {
        history: { fails: false },
        impersonation: acting,
        organizations: memberOf,
        race: concurrent,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: memberOf.get(userId) ?? null, id: userId, impersonatedBy: acting.by, isAdmin: false, plan: "premium", userId }
                : null;
        },
    };
});

// The test identities carry no sign-in to place: an admin acting as the person is the one session that is not their own here.
vi.mock("../auth/lib/caller-session", async (importOriginal) => {
    return { ...(await importOriginal<Record<string, unknown>>()), callerSessionNotOwn: async () => impersonation.by !== undefined };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../sharing-history/record", async (importOriginal) => {
    const original = await importOriginal<typeof import("../sharing-history/record")>();

    return {
        ...original,
        recordSharingEventAfterWrite: async (
            ctx: Parameters<typeof original.recordSharingEvent>[0],
            input: Parameters<typeof original.recordSharingEvent>[1],
        ) => {
            // A time the column refuses, so the real insert fails.
            const failing = { ...ctx, now: "not a time" } as never;

            await original.recordSharingEventAfterWrite(history.fails ? failing : ctx, input);
        },
    };
});

vi.mock("./validators", async (importOriginal) => {
    const original = await importOriginal<typeof import("./validators")>();

    return {
        ...original,
        ensureSlugUnique: async (...args: Parameters<typeof original.ensureSlugUnique>) => {
            await race.write?.(args[0]);

            return await original.ensureSlugUnique(...args);
        },
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const NOW = 1_900_000_000_000;
const OWNER = "user-owner";
const ADMIN = "user-admin";
const MEMBER = "user-member";
const OUTSIDER = "user-outsider";
const ORG = "org-1";

/** A procedure that forgot its check: what is left is the table's policy. */
const leakyRewrite = authMutation
    .input({ fields: v.any(), id: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await ctx.db.patch("skills", args.id as never, args.fields as never);

        return null;
    });

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body as never);
const as = (userId: string) => harness.withIdentity({ userId } as never);
const call = async (userId: string, procedure: unknown, args: Record<string, unknown>): Promise<any> => {
    vi.setSystemTime(Date.now() + 1000);

    return await as(userId).mutation(procedure as never, args as never);
};

const skill = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("skills", {
                config: { additionalTools: ["webSearch"] },
                createdAt: NOW,
                currentVersion: 1,
                description: "d",
                instructions: "v1",
                name: "Skill",
                organizationId: ORG,
                slug: "skill",
                source: { type: "editor" },
                userId: OWNER,
                visibility: "organization",
                ...fields,
            }),
    );

const stored = async (skillId: string): Promise<any> => await run(async (ctx) => await ctx.db.get("skills", skillId));
/** Every event, in the order written: the clock is held, so each call moves it on. */
const events = async (): Promise<any[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db.sharingEvents.findMany({ orderBy: [{ at: "asc" }] });

        return page;
    });
const kinds = async (): Promise<string[]> => {
    const written = await events();

    return written.map((event) => event.kind);
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    impersonation.by = undefined;
    race.write = undefined;
    history.fails = false;
    organizations.clear();
    organizations.set(OWNER, { id: ORG, role: "member" });
    organizations.set(ADMIN, { id: ORG, role: "admin" });
    organizations.set(MEMBER, { id: ORG, role: "member" });
    organizations.set(OUTSIDER, { id: "org-2", role: "owner" });
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("setting the level", () => {
    it("is the owner's alone, records the change once, and `none` clears it", async () => {
        const skillId = await skill();

        for (const userId of [ADMIN, MEMBER]) {
            await expect(call(userId, setSkillOrgAccess, { access: "edit", skillId })).rejects.toThrow("Only the owner");
        }

        await expect(call(OUTSIDER, setSkillOrgAccess, { access: "edit", skillId })).rejects.toThrow("Skill not found");

        await call(OWNER, setSkillOrgAccess, { access: "edit", skillId });
        await call(OWNER, setSkillOrgAccess, { access: "edit", skillId });
        await call(OWNER, setSkillOrgAccess, { access: "none", skillId });

        expect(await stored(skillId)).toMatchObject({ orgAccess: "none" });
        const written = await events();

        expect(written.map(({ kind, levelFrom, levelTo, organizationId }) => [kind, levelFrom, levelTo, organizationId])).toStrictEqual([
            ["skill.access_changed", "none", "edit", ORG],
            ["skill.access_changed", "edit", "none", ORG],
        ]);
    });

    it("is refused for a private skill, a skill a plugin manages, and an administrator acting as the owner", async () => {
        const personal = await skill({ slug: "personal", visibility: "private" });
        const plugin = await skill({ pluginInstallId: "install-1", slug: "plugin", source: { type: "plugin", version: "1" } });
        const shared = await skill();

        await expect(call(OWNER, setSkillOrgAccess, { access: "edit", skillId: personal })).rejects.toThrow("shared with an organization");
        await expect(call(OWNER, setSkillOrgAccess, { access: "edit", skillId: plugin })).rejects.toThrow("installed by a plugin");

        impersonation.by = "user-support";

        await expect(call(OWNER, setSkillOrgAccess, { access: "edit", skillId: shared })).rejects.toThrow("impersonating");
        expect(await events()).toStrictEqual([]);
    });
});

describe("editing", () => {
    it.each([undefined, "none", "view"] as const)("a member does not edit at level %s, at the procedure or at the policy", async (orgAccess) => {
        const skillId = await skill(orgAccess === undefined ? {} : { orgAccess });

        await expect(call(MEMBER, updateSkill, { instructions: "mine", skillId })).rejects.toThrow("Not authorized");
        await expect(call(MEMBER, leakyRewrite, { fields: { instructions: "mine" }, id: skillId })).rejects.toThrow("denied by policy");
        expect(await stored(skillId)).toMatchObject({ instructions: "v1" });
    });

    it("a member edits at level edit, the version moves and the owner can see it was someone else", async () => {
        const skillId = await skill({ orgAccess: "edit" });

        await call(MEMBER, updateSkill, { instructions: "v2", skillId });

        expect(await stored(skillId)).toMatchObject({ currentVersion: 2, instructions: "v2" });
        expect(await events()).toMatchObject([{ actorId: MEMBER, kind: "skill.edited_by_other", organizationId: ORG, ownerId: OWNER }]);
    });

    it("marks the skill as holding another's words once anyone but the owner writes it, a description alone too, and never for the owner", async () => {
        const skillId = await skill({ orgAccess: "edit" });

        await call(OWNER, updateSkill, { instructions: "v2", skillId });
        expect(await stored(skillId)).not.toHaveProperty("othersWroteAt");

        await call(MEMBER, updateSkill, { description: "Their words.", skillId });
        expect(await stored(skillId)).toMatchObject({ othersWroteAt: expect.any(Number) });

        // An admin at no level too.
        const other = await skill();

        await call(ADMIN, updateSkill, { name: "Renamed", skillId: other });
        expect(await stored(other)).toMatchObject({ othersWroteAt: expect.any(Number) });

        // An admin acting as the owner writes as the owner, and still not the owner's words.
        const acted = await skill();

        impersonation.by = "platform-admin";
        await call(OWNER, updateSkill, { instructions: "An admin's words.", skillId: acted });

        const createdByAdmin = await call(OWNER, createSkill, {
            description: "d",
            instructions: "An admin's words.",
            name: "Made",
            slug: "made-by-admin",
            source: { type: "editor" },
        });

        impersonation.by = undefined;

        const createdByOwner = await call(OWNER, createSkill, {
            description: "d",
            instructions: "Mine.",
            name: "Mine",
            slug: "mine",
            source: { type: "editor" },
        });

        expect(await stored(acted)).toMatchObject({ othersWroteAt: expect.any(Number) });
        expect(await stored(createdByAdmin)).toMatchObject({ othersWroteAt: expect.any(Number) });
        expect(await stored(createdByOwner)).not.toHaveProperty("othersWroteAt");
    });

    it("neither another organization's owner nor a level change by a member gets through", async () => {
        const skillId = await skill({ orgAccess: "edit" });

        // Another organization's member does not even read it.
        await expect(call(OUTSIDER, updateSkill, { instructions: "x", skillId })).rejects.toThrow("Skill not found");
        await expect(call(OUTSIDER, leakyRewrite, { fields: { instructions: "x" }, id: skillId })).rejects.toThrow("denied by policy");
        // The policy is taken on the row before AND after: a member moves neither the level nor the sharing.
        await expect(call(MEMBER, leakyRewrite, { fields: { orgAccess: "view" }, id: skillId })).rejects.toThrow("denied by policy");
        await expect(call(MEMBER, leakyRewrite, { fields: { visibility: "private" }, id: skillId })).rejects.toThrow("denied by policy");
        await expect(call(MEMBER, updateSkill, { skillId, visibility: "public" })).rejects.toThrow("Only the owner");
    });

    it("keeps the tool set the owner's at level edit, for a member and an admin alike", async () => {
        const skillId = await skill({ orgAccess: "edit" });
        const widened = { additionalTools: ["webSearch", "codeExecution"] };

        for (const userId of [MEMBER, ADMIN]) {
            await expect(call(userId, updateSkill, { config: widened, skillId })).rejects.toThrow("which tools");
            await expect(call(userId, updateSkill, { config: {}, skillId })).rejects.toThrow("which tools");
        }

        await expect(call(MEMBER, updateSkill, { config: { additionalTools: ["webSearch"], searchMode: "chat" }, skillId })).rejects.toThrow("which tools");

        // The same tools sent back with another setting are no change to them.
        await call(MEMBER, updateSkill, { config: { additionalTools: ["webSearch"], voice: "en" }, skillId });
        await call(OWNER, updateSkill, { config: widened, skillId });

        expect(await stored(skillId)).toHaveProperty("config", widened);
    });

    it("leaves an admin at no level as before, tools included", async () => {
        const skillId = await skill();

        await call(ADMIN, updateSkill, { config: {}, skillId });

        expect(await stored(skillId)).toHaveProperty("config", {});
    });

    it("records nothing for a save that changes nothing, or for the owner's own edit", async () => {
        const skillId = await skill({ config: { preferredModel: "m", voice: "en" }, orgAccess: "edit" });

        await call(MEMBER, updateSkill, { instructions: "v1", name: "Skill", skillId });
        // The same values as another writer would send them: other key order, empty lists for none.
        await call(MEMBER, updateSkill, { config: JSON.parse('{"voice":"en","preferredModel":"m"}'), skillId, tags: [], variables: [] });
        await call(OWNER, updateSkill, { instructions: "v2", skillId });

        expect(await events()).toStrictEqual([]);
    });

    it("writes a skill that has no version yet", async () => {
        const skillId = await skill({ currentVersion: undefined, orgAccess: "edit" });

        await call(MEMBER, updateSkill, { instructions: "v2", skillId });

        expect(await stored(skillId)).toMatchObject({ currentVersion: 2, instructions: "v2" });
    });

    it("refuses a write made against a version that moved, keeping no history row for it", async () => {
        const skillId = await skill({ orgAccess: "edit" });

        // Another save lands between this one's read and its write: the slug check runs there.
        race.write = async (ctx) => await ctx.db.patch("skills", skillId, { currentVersion: 2 });

        await expect(call(MEMBER, updateSkill, { instructions: "stale", skillId, slug: "renamed" })).rejects.toThrow("changed while you were saving");

        expect(await stored(skillId)).toMatchObject({ instructions: "v1" });
        expect(await run(async (ctx) => await ctx.db.query("skillHistory").collect())).toStrictEqual([]);
        expect(await events()).toStrictEqual([]);
    });
});

describe("saving over another save", () => {
    it("refuses a form opened before someone else's save, so their change stays", async () => {
        const skillId = await skill({ orgAccess: "edit", updatedAt: NOW });

        await call(OWNER, updateSkill, { baseUpdatedAt: NOW, name: "Renamed", skillId });

        await expect(call(MEMBER, updateSkill, { baseUpdatedAt: NOW, instructions: "v2", name: "Skill", skillId })).rejects.toThrow("since you opened it");
        expect(await stored(skillId)).toMatchObject({ currentVersion: 1, instructions: "v1", name: "Renamed" });

        const opened = await stored(skillId);

        await call(MEMBER, updateSkill, { baseUpdatedAt: opened.updatedAt, instructions: "v2", skillId });

        expect(await stored(skillId)).toMatchObject({ instructions: "v2" });
    });

    it("does not put the tool set back when the owner changes it during a save that edits no content", async () => {
        const skillId = await skill({ orgAccess: "edit" });

        race.write = async (ctx) => await ctx.db.patch("skills", skillId, { config: {}, currentVersion: 2 });

        await expect(call(MEMBER, updateSkill, { config: { additionalTools: ["webSearch"] }, skillId, slug: "renamed" })).rejects.toThrow(
            "changed while you were saving",
        );
        expect(await stored(skillId)).toHaveProperty("slug", "skill");
    });
});

describe("sharing changes", () => {
    it("clears the level when the skill stops being shared, so sharing again starts at the default", async () => {
        const skillId = await skill({ orgAccess: "edit" });

        await call(OWNER, updateSkill, { skillId, visibility: "private" });
        await call(OWNER, updateSkill, { skillId, visibility: "organization" });

        expect(await stored(skillId)).toMatchObject({ orgAccess: "none" });
        await expect(call(MEMBER, updateSkill, { instructions: "v2", skillId })).rejects.toThrow("Not authorized");
    });

    it("writes the cleared level for a shared skill that had none", async () => {
        const skillId = await skill();

        await call(OWNER, updateSkill, { skillId, visibility: "private" });

        expect(await stored(skillId)).toHaveProperty("orgAccess", "none");
    });

    it("lets the skill write stand when its history row cannot be written", async () => {
        const skillId = await skill();

        history.fails = true;
        await call(OWNER, deleteSkill, { skillId });

        expect(await stored(skillId)).toBeNull();
        expect(await events()).toStrictEqual([]);
    });

    it("records a share on create and on update, an unshare, and a shared skill's delete", async () => {
        const created = await call(OWNER, createSkill, {
            description: "d",
            instructions: "i",
            name: "Created",
            slug: "created",
            source: { type: "editor" },
            visibility: "organization",
        });

        await call(OWNER, updateSkill, { skillId: created, visibility: "private" });
        await call(OWNER, updateSkill, { skillId: created, visibility: "organization" });
        await call(OWNER, deleteSkill, { skillId: created });

        expect(await kinds()).toStrictEqual(["skill.shared", "skill.unshared", "skill.shared", "skill.unshared"]);
        const written = await events();

        expect(written.every((event) => event.organizationId === ORG && event.actorId === OWNER)).toBe(true);
    });
});
