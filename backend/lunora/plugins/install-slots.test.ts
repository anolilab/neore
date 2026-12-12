/**
 * The slot's unique index is what keeps one install per person and plugin once two creates both pass the pre-read in
 * `createInstallRow`. The unit harness is ONE SQLite for every shard, so this proves the claim logic, not D1's behaviour.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { claimInstallSlot, moveInstallSlot } from "./install-slots";
import { LEASE_MS } from "./logic";

const install = { contentHash: "a".repeat(64), generation: 1, installedAt: 0, status: "installed" as const, updatedAt: 0, version: "1.0.0" };

describe("install slots", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await body(context));
    const slotsOf = async (userId: string): Promise<any[]> => {
        const { page } = await run(async (context) => await context.db.pluginInstallSlots.findMany({ where: { userId } }));

        return page;
    };

    it("gives one of two simultaneous claims the slot and the other the already-installed conflict", async () => {
        const results = await Promise.allSettled([
            run(async (context) => await claimInstallSlot(context, "user", "brief")),
            run(async (context) => await claimInstallSlot(context, "user", "brief")),
        ]);

        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);

        const refused = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");

        expect(refused).toHaveLength(1);
        expect(String(refused[0]!.reason.message)).toContain("already installed");
        expect(await slotsOf("user")).toHaveLength(1);
    });

    it("refuses a claim while a live slot holds the plugin", async () => {
        await run(async (context) => {
            const id = await context.db.insert("pluginInstalls", { ...install, pluginSlug: "brief", userId: "user" });

            await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: id, pluginSlug: "brief", userId: "user" });
        });

        await expect(run(async (context) => await claimInstallSlot(context, "user", "brief"))).rejects.toThrow("already installed");
    });

    it("takes over a slot a create never finished once it is older than the install lease, not before", async () => {
        const fresh = await run(async (context) => {
            await context.db.insert("pluginInstallSlots", { createdAt: context.now, pluginSlug: "brief", userId: "user" });

            return context.now;
        });

        await expect(run(async (context) => await claimInstallSlot(context, "user", "brief"))).rejects.toThrow("already installed");
        expect(fresh).toBeGreaterThan(0);

        await run(async (context) => {
            const { page } = await context.db.pluginInstallSlots.findMany({ where: { userId: "user" } });
            const [slot] = page;

            await context.db.patch("pluginInstallSlots", slot._id, { createdAt: context.now - LEASE_MS - 1 });
        });

        const id = await run(async (context) => await claimInstallSlot(context, "user", "brief"));
        const slots = await slotsOf("user");

        expect(slots.map((slot) => slot._id)).toStrictEqual([id]);
    });

    it("takes over a slot that names an install that is gone", async () => {
        await run(async (context) => {
            const id = await context.db.insert("pluginInstalls", { ...install, pluginSlug: "brief", userId: "user" });

            await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: id, pluginSlug: "brief", userId: "user" });
            await context.db.delete("pluginInstalls", id);
        });

        const id = await run(async (context) => await claimInstallSlot(context, "user", "brief"));

        const slots = await slotsOf("user");

        expect(slots.map((slot) => slot._id)).toStrictEqual([id]);
    });

    it("refuses to move a slot onto a person who holds a live one", async () => {
        const { guest } = await run(async (context) => {
            const guestId = await context.db.insert("pluginInstalls", { ...install, pluginSlug: "brief", userId: "guest" });
            const userId = await context.db.insert("pluginInstalls", { ...install, pluginSlug: "brief", userId: "user" });

            await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: guestId, pluginSlug: "brief", userId: "guest" });
            await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: userId, pluginSlug: "brief", userId: "user" });

            return { guest: guestId as string };
        });

        expect(await run(async (context) => await moveInstallSlot(context, guest, "user"))).toMatchObject({ moved: false, statements: 5 });
        expect(await slotsOf("guest")).toHaveLength(1);
        expect(await slotsOf("user")).toHaveLength(1);
    });

    it("reports the D1 statements a move spent: more on the leftover path", async () => {
        const { guest } = await run(async (context) => {
            const guestId = await context.db.insert("pluginInstalls", { ...install, pluginSlug: "brief", userId: "guest" });

            await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: guestId, pluginSlug: "brief", userId: "guest" });
            // A leftover: no install id, older than the lease.
            await context.db.insert("pluginInstallSlots", { createdAt: 0, pluginSlug: "brief", userId: "user" });

            return { guest: guestId as string };
        });

        expect(await run(async (context) => await moveInstallSlot(context, guest, "user"))).toStrictEqual({ moved: true, statements: 9 });
        expect(await run(async (context) => await moveInstallSlot(context, guest, "user"))).toStrictEqual({ moved: true, statements: 1 });
    });

    it("claims a slot for the new owner of an install no slot names, so their own install of the plugin is refused", async () => {
        const guest = await run(async (context) => (await context.db.insert("pluginInstalls", { ...install, pluginSlug: "brief", userId: "guest" })) as string);

        expect(await run(async (context) => await moveInstallSlot(context, guest, "user"))).toMatchObject({ moved: true });
        expect(await slotsOf("user")).toMatchObject([{ installId: guest, pluginSlug: "brief" }]);
        await expect(run(async (context) => await claimInstallSlot(context, "user", "brief"))).rejects.toThrow("already installed");
    });

    it("reports a slot-less install as not moved while the new owner holds a live slot for the plugin", async () => {
        const guest = await run(async (context) => {
            const guestId = await context.db.insert("pluginInstalls", { ...install, pluginSlug: "brief", userId: "guest" });
            const userId = await context.db.insert("pluginInstalls", { ...install, pluginSlug: "brief", userId: "user" });

            await context.db.insert("pluginInstallSlots", { createdAt: 0, installId: userId, pluginSlug: "brief", userId: "user" });

            return guestId as string;
        });

        expect(await run(async (context) => await moveInstallSlot(context, guest, "user"))).toMatchObject({ moved: false });
        expect(await slotsOf("user")).toHaveLength(1);
    });
});
