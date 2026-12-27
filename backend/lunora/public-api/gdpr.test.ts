import { lunoraTest } from "@lunora/testing";
import { describe, expect, it } from "vitest";

import { schemaWithShardedTables } from "../lib/test-schema";
import { browserExportPrefix, browserExportUserPrefix } from "../browser/export-pages";
import { deleteObjectsUnder } from "../browser/gdpr";
import {
    assembleRevocationsStep,
    completeUploadOnce,
    createPartBuffer,
    revocationsExportFileName,
    type RevocationAssemblyState,
    revocationsExportObjectKey,
    writeRevocationsFile,
} from "./export-pages";
import {
    collectEventWebhookRevocationsForExport,
    collectEventWebhooksForExport,
    collectMcpEventsForExport,
    deleteRevocationsExportFile,
    deleteUserMcpEvents,
    expireRevocationsExportFile,
    EXPORT_EVENT_BYTES,
    EXPORT_REVOCATION_PAGE,
    MAX_EXPORT_EVENTS,
    stopIfRunStopped,
} from "./gdpr";

const BATCH = 200;

describe("collectEventWebhooksForExport", () => {
    it("exports the owner's hosts and each subscription's fields, and never the secret, the key hash or the key", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("eventWebhookHosts", { createdAt: 1, host: "hooks.example.com", userId: "user" });
                await context.db.insert("eventWebhookSubscriptions", {
                    argumentsKey: "{}",
                    createdAt: 2,
                    expiresAt: 3,
                    id: "sub_1",
                    keyHash: "hash-1",
                    minTimestamp: 0,
                    name: "run.completed",
                    principal: "key-1",
                    scanSeq: 0,
                    secretCiphertext: "ciphertext",
                    subscriptionLifetime: "life-1",
                    updatedAt: 2,
                    url: "https://hooks.example.com/neore",
                    userId: "user",
                });
                await context.db.insert("eventWebhookDeliveries", {
                    attempts: 1,
                    createdAt: 4,
                    eventId: "evt-1",
                    firstAttemptAt: 0,
                    keyHash: "hash-1",
                    kind: "event",
                    lastError: "",
                    leaseUntil: 0,
                    name: "run.completed",
                    nextAttemptAt: 4,
                    seq: 7,
                    status: "pending",
                    subscriptionLifetime: "life-1",
                    timestamp: 4,
                    updatedAt: 5,
                    userId: "user",
                    webhookId: "msg_1",
                });
                await context.db.insert("eventWebhookVerifications", {
                    createdAt: 6,
                    principal: "key-1",
                    url: "https://hooks.example.com/neore",
                    userId: "user",
                    verifiedUntil: 9,
                });
            });

            const exported = await harness.run(async (context: any) => await context.runQuery(collectEventWebhooksForExport, { userId: "user" }));

            expect(exported).toStrictEqual({
                deliveries: [
                    {
                        attempts: 1,
                        createdAt: 4,
                        eventId: "evt-1",
                        kind: "event",
                        lastError: "",
                        name: "run.completed",
                        seq: 7,
                        status: "pending",
                        timestamp: 4,
                        updatedAt: 5,
                    },
                ],
                deliveriesTruncated: false,
                hosts: [{ createdAt: 1, host: "hooks.example.com" }],
                hostsTruncated: false,
                subscriptions: [{ argumentsKey: "{}", createdAt: 2, expiresAt: 3, name: "run.completed", url: "https://hooks.example.com/neore" }],
                verifications: [{ createdAt: 6, principal: "key-1", url: "https://hooks.example.com/neore", verifiedUntil: 9 }],
                verificationsTruncated: false,
            });
        } finally {
            harness.close();
        }
    });
});

