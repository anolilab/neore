/**
 * The owner's procedures for learned procedures: only the owner reaches a row, an edit is scrubbed and locks the row (an admin
 * acting as the owner does not lock it), and a bring-back past a cap is refused without evicting anything.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { archiveLearnedSkill, bringBackLearnedSkill, deleteLearnedSkill, listLearnedSkills, updateLearnedSkill } from "./learned-functions";
import { LEARNED_LIMITS } from "./learned";

const OWNER = "user-owner";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const state = vi.hoisted(() => {
    return { by: undefined as string | undefined };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, userId: context.auth.userId } : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

let harness: ReturnType<typeof lunoraTest>;

beforeAll(async () => {
    registerModule(registry, "skills_learned_functions", await import("./learned-functions"));
}, 30_000);

/** The clock every test runs at: a write's own time is this, so a stamp is checked exactly. */
const NOW = Date.parse("2026-11-29T12:00:00Z");

/** A live session row of `userId`'s: a web sign-in, or a browser extension's grant. */
const insertSession = async (userId: string, clientGrant?: "extension"): Promise<string> =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("session", {
                createdAt: 0,
                expiresAt: Date.now() + 86_400_000,
                token: `session-${String(Math.random())}`,
                updatedAt: 0,
                userId,
                ...(clientGrant && { clientGrant }),
            }),
    )) as string;

let ownSignIn: string;

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
    ownSignIn = await insertSession(OWNER);
});

afterEach(() => {
    state.by = undefined;
    harness.close();
    vi.useRealTimers();
});

// The owner signed in with a live web session of their own, so `callerSessionNotOwn` holds the sign-in as theirs.
const as = (userId: typeof OWNER) => harness.withIdentity({ sessionId: ownSignIn, userId } as never);
/** The owner through a browser extension's grant: not their own sign-in (`auth/lib/caller-session.ts`). */
const viaExtension = async () => harness.withIdentity({ grantSessionId: await insertSession(OWNER, "extension"), userId: OWNER } as never);
const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;

/** A stored procedure of `userId`'s, written past the save so a test sets every field it needs. */
const procedure = async (overrides: Record<string, unknown> = {}, userId = OWNER): Promise<string> =>
    await run(async (ctx) => {
        const threadId = await ctx.db.insert("threads", { status: "active", title: "t", userId });

        return await ctx.db.insert("learnedSkills", {
            createdAt: 1,
            lastUsedAt: 1,
            source: { at: 1, threadId },
            status: "active",
            steps: "1. Run the tests.",
            title: "Release",
            updatedAt: 1,
            useCount: 0,
            userId,
            version: 1,
            whenToUse: "When asked to release",
            ...overrides,
        });
    });

const rowOf = async (id: string): Promise<any> => await run(async (ctx) => await ctx.db.get("learnedSkills", id));

