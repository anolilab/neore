/**
 * A skill taken from the person's own computer, through the real procedures: created as any import, remembered by place and fingerprint,
 * updated in place with its old text kept, and never another person's skill or computer.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { sha256Hex } from "../lib/crypto";
import { schemaWithShardedTables } from "../lib/test-schema";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { impersonation, sessionFrom } = vi.hoisted(() => {
    const state = { by: null as string | null };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, id: userId, impersonatedBy: state.by, isAdmin: false, plan: "premium", userId } : null;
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const copies = await import("./computer-copies");
const functions = await import("./functions");

beforeAll(async () => {
    registerModule(registry, "skills_computer_copies", copies);
    registerModule(registry, "skills_functions", functions);
    registerModule(registry, "skills_io", await import("./io"));
}, 60_000);

const OWNER = "user-owner";
const FIRST = "---\nname: Review\ndescription: Reviews a diff\n---\n\nRead the diff.\n";
const SECOND = "---\nname: Review\ndescription: Reviews a diff\n---\n\nRead the diff twice.\n";

let harness: ReturnType<typeof lunoraTest>;
let deviceId: string;

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => (await harness.run(body)) as T;
const newDevice = async (userId: string) =>
    await run(
        async (ctx) => (await ctx.db.insert("devices", { capabilities: [], createdAt: 0, name: "Studio", platform: "macos", tools: [], userId })) as string,
    );
const save = async (markdown: string, over: Record<string, unknown> = {}, userId = OWNER) =>
    (await as(userId).action(copies.saveComputerSkill as never, { markdown, place: { deviceId, folder: "claude", name: "review" }, ...over } as never)) as {
        skillId: string;
        slug?: string;
    };
const list = async (userId = OWNER) => (await as(userId).query(copies.listComputerCopies as never, {} as never)) as Record<string, unknown>[];

beforeEach(async () => {
    harness = lunoraTest(schemaWithShardedTables(["skills", "skillStats", "skillFiles", "devices"]) as never);
    deviceId = await newDevice(OWNER);
});

afterEach(() => {
    impersonation.by = null;
    harness.close();
});

describe("saveComputerSkill", () => {
    it("creates the skill as an import and remembers where it came from", async () => {
        const { skillId } = await save(FIRST);
        const skill = await run(async (ctx) => await ctx.db.get("skills", skillId));

        // An upload: the agents on a computer that receive it treat the session as tainted (`acp/lib/host-context.ts`).
        expect(skill).toMatchObject({ instructions: "Read the diff.", source: { type: "upload" }, userId: OWNER, visibility: "private" });
        await expect(list()).resolves.toEqual([
            {
                changedHere: false,
                deviceId,
                folder: "claude",
                name: "review",
                sha256: await sha256Hex(FIRST),
                skillId,
                slug: "review",
                syncedAt: expect.any(Number),
            },
        ]);
    });

    it("updates the skill it came from, keeps its slug and the version before, and says when it was changed here", async () => {
        const { skillId } = await save(FIRST);

        await as(OWNER).mutation(functions.updateSkill as never, { instructions: "My own words.", skillId, slug: "my-review" } as never);
        await expect(list()).resolves.toMatchObject([{ changedHere: true, slug: "my-review" }]);

        await save(SECOND, { skillId });
        await expect(list()).resolves.toMatchObject([{ changedHere: false, sha256: await sha256Hex(SECOND), skillId, slug: "my-review" }]);

        const { page: history } = await run<{ page: { instructions: string }[] }>(async (ctx) => await ctx.db.skillHistory.findMany({ where: { skillId } }));

        expect(history.map((row) => row.instructions)).toEqual(expect.arrayContaining(["Read the diff.", "My own words.", "Read the diff twice."]));
        // One skill still, not a second copy of it.
        await expect(run(async (ctx) => await ctx.db.skills.count({}))).resolves.toBe(1);
    });

    it("names only the caller's own computer and a skill of theirs that came from one", async () => {
        const { skillId } = await save(FIRST);
        const foreign = await newDevice("user-other");

        await expect(save(FIRST, { place: { deviceId: foreign, folder: "claude", name: "review" } })).rejects.toThrow("Device not found");
        await expect(save(SECOND, { place: { deviceId: foreign, folder: "claude", name: "review" }, skillId }, "user-other")).rejects.toThrow(
            "Skill not found",
        );

        // One written in the app is never replaced by a file.
        const own = (await as(OWNER).mutation(
            functions.createSkill as never,
            { description: "d", instructions: "i", name: "Own", slug: "own", source: { type: "editor" } } as never,
        )) as string;

        await expect(save(SECOND, { skillId: own })).rejects.toThrow("Skill not found");
        await expect(list("user-other")).resolves.toEqual([]);
    });

    it("saves nothing from a file that is no skill, or for an admin acting as the person", async () => {
        await expect(save("no front matter")).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "SKILL.md must start with YAML frontmatter between --- lines",
        });

        impersonation.by = "admin";
        await expect(save(FIRST)).rejects.toThrow("impersonating");
        impersonation.by = null;
        await expect(list()).resolves.toEqual([]);
    });
});