describe("collectEventWebhookRevocationsForExport", () => {
    it("exports a removed host's name and removal time, and only the owner's", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("eventWebhookRevocations", { createdAt: 42, host: "gone.example.com", userId: "user" });
                await context.db.insert("eventWebhookRevocations", { createdAt: 43, host: "other.example.com", userId: "someone-else" });
            });

            const exported = await harness.run(async (context: any) => await context.runQuery(collectEventWebhookRevocationsForExport, { userId: "user" }));

            expect(exported).toStrictEqual({ cursor: null, revocations: [{ host: "gone.example.com", revokedAt: 42 }] });
        } finally {
            harness.close();
        }
    });

    it("hands back a cursor past one page, and the second page holds the rest, so none is dropped", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < EXPORT_REVOCATION_PAGE + 5; index += 1) {
                    await context.db.insert("eventWebhookRevocations", { createdAt: index, host: `gone-${String(index)}.example.com`, userId: "user" });
                }
            });

            const first = (await harness.run(async (context: any) => await context.runQuery(collectEventWebhookRevocationsForExport, { userId: "user" }))) as {
                cursor: string | null;
                revocations: { host: string }[];
            };

            expect(first.revocations).toHaveLength(EXPORT_REVOCATION_PAGE);
            expect(first.cursor).not.toBeNull();

            const second = (await harness.run(
                async (context: any) => await context.runQuery(collectEventWebhookRevocationsForExport, { cursor: first.cursor, userId: "user" }),
            )) as { cursor: string | null; revocations: { host: string }[] };

            expect(second.revocations).toHaveLength(5);
            expect(second.cursor).toBeNull();
            expect(new Set([...first.revocations, ...second.revocations].map((row) => row.host)).size).toBe(EXPORT_REVOCATION_PAGE + 5);
        } finally {
            harness.close();
        }
    });
});

describe("collectEventWebhooksForExport hosts past one page", () => {
    it("exports every host, across pages, without saying it was cut", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 501; index += 1) {
                    await context.db.insert("eventWebhookHosts", { createdAt: index, host: `host-${index}.example.com`, userId: "user" });
                }
            });

            const exported = (await harness.run(async (context: any) => await context.runQuery(collectEventWebhooksForExport, { userId: "user" }))) as {
                hosts: unknown[];
                hostsTruncated: boolean;
            };

            expect(exported.hosts).toHaveLength(501);
            expect(exported.hostsTruncated).toBe(false);
        } finally {
            harness.close();
        }
    });
});