describe("the owner's learned procedures", () => {
    it("are listed only to their owner, without the owner id or the run they came from", async () => {
        await procedure();
        await procedure({}, "user-other");

        const listed = (await as(OWNER).query(listLearnedSkills as never, { status: "active" } as never)) as Record<string, unknown>[];

        expect(listed).toHaveLength(1);
        expect(listed[0]).not.toHaveProperty("userId");
        expect(listed[0]).not.toHaveProperty("source");
    });

    it("refuse another user's procedure as not found, for every change", async () => {
        const theirs = await procedure({}, "user-other");

        for (const reference of [archiveLearnedSkill, bringBackLearnedSkill, deleteLearnedSkill]) {
            await expect(as(OWNER).mutation(reference as never, { id: theirs } as never)).rejects.toThrow("not found");
        }

        await expect(as(OWNER).mutation(updateLearnedSkill as never, { id: theirs, steps: "x", title: "x", whenToUse: "x" } as never)).rejects.toThrow(
            "not found",
        );
        expect(await rowOf(theirs)).toMatchObject({ status: "active", title: "Release" });
    });

    it("lock on the owner's edit, which is scrubbed, but not on an edit by an admin acting as them", async () => {
        const id = await procedure();

        await as(OWNER).mutation(updateLearnedSkill as never, { id, steps: "Pay with 4111 1111 1111 1111", title: "Pay", whenToUse: "When paying" } as never);

        const edited = await rowOf(id);

        expect(edited).toMatchObject({ steps: "Pay with «redacted»", title: "Pay", version: 2 });
        // Locked at the edit's own time.
        expect(edited.lockedAt).toBe(NOW);

        const other = await procedure();

        state.by = "admin-1";
        await as(OWNER).mutation(updateLearnedSkill as never, { id: other, steps: "Deploy", title: "Deploy", whenToUse: "When deploying" } as never);

        const byAdmin = await rowOf(other);

        expect(byAdmin).toMatchObject({ editedByImpersonator: true, title: "Deploy" });
        expect(byAdmin.lockedAt).toBeUndefined();
    });

    it("refuse an edit that is only a secret", async () => {
        const id = await procedure();
        const token = ["gh", "p_", "Zq8LmV2xR7tYw4KpN3bC9dF6hJ1sA5gE0uIo"].join("");

        await expect(as(OWNER).mutation(updateLearnedSkill as never, { id, steps: token, title: "Push", whenToUse: "When pushing" } as never)).rejects.toThrow(
            "can't hold only",
        );
        expect(await rowOf(id)).toMatchObject({ steps: "1. Run the tests.", version: 1 });
    });

    it("archive as the owner's choice and come back as just used", async () => {
        const id = await procedure();

        await as(OWNER).mutation(archiveLearnedSkill as never, { id } as never);
        expect(await rowOf(id)).toMatchObject({ archivedReason: "owner", status: "archived" });

        await as(OWNER).mutation(bringBackLearnedSkill as never, { id } as never);

        const back = await rowOf(id);

        // Stamped with the write's own time: just used.
        expect(back).toMatchObject({ lastUsedAt: NOW, status: "active" });
        expect(back.archivedReason).toBeUndefined();
    });

    it("refuse a bring-back into a full scope, and push nothing out", async () => {
        const archived = await procedure({ archivedReason: "owner", status: "archived" });

        for (let index = 0; index < LEARNED_LIMITS.activePerScope; index += 1) {
            await procedure({ title: `Active ${String(index)}` });
        }

        await expect(as(OWNER).mutation(bringBackLearnedSkill as never, { id: archived } as never)).rejects.toMatchObject({ code: "CONFLICT" });

        const active = await run(async (ctx) => await ctx.db.query("learnedSkills").collect());

        expect(active.filter((row: { status: string }) => row.status === "active")).toHaveLength(LEARNED_LIMITS.activePerScope);
        expect(await rowOf(archived)).toMatchObject({ status: "archived" });
    });

    it("keep a procedure the owner archives into a full archive, deleting an older one instead", async () => {
        for (let index = 0; index < LEARNED_LIMITS.archivedPerUser; index += 1) {
            await procedure({ archivedReason: "evicted", lastUsedAt: 100 + index, status: "archived", title: `Old ${String(index)}` });
        }

        // Older by use than every archived one: the prune would take it first if it did not spare it.
        const id = await procedure({ lastUsedAt: 2 });

        await as(OWNER).mutation(archiveLearnedSkill as never, { id } as never);

        const archived = await as(OWNER).query(listLearnedSkills as never, { status: "archived" } as never);

        expect(await rowOf(id)).toMatchObject({ archivedReason: "owner", status: "archived" });
        expect(archived).toHaveLength(LEARNED_LIMITS.archivedPerUser);
    });

    it("refuse to archive a locked procedure into an archive full of locked ones, and to edit an archived one", async () => {
        for (let index = 0; index < LEARNED_LIMITS.archivedPerUser; index += 1) {
            await procedure({ archivedReason: "owner", lockedAt: 1, status: "archived", title: `Kept ${String(index)}` });
        }

        const locked = await procedure({ lockedAt: 1 });

        await expect(as(OWNER).mutation(archiveLearnedSkill as never, { id: locked } as never)).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await rowOf(locked)).toMatchObject({ status: "active" });

        // An unlocked one is refused as well: the archive keeps it, and nothing is left there to prune.
        const unlocked = await procedure();

        await expect(as(OWNER).mutation(archiveLearnedSkill as never, { id: unlocked } as never)).rejects.toMatchObject({ code: "CONFLICT" });

        const archived = await procedure({ archivedReason: "owner", status: "archived" });

        await expect(as(OWNER).mutation(updateLearnedSkill as never, { id: archived, steps: "x", title: "x", whenToUse: "x" } as never)).rejects.toMatchObject({
            code: "CONFLICT",
        });
    });

    it("refuse an admin's edit of a procedure the owner locked, and clear an admin's mark on the owner's own edit", async () => {
        const locked = await procedure({ lockedAt: 1 });

        state.by = "admin-1";
        await expect(as(OWNER).mutation(updateLearnedSkill as never, { id: locked, steps: "x", title: "x", whenToUse: "x" } as never)).rejects.toThrow(
            "while impersonating",
        );
        expect(await rowOf(locked)).toMatchObject({ title: "Release" });

        const marked = await procedure({ editedByImpersonator: true });

        state.by = undefined;

        await as(OWNER).mutation(updateLearnedSkill as never, { id: marked, steps: "Deploy", title: "Deploy", whenToUse: "When deploying" } as never);

        const own = await rowOf(marked);

        expect(own.editedByImpersonator).toBeUndefined();
        expect(own.lockedAt).toBe(NOW);
    });

    it("refuse an admin's delete of a procedure the owner locked", async () => {
        const locked = await procedure({ lockedAt: 1 });

        state.by = "admin-1";
        await expect(as(OWNER).mutation(deleteLearnedSkill as never, { id: locked } as never)).rejects.toThrow("while impersonating");
        expect(await rowOf(locked)).not.toBeNull();
    });

    it("mark, but do not lock, an edit sent through a browser extension's grant", async () => {
        const id = await procedure();

        const extension = await viaExtension();

        await extension.mutation(updateLearnedSkill as never, { id, steps: "Deploy", title: "Deploy", whenToUse: "When deploying" } as never);

        const edited = await rowOf(id);

        expect(edited).toMatchObject({ editedByImpersonator: true, title: "Deploy" });
        expect(edited.lockedAt).toBeUndefined();
    });

    it("refuse a browser extension's edit of a procedure the owner locked", async () => {
        const locked = await procedure({ lockedAt: 1 });

        const extension = await viaExtension();

        await expect(extension.mutation(updateLearnedSkill as never, { id: locked, steps: "x", title: "x", whenToUse: "x" } as never)).rejects.toMatchObject({
            code: "FORBIDDEN",
        });
        expect(await rowOf(locked)).toMatchObject({ lockedAt: 1, title: "Release" });
    });

    it("refuse a browser extension's delete of a procedure the owner locked", async () => {
        const locked = await procedure({ lockedAt: 1 });

        const extension = await viaExtension();

        await expect(extension.mutation(deleteLearnedSkill as never, { id: locked } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await rowOf(locked)).not.toBeNull();
    });

    it("delete for good", async () => {
        const id = await procedure();

        await as(OWNER).mutation(deleteLearnedSkill as never, { id } as never);

        expect(await rowOf(id)).toBeNull();
    });
});
