/**
 * A person's collections are their data: the export lists them and names each conversation's collection, and an erasure removes
 * them. A chat's `collectionId` leaves with the chat, so the export never carries a bare id.
 */
import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../../test/registered-api";

import { listMessagesByThreadIdAdmitted } from "../../agent/messages";
import { listThreadSummariesForExport } from "../../agent/thread-summaries";
import { listThreadsByUserIdInternal } from "../../agent/threads";
import { listRetentionForExport } from "../archive-retention";
import { listGuestLinksForExport, listGuestNotesForExport } from "../guest-links";
import { listPinsForExport } from "../pins/functions";
import { listSnapshotsForExport, readSnapshotBody } from "../snapshots";
import { BATCH } from "../../gdpr/batch";
import { collectConversations, collectThreadCollections, collectThreadTags } from "../../gdpr/steps";
import schema from "../../schema";
import { eraseThreadPinsAndTagsBatch } from "../gdpr";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("../../lib/cross-shard", () => {
    return { callOnShard: async () => [] };
});

const USER = "user-1";
const OTHER = "user-2";

const registerExportReaders = () => {
    registry.set("agent_messages:listMessagesByThreadIdAdmitted", listMessagesByThreadIdAdmitted);
    registry.set("agent_threads:listThreadsByUserIdInternal", listThreadsByUserIdInternal);
    registry.set("chat_archive_retention:listRetentionForExport", listRetentionForExport);
    registry.set("gdpr_steps:collectThreadTags", collectThreadTags);
    registry.set("gdpr_steps:collectThreadCollections", collectThreadCollections);
    registry.set("agent_thread_summaries:listThreadSummariesForExport", listThreadSummariesForExport);
    registry.set("chat_guest_links:listGuestNotesForExport", listGuestNotesForExport);
    registry.set("chat_guest_links:listGuestLinksForExport", listGuestLinksForExport);
    registry.set("chat_snapshots:listSnapshotsForExport", listSnapshotsForExport);
    registry.set("chat_snapshots:readSnapshotBody", readSnapshotBody);
    registry.set("chat_pins_functions:listPinsForExport", listPinsForExport);
};

describe("the export", () => {
    it("lists the person's own collections, and nobody else's", async () => {
        registerExportReaders();

        const harness = lunoraTest(schema as never);

        try {
            await harness.run((async (context: any) => {
                await context.db.insert("threadCollections", {
                    color: "teal",
                    createdAt: 1,
                    icon: "rocket",
                    name: "Release",
                    pinnedAt: 5,
                    tinted: true,
                    updatedAt: 2,
                    userId: USER,
                });
                await context.db.insert("threadCollections", { color: "red", createdAt: 3, name: "Backend", updatedAt: 4, userId: USER });
                await context.db.insert("threadCollections", { color: "blue", createdAt: 1, name: "Not mine", updatedAt: 1, userId: OTHER });
            }) as never);

            const exported = await harness.action((async (context: any) => await context.runQuery(collectThreadCollections, { userId: USER })) as never);

            expect((exported as { name: string }[]).map((collection) => collection.name)).toEqual(["Release", "Backend"]);
            expect(exported).toMatchObject([{ color: "teal", icon: "rocket", pinnedAt: 5, tinted: true }, { color: "red" }]);
            expect(JSON.stringify(exported)).not.toContain("Not mine");
            expect((exported as Record<string, unknown>[])[1] ?? {}).not.toHaveProperty("pinnedAt");
        } finally {
            harness.close();
        }
    });

    it("names each conversation's collection, and leaves a chat in none without one", async () => {
        registerExportReaders();

        const harness = lunoraTest(schema as never);

        try {
            await harness.run((async (context: any) => {
                const collectionId = await context.db.insert("threadCollections", { color: "teal", createdAt: 1, name: "Release", updatedAt: 2, userId: USER });

                await context.db.insert("threads", { collectionId, status: "active", title: "Filed", userId: USER });
                await context.db.insert("threads", { status: "active", title: "Loose", userId: USER });
            }) as never);

            const conversations = (await harness.action(
                (async (context: any) => await context.runAction(collectConversations, { userId: USER })) as never,
            )) as { thread: { collection?: string; title?: string } }[];
            const byTitle = Object.fromEntries(conversations.map((conversation) => [conversation.thread.title, conversation.thread]));

            expect(byTitle["Filed"]?.collection).toBe("Release");
            expect(byTitle["Loose"]).not.toHaveProperty("collection", expect.any(String));
            // The id itself means nothing to the person: it is not in the export.
            expect(JSON.stringify(conversations)).not.toContain("collectionId");
        } finally {
            harness.close();
        }
    });
});

describe("the erasure", () => {
    it("removes the person's collections and only theirs, in batches until none are left", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run((async (context: any) => {
                // More than one batch of them: the cap is a procedure's rule, not the table's, so a row written past it still goes.
                for (let index = 0; index < BATCH + 5; index += 1) {
                    await context.db.insert("threadCollections", {
                        color: "gray",
                        createdAt: index,
                        name: `Collection ${index}`,
                        updatedAt: index,
                        userId: USER,
                    });
                }

                await context.db.insert("threadCollections", { color: "gray", createdAt: 1, name: "Kept", updatedAt: 1, userId: OTHER });
            }) as never);

            let batches = 0;
            let more = true;

            while (more) {
                const { hasMore } = (await harness.run((async (context: any) => await eraseThreadPinsAndTagsBatch(context, USER)) as never)) as {
                    hasMore: boolean;
                };

                more = hasMore;
                batches += 1;
            }

            const left = (await harness.run((async (context: any) => await context.db.query("threadCollections").collect()) as never)) as {
                name: string;
            }[];

            expect(batches).toBe(2);
            expect(left.map((collection) => collection.name)).toEqual(["Kept"]);
        } finally {
            harness.close();
        }
    });
});