describe("collectMcpEventsForExport", () => {
    it("stops the scan at the read budget, so rows past it are never read", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);
        // Newest 950 rows are about 9 KiB each: the 8 MiB read budget runs out near row 920, before the oldest 50 are reached. Those
        // are tiny, and the byte budget still has room for them, so a scan that reads past the read budget would keep them.
        const big = JSON.stringify({ blob: "x".repeat(9000) });
        const tiny = JSON.stringify({ blob: "t" });

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < 1000; index += 1) {
                    const isTiny = index < 50;

                    await context.db.insert("mcpEvents", {
                        createdAt: 1,
                        data: isTiny ? tiny : big,
                        eventId: isTiny ? `run:tiny-${String(index)}` : `run:big-${String(index)}`,
                        name: "run.completed",
                        seq: index + 1,
                        timestamp: 1,
                        userId: "user",
                    });
                }
            });

            const { events, truncated } = (await harness.run(
                async (context: any) => await context.runQuery(collectMcpEventsForExport, { userId: "user" }),
            )) as { events: { eventId: string }[]; truncated: boolean };

            expect(truncated).toBe(true);
            expect(events.length).toBeGreaterThan(0);
            expect(events.every((event) => event.eventId.startsWith("run:big-"))).toBe(true);
        } finally {
            harness.close();
        }
    });

    it("keeps the newest events, oldest first, and says the history was cut past the cap", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < MAX_EXPORT_EVENTS + 1; index += 1) {
                    await context.db.insert("mcpEvents", {
                        createdAt: 1,
                        data: "{}",
                        eventId: `run:${index}`,
                        name: "run.completed",
                        seq: index + 1,
                        timestamp: 1,
                        userId: "user",
                    });
                }
            });

            const { events, truncated } = (await harness.run(
                async (context: any) => await context.runQuery(collectMcpEventsForExport, { userId: "user" }),
            )) as { events: { seq: number }[]; truncated: boolean };

            expect(truncated).toBe(true);
            expect(events).toHaveLength(MAX_EXPORT_EVENTS);
            // The oldest (seq 1) is the one left out; the kept run is seq 2 to the newest, in order.
            expect(events[0]?.seq).toBe(2);
            expect(events.at(-1)?.seq).toBe(MAX_EXPORT_EVENTS + 1);
        } finally {
            harness.close();
        }
    });

    it("returns every page of the user's events, and no other user's", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < BATCH + 1; index += 1) {
                    await context.db.insert("mcpEvents", {
                        createdAt: 1,
                        data: "{}",
                        eventId: `run:${index}`,
                        name: "run.completed",
                        seq: index + 1,
                        timestamp: 1,
                        userId: "user",
                    });
                }

                await context.db.insert("mcpEvents", {
                    createdAt: 1,
                    data: "{}",
                    eventId: "run:stranger",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "stranger",
                });
            });

            const { events } = (await harness.run(async (context: any) => await context.runQuery(collectMcpEventsForExport, { userId: "user" }))) as {
                events: { eventId: string }[];
            };

            expect(events).toHaveLength(BATCH + 1);
            expect(events.some((event) => event.eventId === "run:stranger")).toBe(false);
        } finally {
            harness.close();
        }
    });

    it("leaves out an event larger than the whole budget, and says the history was cut", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: 1,
                    data: "x".repeat(EXPORT_EVENT_BYTES + 1024),
                    eventId: "run:huge",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "user",
                });
            });

            const { events, truncated } = (await harness.run(
                async (context: any) => await context.runQuery(collectMcpEventsForExport, { userId: "user" }),
            )) as { events: { seq: number }[]; truncated: boolean };

            expect(events).toStrictEqual([]);
            expect(truncated).toBe(true);
        } finally {
            harness.close();
        }
    });

    it("keeps the newest events that fit the byte budget, and says the rest was cut", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            // Each payload is about 300 KB, so only the newest one fits the budget.
            const payload = "x".repeat(300 * 1024);

            await harness.run(async (context: any) => {
                for (let seq = 1; seq <= 3; seq += 1) {
                    await context.db.insert("mcpEvents", {
                        createdAt: 1,
                        data: payload,
                        eventId: `run:${String(seq)}`,
                        name: "run.completed",
                        seq,
                        timestamp: 1,
                        userId: "user",
                    });
                }
            });

            const { events, truncated } = (await harness.run(
                async (context: any) => await context.runQuery(collectMcpEventsForExport, { userId: "user" }),
            )) as { events: { seq: number }[]; truncated: boolean };

            expect(events.map((event) => event.seq)).toStrictEqual([3]);
            expect(truncated).toBe(true);
            expect(payload.length * 3).toBeGreaterThan(EXPORT_EVENT_BYTES);
        } finally {
            harness.close();
        }
    });

    it("counts a payload's escaped size, so one that doubles when written is cut even though its raw bytes fit", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            // Each quote is one byte raw but two once JSON escapes it: 300 K raw, about 600 K written, over the budget.
            const payload = '"'.repeat(300 * 1024);

            await harness.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: 1,
                    data: payload,
                    eventId: "run:quoted",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "user",
                });
            });

            const { events, truncated } = (await harness.run(
                async (context: any) => await context.runQuery(collectMcpEventsForExport, { userId: "user" }),
            )) as { events: { seq: number }[]; truncated: boolean };

            expect(payload.length).toBeLessThan(EXPORT_EVENT_BYTES);
            expect(events).toStrictEqual([]);
            expect(truncated).toBe(true);
        } finally {
            harness.close();
        }
    });

    it("leaves out the oversized newest event and keeps the older ones that fit, saying the history was cut", async () => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("mcpEvents", {
                    createdAt: 1,
                    data: "{}",
                    eventId: "run:small",
                    name: "run.completed",
                    seq: 1,
                    timestamp: 1,
                    userId: "user",
                });
                await context.db.insert("mcpEvents", {
                    createdAt: 2,
                    data: "x".repeat(EXPORT_EVENT_BYTES + 1024),
                    eventId: "run:huge",
                    name: "run.completed",
                    seq: 2,
                    timestamp: 2,
                    userId: "user",
                });
            });

            const { events, truncated } = (await harness.run(
                async (context: any) => await context.runQuery(collectMcpEventsForExport, { userId: "user" }),
            )) as { events: { seq: number }[]; truncated: boolean };

            expect(events.map((event) => event.seq)).toStrictEqual([1]);
            expect(truncated).toBe(true);
        } finally {
            harness.close();
        }
    });
});

