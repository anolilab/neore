/**
 * A sub-agent asks at least as much as the chat that started it, against the real schema: its chat is supervised while its lead, or one
 * above it, is, whatever it holds itself.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { copyThreadPermissionMode, getEffectivePermissionMode, setThreadPermissionMode } from "../chat/thread-state";
import { SUPERVISED_BY_LEAD_CODE } from "../chat/lib/thread-permission-mode";
import { getThreadPermissionMode, threadModeForApp } from "../chat/tool-permissions";
import schema from "../schema";

const OWNER = "user-owner";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: undefined, userId: context.auth.userId } : null,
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

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(body as never)) as T;
const asOwner = () => harness.withIdentity({ userId: OWNER });

const makeThread = async (fields: Record<string, unknown> = {}, lead?: { branchType: string; id: string }): Promise<string> =>
    await run(async (ctx) => {
        const threadId = await ctx.db.insert("threads", { lastReplyAt: 1, status: "active", title: "Chat", updatedAt: 1, userId: OWNER, ...fields });

        if (lead) {
            await ctx.db.insert("threadRelationships", {
                branchPoint: 0,
                branchType: lead.branchType,
                createdAt: 1,
                parentThreadId: lead.id,
                threadId,
                userId: OWNER,
            });
        }

        return threadId;
    });
const childOf = async (id: string, fields: Record<string, unknown> = {}) => await makeThread(fields, { branchType: "subagent", id });
const setMode = async (threadId: string, permissionMode: string) => await run(async (ctx) => await ctx.db.patch("threads", threadId, { permissionMode }));
const modeOf = async (threadId: string) => {
    const { mode } = await run(async (ctx) => await ctx.runQuery(getThreadPermissionMode, { threadId, userId: OWNER }));

    return mode;
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("a sub-agent's chat", () => {
    it("is supervised while its lead is, at every level of nesting, whatever it holds itself", async () => {
        const lead = await makeThread({ permissionMode: "supervised" });
        const child = await childOf(lead);
        const grandchild = await childOf(child, { permissionMode: "full" });

        expect(await modeOf(child)).toBe("supervised");
        expect(await modeOf(grandchild)).toBe("supervised");

        // As the lead is now, in both directions.
        await setMode(lead, "auto");

        expect(await modeOf(child)).toBeNull();
        expect(await modeOf(grandchild)).toBe("full");
    });

    it("holds its own children when only it is supervised", async () => {
        const child = await childOf(await makeThread(), { permissionMode: "supervised" });

        expect(await modeOf(await childOf(child))).toBe("supervised");
    });

    it("takes a comparison column's mode from the comparison, and that of a lead in the trash", async () => {
        const comparison = await makeThread({ permissionMode: "supervised" });
        const column = await makeThread({ permissionMode: "auto" }, { branchType: "comparison", id: comparison });

        expect(await modeOf(await childOf(column))).toBe("supervised");
        expect(await modeOf(await childOf(await makeThread({ deleted: true, permissionMode: "supervised" })))).toBe("supervised");
    });

    it("is held through a comparison whose own lead is supervised", async () => {
        const comparison = await childOf(await makeThread({ permissionMode: "supervised" }), { permissionMode: "auto" });
        const column = await makeThread({}, { branchType: "comparison", id: comparison });

        expect(await modeOf(column)).toBe("supervised");
        expect(await modeOf(await childOf(column))).toBe("supervised");
    });

    it("is supervised past the nesting cap, and runs under its own mode once its lead is deleted for good", async () => {
        const top = await makeThread();
        const third = await childOf(await childOf(await childOf(top)));

        expect(await modeOf(third)).toBe("supervised");

        const lead = await makeThread({ permissionMode: "supervised" });
        const child = await childOf(lead, { permissionMode: "auto" });

        await run(async (ctx) => await ctx.db.delete("threads", lead));

        expect(await modeOf(child)).toBe("auto");
    });

    it("on a computer has no mode, but a supervised lead's holds for the servers its agent calls", async () => {
        const worker = await childOf(await makeThread({ permissionMode: "supervised" }), { runner: "host" });
        const free = await childOf(await makeThread(), { runner: "host" });

        expect(await modeOf(worker)).toBeNull();
        await expect(run(async (ctx) => await threadModeForApp(ctx, worker, OWNER))).resolves.toMatchObject({ mode: "supervised" });
        await expect(run(async (ctx) => await threadModeForApp(ctx, free, OWNER))).resolves.toMatchObject({ mode: null });
    });

    it("refuses a repeat of a wider mode it stored earlier, and takes a lower one", async () => {
        const child = (await childOf(await makeThread({ permissionMode: "supervised" }), { permissionMode: "full" })) as never;

        await expect(asOwner().mutation(setThreadPermissionMode as never, { mode: "full", threadId: child } as never)).rejects.toMatchObject({
            data: { code: SUPERVISED_BY_LEAD_CODE },
        });
        await expect(asOwner().mutation(setThreadPermissionMode as never, { mode: "auto", threadId: child } as never)).resolves.toBeNull();
        expect(await modeOf(child)).toBe("supervised");
    });

    it("gains nothing from a lead with full access, and a branch is no child", async () => {
        const full = await makeThread({ permissionMode: "full" });
        const supervised = await makeThread({ permissionMode: "supervised" });

        expect(await modeOf(await childOf(full))).toBeNull();
        expect(await modeOf(await makeThread({}, { branchType: "branch", id: supervised }))).toBeNull();
    });

    it("shows the mode it runs under to its owner and to the apps in it, and refuses a wider one", async () => {
        const child = (await childOf(await makeThread({ permissionMode: "supervised" }))) as never;

        await expect(asOwner().query(getEffectivePermissionMode as never, { threadId: child } as never)).resolves.toBe("supervised");
        await expect(run(async (ctx) => await threadModeForApp(ctx, child, OWNER))).resolves.toMatchObject({ mode: "supervised" });

        for (const mode of ["auto", "full"]) {
            await expect(asOwner().mutation(setThreadPermissionMode as never, { mode, threadId: child } as never)).rejects.toMatchObject({
                data: { code: SUPERVISED_BY_LEAD_CODE },
            });
        }

        await expect(asOwner().mutation(setThreadPermissionMode as never, { mode: "supervised", threadId: child } as never)).resolves.toBeNull();
    });

    it("hands its mode to a copy the owner makes of it", async () => {
        const child = await childOf(await makeThread({ permissionMode: "supervised" }), { permissionMode: "auto" });
        const copy = await makeThread();
        const plain = await makeThread();
        const source = await makeThread();

        await run(async (ctx) => {
            await ctx.runMutation(copyThreadPermissionMode, { mode: "auto", sourceThreadId: child, threadId: copy });
            await ctx.runMutation(copyThreadPermissionMode, { sourceThreadId: source, threadId: plain });
        });

        expect(await modeOf(copy)).toBe("supervised");
        expect(await modeOf(plain)).toBeNull();
    });
});
