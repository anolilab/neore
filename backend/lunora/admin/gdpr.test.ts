/**
 * The admin audit log in an account erasure: its entries stay and lose who they name, as the person acted on and as the administrator who
 * acted. Another person's entries, and what the log says about what was done, stay as they were.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DELETED_USER_MARKER } from "../gdpr/constants";
import schema from "../schema";
import { anonymiseAuditLogOf } from "./gdpr";

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

interface Entry {
    action: string;
    adminEmail: string;
    adminId: string;
    details?: string;
    ipAddress?: string;
    targetUserEmail?: string;
    targetUserId?: string;
}

const entry = (fields: Partial<Entry> & { action: string; adminId: string }): Entry => {
    return { adminEmail: `${fields.adminId}@example.test`, ...fields };
};

const insert = async (entries: Entry[]): Promise<void> => {
    await harness.run(async (ctx: any) => {
        for (const row of entries) {
            await ctx.db.insert("auditLog", { ...row, timestamp: 1 });
        }
    });
};

const all = async (): Promise<Record<string, any>[]> =>
    await harness.run(async (ctx: any) => {
        const { page } = await ctx.db.auditLog.findMany({});

        return page.toSorted((a: any, b: any) => a._creationTime - b._creationTime);
    });

const erase = async (userId: string): Promise<number> => {
    for (let round = 1; round <= 20; round += 1) {
        const { hasMore } = await harness.run(async (ctx: any) => await anonymiseAuditLogOf(ctx, userId));

        if (!hasMore) {
            return round;
        }
    }

    throw new Error("the erasure did not finish in 20 rounds");
};

describe("the admin audit log in an account erasure", () => {
    it("removes the address, the id and the details of an entry that names the person as its target, and keeps the rest", async () => {
        await insert([
            entry({
                action: "user.update",
                adminId: "admin-1",
                details: '{"email":"gone@example.test","name":"Gone"}',
                ipAddress: "203.0.113.7",
                targetUserEmail: "gone@example.test",
                targetUserId: "gone",
            }),
        ]);

        await erase("gone");

        const [row] = await all();

        expect(row).toMatchObject({
            action: "user.update",
            adminEmail: "admin-1@example.test",
            adminId: "admin-1",
            ipAddress: "203.0.113.7",
            targetUserId: DELETED_USER_MARKER,
        });
        expect(row?.targetUserEmail).toBeUndefined();
        expect(row?.details).toBeUndefined();
    });

    it("removes the address, the id and the request address of an entry the person made as an administrator, and keeps what was done", async () => {
        await insert([
            entry({
                action: "user.ban",
                adminId: "gone",
                details: '{"reason":"spam"}',
                ipAddress: "203.0.113.9",
                targetUserEmail: "someone@example.test",
                targetUserId: "someone",
            }),
        ]);

        await erase("gone");

        const [row] = await all();

        expect(row).toMatchObject({
            action: "user.ban",
            adminEmail: "",
            adminId: DELETED_USER_MARKER,
            details: '{"reason":"spam"}',
            targetUserEmail: "someone@example.test",
            targetUserId: "someone",
        });
        expect(row?.ipAddress).toBeUndefined();
    });

    it("leaves another person's entries alone, as target and as administrator", async () => {
        await insert([
            entry({ action: "user.update", adminId: "admin-1", details: '{"name":"Other"}', targetUserEmail: "other@example.test", targetUserId: "other" }),
            entry({ action: "user.ban", adminId: "other", ipAddress: "198.51.100.1", targetUserEmail: "x@example.test", targetUserId: "x" }),
            entry({ action: "user.update", adminId: "gone", targetUserEmail: "gone@example.test", targetUserId: "gone" }),
        ]);

        const before = await all();

        await erase("gone");

        const after = await all();

        expect(after.slice(0, 2)).toStrictEqual(before.slice(0, 2));
    });

    it("handles an entry where the person acted on themselves, and an erasure with nothing to do", async () => {
        await insert([entry({ action: "user.update", adminId: "gone", ipAddress: "203.0.113.5", targetUserEmail: "gone@example.test", targetUserId: "gone" })]);

        await erase("gone");

        const [row] = await all();

        expect(row).toMatchObject({ adminEmail: "", adminId: DELETED_USER_MARKER, targetUserId: DELETED_USER_MARKER });
        expect(row?.targetUserEmail).toBeUndefined();
        expect(row?.ipAddress).toBeUndefined();
        await expect(erase("nobody")).resolves.toBe(1);
    });

    it("takes more entries than one batch over several rounds", async () => {
        await insert(
            Array.from({ length: 230 }, (_unused, index) =>
                entry({ action: "user.update", adminId: "admin-1", details: String(index), targetUserEmail: "gone@example.test", targetUserId: "gone" }),
            ),
        );
        await insert([entry({ action: "user.update", adminId: "admin-1", targetUserEmail: "kept@example.test", targetUserId: "kept" })]);

        expect(await erase("gone")).toBeGreaterThan(2);

        const rows = await all();

        expect(rows.filter((row) => row.targetUserId === DELETED_USER_MARKER)).toHaveLength(230);
        expect(rows.filter((row) => row.targetUserEmail !== undefined).map((row) => row.targetUserEmail)).toStrictEqual(["kept@example.test"]);
    });
});