describe("deleteUserMcpEvents", () => {
    it.each([
        { events: BATCH, firstHasMore: false, remainingAfterFirst: 0, watermarksAfterFirst: 0 },
        { events: BATCH + 1, firstHasMore: true, remainingAfterFirst: 1, watermarksAfterFirst: 1 },
    ])("reports more only while rows remain, for a log of $events events", async ({ events, firstHasMore, remainingAfterFirst, watermarksAfterFirst }) => {
        const harness = lunoraTest(schemaWithShardedTables([]) as never);

        try {
            await harness.run(async (context: any) => {
                for (let index = 0; index < events; index += 1) {
                    await context.db.insert("mcpEvents", {
                        createdAt: 1,
                        data: "{}",
                        eventId: `run:${index}`,
                        name: "run.completed",
                        seq: index + 1,
                        timestamp: 1,
                        userId: "user",
                    });
                }

                await context.db.insert("mcpEventWatermarks", { seq: events, userId: "user" });
            });

            const remaining = async (table: "mcpEvents" | "mcpEventWatermarks"): Promise<number> =>
                (await harness.run(async (context: any) => {
                    const { page } = await context.db[table].findMany({ limit: 1000, where: { userId: "user" } });

                    return page.length;
                })) as number;

            const first = (await harness.run(async (context: any) => await context.runMutation(deleteUserMcpEvents, { userId: "user" }))) as {
                hasMore: boolean;
            };

            expect(first.hasMore).toBe(firstHasMore);
            expect(await remaining("mcpEvents")).toBe(remainingAfterFirst);
            expect(await remaining("mcpEventWatermarks")).toBe(watermarksAfterFirst);

            if (firstHasMore) {
                const second = (await harness.run(async (context: any) => await context.runMutation(deleteUserMcpEvents, { userId: "user" }))) as {
                    hasMore: boolean;
                };

                expect(second.hasMore).toBe(false);
                expect(await remaining("mcpEvents")).toBe(0);
                expect(await remaining("mcpEventWatermarks")).toBe(0);
            }
        } finally {
            harness.close();
        }
    });
});

