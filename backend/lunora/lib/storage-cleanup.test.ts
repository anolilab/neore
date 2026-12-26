/** An object whose row is gone is named by nothing else, so a delete that fails must leave a record the sweep retries. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { deleteObjects } from "./storage-cleanup";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_files", await import("../agent/files"));
});

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("deleteObjects", () => {
    it("deletes every key it can and records the ones that failed, for the sweep to delete later", async () => {
        const keys = Array.from({ length: 25 }, (_unused, index) => `vault/${String(index)}`);
        const failing = new Set(keys.slice(5, 18));
        const remove = vi.fn(async (key: string) => {
            if (failing.has(key)) {
                throw new Error("storage is down");
            }
        });

        await harness.action(async (ctx: any) => {
            await (deleteObjects as any).handler({ ...ctx, storage: { ...ctx.storage, delete: remove } }, { keys });
        });

        const { page } = (await harness.run(async (ctx: any) => await ctx.db.chatFileObjectDeletes.findMany({}))) as {
            page: { kind: string; storageId: string }[];
        };

        expect(remove).toHaveBeenCalledTimes(25);
        expect(new Set(page.map((record) => record.storageId))).toStrictEqual(failing);
        expect(new Set(page.map((record) => record.kind))).toStrictEqual(new Set(["delete"]));
    });
});
