/**
 * The assistant's storage-key lookup (`getStorageKeys`) reads a batch of `chatFiles`
 * ids in one `.global()` statement per 90 ids, never one D1 round trip per id.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";
import { internal } from "../_generated/internal";
import schema from "../schema";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_files", await import("./files"));
});

const insertFiles = async (harness: ReturnType<typeof lunoraTest>, count: number) =>
    await harness.run(async (context: any) => {
        const ids: string[] = [];

        for (let index = 0; index < count; index += 1) {
            ids.push(
                await context.db.insert("chatFiles", {
                    hash: `h${String(index)}`,
                    lastTouchedAt: 0,
                    mediaType: "image/png",
                    refcount: 1,
                    storageId: `agent-files/key-${String(index)}`,
                }),
            );
        }

        return ids;
    });

const storageKeys = async (harness: ReturnType<typeof lunoraTest>, fileIds: string[]) =>
    await harness.run(async (ctx: any) => await ctx.runQuery(internal.agent.files.getStorageKeys, { fileIds }));

describe("getStorageKeys cost", () => {
    it("reads 8 existing files in one chatFiles statement", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await insertFiles(harness, 8);

            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(async () => await storageKeys(harness, ids));

            expect(result).toEqual(Object.fromEntries(ids.map((id, index) => [id, `agent-files/key-${String(index)}`])));
            expect(cost.byTable).toEqual({ chatFiles: 1 });
            expect(cost.global).toBe(1);
            expect(cost.rowsRead).toBe(8);
        } finally {
            harness.close();
        }
    });

    it("reads 120 unique files in two chatFiles statements", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const ids = await insertFiles(harness, 120);

            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(async () => await storageKeys(harness, ids));

            expect(Object.keys(result)).toHaveLength(120);
            expect(result[ids[0]!]).toBe("agent-files/key-0");
            expect(result[ids[119]!]).toBe("agent-files/key-119");
            expect(cost.byTable).toEqual({ chatFiles: 2 });
            expect(cost.global).toBe(2);
            expect(cost.rowsRead).toBe(120);
        } finally {
            harness.close();
        }
    });

    it("collapses duplicates, omits missing files, keeps marked rows, and reads nothing for an empty list", async () => {
        const harness = lunoraTest(schema as never);

        try {
            const [first, second, discarding] = (await insertFiles(harness, 3)) as [string, string, string];

            await harness.run(async (context: any) => {
                await context.db.patch("chatFiles", discarding, { discardingAt: 123, extractionStatus: "failed" });
            });

            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(async () => await storageKeys(harness, [second, first, first, "missing-file", discarding, second]));

            expect(result).toEqual({
                [second]: "agent-files/key-1",
                [first]: "agent-files/key-0",
                [discarding]: "agent-files/key-2",
            });
            expect(Object.keys(result)).toEqual([second, first, discarding]);
            expect(cost.byTable).toEqual({ chatFiles: 1 });

            const empty = await measureDb(async () => await storageKeys(harness, []));

            expect(empty.result).toEqual({});
            expect(empty.cost.statements).toBe(0);
            expect(empty.cost.byTable.chatFiles).toBeUndefined();
        } finally {
            harness.close();
        }
    });
});