describe("the removed-hosts file", () => {
    const row = (index: number) => {
        return { host: `gone-${String(index)}.example.com`, revokedAt: index };
    };

    it("holds every row of more pages than any old cap, in order, as one valid JSON file, written a page at a time", async () => {
        const pages = 130;
        const readPage = async (page: number): Promise<string> => JSON.stringify({ revocations: [row(page * 2), row(page * 2 + 1)] });
        const chunks: string[] = [];
        const parts: Uint8Array[] = [];
        // Parts of exactly 1 KiB here, to see the file leave in several parts rather than one.
        const buffer = createPartBuffer(1024, async (bytes) => {
            parts.push(bytes);
        });

        const written = await writeRevocationsFile(readPage, pages, async (text) => {
            chunks.push(text);
            await buffer.append(text);
        });

        await buffer.finish();

        expect(written).toBe(pages * 2);
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.slice(0, -1).every((part) => part.byteLength === 1024)).toBe(true);
        expect(parts.at(-1)!.byteLength).toBeLessThanOrEqual(1024);

        const file = JSON.parse(parts.map((part) => new TextDecoder().decode(part)).join("")) as {
            eventWebhookRevocations: { host: string; revokedAt: number }[];
        };

        expect(file.eventWebhookRevocations).toHaveLength(pages * 2);
        expect(file.eventWebhookRevocations.map((entry) => entry.revokedAt)).toStrictEqual(Array.from({ length: pages * 2 }, (_value, index) => index));
        // No single append held the file: the largest is one page of rows.
        expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThan(200);
    });

    it("is an empty list when there are no rows", async () => {
        const out: string[] = [];

        await writeRevocationsFile(
            async () => JSON.stringify({ revocations: [] }),
            1,
            async (text) => {
                out.push(text);
            },
        );

        expect(JSON.parse(out.join(""))).toStrictEqual({ eventWebhookRevocations: [] });
    });

    it("is stored where account erasure deletes it, and outside the run prefix the export's own cleanup deletes", async () => {
        const key = revocationsExportObjectKey("user-1", "request-1");
        const objects = new Set([`${browserExportPrefix("user-1", "run-1")}event-webhook-revocations-0.json`, "gdpr-exports/other.json", key]);
        const storage = {
            delete: async (object: string) => objects.delete(object),
            list: async (prefix: string) => {
                return {
                    objects: [...objects]
                        .filter((object) => object.startsWith(prefix))
                        .map((object) => {
                            return { key: object };
                        }),
                };
            },
        };

        // The run's cleanup leaves it, as it must: the file is the download.
        await deleteObjectsUnder(storage, browserExportPrefix("user-1", "run-1"));
        expect(objects.has(key)).toBe(true);

        // Account erasure deletes everything under the user's prefix.
        await deleteObjectsUnder(storage, browserExportUserPrefix("user-1"));
        expect(objects.has(key)).toBe(false);
        expect(objects.has("gdpr-exports/other.json")).toBe(true);
    });

    it("assembles across steps, with a page group smaller than the page count and parts of exactly the part size, and every row is in the file", async () => {
        const pages = 23;
        const partBytes = 256;
        const groupSize = 5;
        const rowOf = (index: number) => {
            return { host: `gone-${String(index)}.example.com`, revokedAt: index };
        };
        const carries = new Map<number, Uint8Array>();
        const uploaded: Uint8Array[] = [];
        let whole: Uint8Array | undefined;
        let completed: string | undefined;
        const reads: number[] = [];
        const io = {
            complete: async (uploadId: string) => {
                completed = uploadId;
            },
            readCarry: async (page: number) => carries.get(page) ?? null,
            readPage: async (page: number) => {
                reads.push(page);

                return JSON.stringify({ revocations: [rowOf(page * 2), rowOf(page * 2 + 1)] });
            },
            storeWhole: async (bytes: Uint8Array) => {
                whole = bytes;
            },
            uploadPart: async (uploadId: string | undefined, partNumber: number, bytes: Uint8Array) => {
                uploaded[partNumber - 1] = bytes;

                return { etag: `etag-${String(partNumber)}`, partNumber, uploadId: uploadId ?? "upload-1" };
            },
            writeCarry: async (page: number, bytes: Uint8Array) => {
                carries.set(page, bytes);
            },
        };
        let state: RevocationAssemblyState = { parts: [], written: 0 };
        let fromPage = 0;
        let steps = 0;

        for (;;) {
            const result = await assembleRevocationsStep(io, { fromPage, groupSize, pages, partBytes, state });

            steps += 1;
            state = result.state;
            fromPage = result.nextPage;

            if (result.done) {
                break;
            }
        }

        // More than one step, none reading more than its group, every page read once.
        expect(steps).toBe(Math.ceil(pages / groupSize));
        expect(reads).toStrictEqual(Array.from({ length: pages }, (_value, index) => index));
        expect(completed).toBe("upload-1");
        expect(whole).toBeUndefined();
        // Every part but the last is exactly the part size.
        expect(uploaded.slice(0, -1).every((part) => part.byteLength === partBytes)).toBe(true);
        expect(state.parts.map((part) => part.partNumber)).toStrictEqual(uploaded.map((_part, index) => index + 1));

        const text = uploaded.map((part) => new TextDecoder().decode(part)).join("");
        const file = JSON.parse(text) as { eventWebhookRevocations: { revokedAt: number }[] };

        expect(file.eventWebhookRevocations.map((entry) => entry.revokedAt)).toStrictEqual(Array.from({ length: pages * 2 }, (_value, index) => index));
    });

    it("writes a file that never reaches one part in a single store", async () => {
        let whole: Uint8Array | undefined;
        const result = await assembleRevocationsStep(
            {
                complete: async () => {},
                readCarry: async () => null,
                readPage: async () => JSON.stringify({ revocations: [{ host: "a.example.com", revokedAt: 1 }] }),
                storeWhole: async (bytes) => {
                    whole = bytes;
                },
                uploadPart: async () => {
                    throw new Error("no part expected");
                },
                writeCarry: async () => {},
            },
            { fromPage: 0, pages: 1, state: { parts: [], written: 0 } },
        );

        expect(result.done).toBe(true);
        expect(JSON.parse(new TextDecoder().decode(whole))).toStrictEqual({ eventWebhookRevocations: [{ host: "a.example.com", revokedAt: 1 }] });
    });

    it("keeps the published file when a retried append reaches the guard after the request completed, and deletes it for a cancelled one", async () => {
        const key = revocationsExportObjectKey("user-1", "request-1");
        const run = async (status: string): Promise<{ deleted: string[]; error: unknown }> => {
            const deleted: string[] = [];
            const ctx = {
                runQuery: async (_reference: unknown, args: { requestId?: string }) => (args.requestId === undefined ? true : { status, userId: "user-1" }),
                storage: {
                    delete: async (object: string) => {
                        deleted.push(object);
                    },
                },
            };
            let error: unknown;

            try {
                await stopIfRunStopped(ctx as never, key, "request-1:instance-2", "user-1", true);
            } catch (error_) {
                error = error_;
            }

            return { deleted, error };
        };

        const completed = await run("completed");

        expect(completed.deleted).toStrictEqual([]);
        expect(completed.error).toBeDefined();

        const cancelled = await run("cancelled");

        expect(cancelled.deleted).toStrictEqual([key]);
    });

    it("names the file the same in the export and in its object, and keeps that name under the user's prefix", () => {
        const key = revocationsExportObjectKey("user-1", "request-1");

        expect(key.endsWith(`/${revocationsExportFileName("request-1")}`)).toBe(true);
        expect(revocationsExportFileName("request-1")).toBe("removed-callback-hosts-request-1.json");
    });

    it("counts a completion that failed after it took effect as done, and throws any other failure", async () => {
        await expect(
            completeUploadOnce(
                async () => {
                    throw new Error("answer lost");
                },
                async () => true,
            ),
        ).resolves.toBeUndefined();
        await expect(
            completeUploadOnce(
                async () => {
                    throw new Error("no such upload");
                },
                async () => false,
            ),
        ).rejects.toThrow("no such upload");
    });

    it("ends a replay of the last step at the finished object, without reading or uploading again", async () => {
        const reads: number[] = [];
        const uploads: number[] = [];
        const result = await assembleRevocationsStep(
            {
                alreadyComplete: async () => true,
                complete: async () => {
                    throw new Error("must not complete twice");
                },
                readCarry: async () => null,
                readPage: async (page) => {
                    reads.push(page);

                    return "{}";
                },
                storeWhole: async () => {
                    throw new Error("must not store twice");
                },
                uploadPart: async (_uploadId, partNumber) => {
                    uploads.push(partNumber);

                    return { etag: "e", partNumber, uploadId: "u" };
                },
                writeCarry: async () => {},
            },
            { fromPage: 40, pages: 41, state: { parts: [{ etag: "e", partNumber: 1 }], uploadId: "u", written: 5 } },
        );

        expect(result.done).toBe(true);
        expect(reads).toStrictEqual([]);
        expect(uploads).toStrictEqual([]);
    });
});

