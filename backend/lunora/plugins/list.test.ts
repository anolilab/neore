import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import schema from "../schema";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, plan: "free", userId } : null;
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

const OWNER = "owner-a";
const OTHER = "owner-b";
const NOW = 1_700_000_000_000;

describe("listPlugins and getPlugin", () => {
    let harness: ReturnType<typeof lunoraTest>;
    let list: never;
    let get: never;

    beforeEach(async () => {
        const module = await import("./list");

        list = module.listPlugins as never;
        get = module.getPlugin as never;
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const as = (userId: string) => harness.withIdentity({ userId } as never);
    const insertInstall = async (userId: string, pluginSlug: string, extra: Record<string, unknown> = {}) =>
        await harness.run(
            async (context: any) =>
                await context.db.insert("pluginInstalls", {
                    contentHash: "h",
                    generation: 1,
                    installedAt: NOW,
                    pluginSlug,
                    status: "installed",
                    updatedAt: NOW,
                    userId,
                    version: "1.0.0",
                    ...extra,
                }),
        );
    const link = async (userId: string, installId: string, entryKey: string, kind: string, state: string) =>
        await harness.run(
            async (context: any) =>
                await context.db.insert("pluginItems", {
                    contentHash: "h",
                    createdAt: NOW,
                    entryKey,
                    installId,
                    itemId: `id-${entryKey}`,
                    kind,
                    state,
                    userId,
                }),
        );

    it("lists only the caller's installs, with counts per kind and the detached ones apart", async () => {
        const mine = await insertInstall(OWNER, "daily-brief", { partial: true, status: "needs-repair", targetVersion: "2.0.0" });

        await insertInstall(OTHER, "someone-elses");
        await link(OWNER, mine, "skill:a", "skill", "created");
        await link(OWNER, mine, "skill:b", "skill", "detached");
        await link(OWNER, mine, "trigger:t", "trigger", "created");

        const result = await as(OWNER).query(list, {} as never);

        expect(result).toMatchObject({
            installs: [
                {
                    counts: { detached: 1, groups: 0, skills: 1, triggers: 1 },
                    id: mine,
                    partial: true,
                    pluginSlug: "daily-brief",
                    status: "needs-repair",
                    targetVersion: "2.0.0",
                    version: "1.0.0",
                },
            ],
        });
        expect((result as { installs: unknown[] }).installs).toHaveLength(1);
    });

    it("counts only the caller's links, in the list as in the single read, while a merge has moved some and not others", async () => {
        const mine = await insertInstall(OWNER, "daily-brief");

        await link(OWNER, mine, "skill:a", "skill", "created");
        await link(OTHER, mine, "skill:b", "skill", "created");

        const listed = (await as(OWNER).query(list, {} as never)) as { installs: { counts: unknown }[] };
        const single = (await as(OWNER).query(get, { installId: mine } as never)) as { install: { counts: unknown } };

        expect(listed.installs[0]?.counts).toMatchObject({ skills: 1 });
        expect(single.install.counts).toStrictEqual(listed.installs[0]?.counts);
    });

    it("pages the list", async () => {
        for (const slug of ["a", "b", "c"]) {
            await insertInstall(OWNER, slug);
        }

        const first = (await as(OWNER).query(list, { limit: 2 } as never)) as { continueCursor: string | null; installs: unknown[]; isDone: boolean };

        expect(first.installs).toHaveLength(2);
        expect(first.isDone).toBe(false);

        const second = (await as(OWNER).query(list, { cursor: first.continueCursor, limit: 2 } as never)) as { installs: unknown[]; isDone: boolean };

        expect(second.installs).toHaveLength(1);
        expect(second.isDone).toBe(true);
    });

    it("gets an install by slug or id with its links, and reads another person's as missing", async () => {
        const mine = await insertInstall(OWNER, "daily-brief");
        const theirs = await insertInstall(OTHER, "theirs");

        await link(OWNER, mine, "skill:a", "skill", "created");
        await link(OWNER, mine, "group:g", "group", "detached");

        const bySlug = await as(OWNER).query(get, { pluginSlug: "daily-brief" } as never);
        const byId = await as(OWNER).query(get, { installId: mine } as never);

        expect(byId).toStrictEqual(bySlug);
        expect(bySlug).toMatchObject({
            children: expect.arrayContaining([
                { entryKey: "skill:a", itemId: "id-skill:a", kind: "skill", linked: true, state: "created" },
                { entryKey: "group:g", itemId: "id-group:g", kind: "group", linked: false, state: "detached" },
            ]),
            install: { id: mine, pluginSlug: "daily-brief" },
        });
        await expect(as(OWNER).query(get, { installId: theirs } as never)).rejects.toThrow("not found");
        await expect(as(OWNER).query(get, { pluginSlug: "theirs" } as never)).rejects.toThrow("not found");
        await expect(as(OWNER).query(get, {} as never)).rejects.toThrow("not both");
    });

    it("reads every link of an install past one page, for the single read and the counts", async () => {
        const mine = await insertInstall(OWNER, "daily-brief");

        for (let index = 0; index < 130; index += 1) {
            await link(OWNER, mine, `group:g${index}`, "group", "created");
        }

        const single = (await as(OWNER).query(get, { installId: mine } as never)) as { children: unknown[]; install: { counts: { groups: number } } };
        const listed = (await as(OWNER).query(list, {} as never)) as { installs: { counts: { groups: number } }[] };

        expect(single.children).toHaveLength(130);
        expect(single.install.counts.groups).toBe(130);
        expect(listed.installs[0]?.counts.groups).toBe(130);
    });
});
