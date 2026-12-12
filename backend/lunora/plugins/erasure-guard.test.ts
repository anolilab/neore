/** The steps that create plugin rows refuse while the account is being erased, and the uninstall action refuses an organization session. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { createInstallRow } from "./install-steps";
import { beginRepairRows } from "./repair-resume";
import { beginUpdate } from "./update-apply";
import { uninstallRows } from "./uninstall";
import { uninstallPlugin } from "./uninstall-action";

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: "org-1", email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, plan: "premium", userId } : null;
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

const OWNER = "owner-a";
const start = { contentHash: "b".repeat(64), pluginSlug: "daily-brief", userId: OWNER, version: "1.0.0" };

describe("plugin steps while the account is erased", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(async () => {
        const { loadAllFunctions } = await import("../_generated/functions");

        await loadAllFunctions();
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("refuses to create an install row once an erasure of the account is marked", async () => {
        await harness.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", userId: OWNER }));

        await expect(harness.run(async (context: any) => await context.runMutation(createInstallRow, start))).rejects.toThrow("being deleted");
        const { page } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));

        expect(page).toHaveLength(0);
    });

    it("creates it when no erasure is marked", async () => {
        const created = await harness.run(async (context: any) => await context.runMutation(createInstallRow, start));

        expect(created.installId).toBeTruthy();
    });
});

describe("plugin claims while a guest merge moves the account", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(async () => {
        const { loadAllFunctions } = await import("../_generated/functions");

        await loadAllFunctions();
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const mark = async () =>
        await harness.run(async (context: any) => await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "merging", userId: OWNER }));

    const install = async () =>
        await harness.run(
            async (context: any) =>
                await context.db.insert("pluginInstalls", {
                    contentHash: start.contentHash,
                    generation: 1,
                    installedAt: 1,
                    pluginSlug: start.pluginSlug,
                    status: "installed",
                    updatedAt: 1,
                    userId: OWNER,
                    version: "1.0.0",
                }),
        );

    it("refuses an install claim once the merge's marker is set", async () => {
        await mark();

        await expect(harness.run(async (context: any) => await context.runMutation(createInstallRow, start))).rejects.toThrow("being merged");
        const { page } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));

        expect(page).toHaveLength(0);
    });

    it("takes an install claim back when the marker lands right after the claim wrote its lease", async () => {
        await expect(
            harness.run(async (context: any) => {
                const { insert } = context.db;

                context.db.insert = async (table: string, row: unknown) => {
                    const id = await insert.call(context.db, table, row);

                    if (table === "pluginInstalls") {
                        await insert.call(context.db, "accountMoves", { createdAt: Date.now(), kind: "merging", userId: OWNER });
                    }

                    return id;
                };

                return await context.runMutation(createInstallRow, start);
            }),
        ).rejects.toThrow("being merged");

        const { page } = await harness.run(async (context: any) => await context.db.pluginInstalls.findMany({}));
        const slots = await harness.run(async (context: any) => await context.db.pluginInstallSlots.findMany({}));

        expect(page).toHaveLength(0);
        expect(slots.page).toHaveLength(0);
    });

    it("refuses an update, a repair and an uninstall claim, and leaves the install unleased", async () => {
        const installId = await install();

        await mark();

        await expect(
            harness.run(
                async (context: any) => await context.runMutation(beginUpdate, { expectedGeneration: 1, installId, targetVersion: "1.1.0", userId: OWNER }),
            ),
        ).rejects.toThrow("being merged");
        await expect(harness.run(async (context: any) => await beginRepairRows(context, OWNER, start.pluginSlug, start.contentHash))).rejects.toThrow(
            "being merged",
        );
        await expect(harness.run(async (context: any) => await uninstallRows(context, OWNER, start.pluginSlug))).rejects.toThrow("being merged");

        const row = await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { _id: installId } }));

        expect(row).toMatchObject({ generation: 1, status: "installed" });
    });

    it("lets a claim through once the merge's marker is gone", async () => {
        const created = await harness.run(async (context: any) => await context.runMutation(createInstallRow, start));

        expect(created.installId).toBeTruthy();
    });
});

describe("uninstallPlugin in an organization session", () => {
    it("refuses before it touches anything", async () => {
        const { handler } = uninstallPlugin as unknown as { handler: (ctx: unknown, args: unknown) => Promise<unknown> };
        const runMutation = async () => {
            throw new Error("must not be reached");
        };

        await expect(handler({ auth: { userId: OWNER }, runMutation }, { pluginSlug: "daily-brief" })).rejects.toThrow("Organization plugin installs");
    });
});