type Handler = { handler: (ctx: unknown, args: unknown) => Promise<unknown> };

const NOW_MS = Date.now();

/** A fake action context: the request row the query returns, the objects in storage, and the calls the action made. */
const revocationsContext = (request: Record<string, unknown> | null, present: boolean, rejectDelete = false) => {
    const deleted: string[] = [];
    const cleared: unknown[] = [];
    const ctx = {
        runMutation: async (_reference: unknown, args: unknown) => {
            cleared.push(args);

            return null;
        },
        runQuery: async () => request,
        storage: {
            delete: async (key: string) => {
                if (rejectDelete) {
                    throw new Error("storage unavailable");
                }

                deleted.push(key);
            },
            getMetadata: async () => (present ? { size: 1 } : null),
        },
    };

    return { cleared, ctx, deleted };
};

const expired = { expiresAt: NOW_MS - 1000, revocationsStorageId: "r/key.json", status: "completed", userId: "user" };

describe("expireRevocationsExportFile", () => {
    it("clears the reference only after storage confirms the delete", async () => {
        const { cleared, ctx, deleted } = revocationsContext(expired, true);

        await (expireRevocationsExportFile as unknown as Handler).handler(ctx, { requestId: "request-1" });

        expect(deleted).toStrictEqual(["r/key.json"]);
        expect(cleared).toStrictEqual([{ requestId: "request-1", revocationsStorageId: "r/key.json" }]);
    });

    it("treats an absent object as deleted", async () => {
        const { cleared, ctx, deleted } = revocationsContext(expired, false);

        await (expireRevocationsExportFile as unknown as Handler).handler(ctx, { requestId: "request-1" });

        expect(deleted).toStrictEqual([]);
        expect(cleared).toHaveLength(1);
    });

    it("keeps the reference when storage rejects the delete, so the next sweep retries", async () => {
        const { cleared, ctx } = revocationsContext(expired, true, true);

        await expect((expireRevocationsExportFile as unknown as Handler).handler(ctx, { requestId: "request-1" })).rejects.toMatchObject({
            code: "SERVICE_UNAVAILABLE",
            message: "file storage failed",
        });
        expect(cleared).toStrictEqual([]);
    });

    it("touches nothing for a request that has not expired or is not completed", async () => {
        for (const request of [{ ...expired, expiresAt: NOW_MS + 100_000 }, { ...expired, status: "processing" }, null]) {
            const { cleared, ctx, deleted } = revocationsContext(request, true);

            await (expireRevocationsExportFile as unknown as Handler).handler(ctx, { requestId: "request-1" });

            expect(deleted).toStrictEqual([]);
            expect(cleared).toStrictEqual([]);
        }
    });
});

describe("deleteRevocationsExportFile", () => {
    const key = revocationsExportObjectKey("user", "request-1");

    it("deletes the derived object of a failed, cancelled or timed-out request", async () => {
        for (const status of ["failed", "cancelled"]) {
            const { ctx, deleted } = revocationsContext({ status, userId: "user" }, true);

            await (deleteRevocationsExportFile as unknown as Handler).handler(ctx, { requestId: "request-1", userId: "user" });

            expect(deleted).toStrictEqual([key]);
        }
    });

    it("deletes the object of a request that is gone", async () => {
        const { ctx, deleted } = revocationsContext(null, true);

        await (deleteRevocationsExportFile as unknown as Handler).handler(ctx, { requestId: "request-1", userId: "user" });

        expect(deleted).toStrictEqual([key]);
    });

    it("keeps the object of a completed request, and of one in flight", async () => {
        for (const status of ["completed", "processing", "pending"]) {
            const { ctx, deleted } = revocationsContext({ status, userId: "user" }, true);

            await (deleteRevocationsExportFile as unknown as Handler).handler(ctx, { requestId: "request-1", userId: "user" });

            expect(deleted).toStrictEqual([]);
        }
    });

    it("fails when storage rejects the delete", async () => {
        const { ctx } = revocationsContext({ status: "failed", userId: "user" }, true, true);

        await expect((deleteRevocationsExportFile as unknown as Handler).handler(ctx, { requestId: "request-1", userId: "user" })).rejects.toMatchObject({
            code: "SERVICE_UNAVAILABLE",
            message: "file storage failed",
        });
    });
});
