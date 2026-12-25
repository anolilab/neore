/**
 * The GDPR export must contain EVERY message of every thread the user owns.
 *
 * It runs inside a workflow with no user identity. It used to read through the
 * public `listThreadsByUserId` / `listMessagesByThreadId`, which answer an
 * identity-less caller with an empty page — so exports shipped with no
 * conversations at all, and nothing noticed.
 *
 * 36 messages across three threads, deliberately past 25: a 12-row fixture
 * cannot tell a complete read from one capped at a default page size.
 */
import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";

import { listRetentionForExport } from "../chat/archive-retention";
import { listGuestLinksForExport, listGuestNotesForExport } from "../chat/guest-links";
import { listMadeSnapshotsForExport, listSnapshotsForExport, listSnapshotSlotsForExport, readSnapshotBody } from "../chat/snapshots";
import { listPinsForExport, listSharedPinRoutesForExport } from "../chat/pins/functions";
import { listMessagesByThreadIdAdmitted } from "../agent/messages";
import { listThreadSummariesForExport } from "../agent/thread-summaries";
import { getThreadInternal, listThreadsByUserIdInternal } from "../agent/threads";
import schema from "../schema";
import { collectConversations, collectMadeSnapshots, collectSharedPins, collectSnapshotPlaces, collectThreadCollections, collectThreadTags } from "./steps";

/**
 * The harness's `ctx.runQuery` takes the REGISTERED procedure object, not a
 * generated `{ __lunoraRef }`. Route `internal.<module>.<fn>` to the real
 * procedures so the step under test runs unmodified.
 */
const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

// The harness is one database for every shard, so a call to another shard runs in the harness under test.
const shard = vi.hoisted(() => {
    return { harness: undefined as any, unreachableThreadId: undefined as string | undefined };
});

vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: never, args: never) => {
            // A test can make one thread's owner shard unreachable.
            if (shard.unreachableThreadId !== undefined && (args as { threadId?: string }).threadId === shard.unreachableThreadId) {
                throw new Error("the owner's shard cannot be reached");
            }

            return await shard.harness.run(async (ctx: any) => await ctx.runQuery(reference, args));
        },
    };
});

const THREADS = 3;
const MESSAGES_PER_THREAD = 12;

const insertSnapshot = async (context: any, threadId: string, ownerId: string, tag: number) => {
    const bodyId = await context.db.insert("chatSnapshotBodies", { createdBy: ownerId, expiresAt: 4, messages: [], ownerId });

    await context.db.insert("chatSnapshots", {
        audience: "anyone",
        bodyId,
        createdAt: 3,
        createdBy: ownerId,
        expiresAt: 4,
        includesToolDetails: false,
        messageCount: tag,
        ownerId,
        threadId,
        tokenHash: `token-hash-${threadId}-${String(tag)}`,
    });
};

describe("collectConversations", () => {
    it("exports all messages of all the user's threads, and nobody else's", async () => {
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

        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                for (let t = 0; t < THREADS; t += 1) {
                    const threadId = await context.db.insert("threads", { status: "active", title: `Thread ${String(t)}`, userId: "user-1" });

                    if (t === 0) {
                        const linkId = await context.db.insert("threadGuestLinks", { createdAt: 0, expiresAt: 1, linkHash: "h", threadId, userId: "user-1" });

                        // More than one export page of them.
                        for (let n = 0; n < 101; n += 1) {
                            await context.db.insert("threadGuestMessages", {
                                createdAt: 0,
                                linkId,
                                status: "held",
                                text: "a guest note",
                                threadId,
                                userId: "user-1",
                            });
                        }

                        // The owner's note on a message, and a pin a collaborator made on the same thread: only the owner's comes out.
                        await context.db.insert("threadPins", {
                            createdAt: 7,
                            messageId: "t0-m1",
                            messageRole: "assistant",
                            note: "keep this",
                            selectedText: "t0-m1",
                            threadId,
                            updatedAt: 8,
                            userId: "user-1",
                        });

                        await context.db.insert("threadPins", { createdAt: 9, messageRole: "user", threadId, updatedAt: 9, userId: "user-2" });
                        await insertSnapshot(context, threadId, "user-1", 11);
                    } else if (t === 1) {
                        // More than one export page of snapshot links, read by owner.
                        for (let n = 0; n < 51; n += 1) {
                            await insertSnapshot(context, threadId, "user-1", n);
                        }

                        // A link no guest has written on yet is still the owner's data.
                        await context.db.insert("threadGuestLinks", { createdAt: 5, expiresAt: 6, linkHash: "h1", threadId, userId: "user-1" });
                    }

                    for (let m = 0; m < MESSAGES_PER_THREAD; m += 1) {
                        await context.db.insert("messages", {
                            // The first message of the first thread carries an imported display time.
                            ...(t === 0 && m === 0 && { createdAt: 1_600_000_000_000 }),
                            message: { content: `t${String(t)}-m${String(m)}`, role: m % 2 === 0 ? "user" : "assistant" },
                            order: m,
                            status: "success",
                            stepOrder: 0,
                            text: `t${String(t)}-m${String(m)}`,
                            threadId,
                            tool: false,
                            userId: "user-1",
                        });
                    }
                }

                const otherThread = await context.db.insert("threads", { status: "active", title: "Not mine", userId: "user-2" });

                await insertSnapshot(context, otherThread, "user-2", 99);

                await context.db.insert("messages", {
                    order: 0,
                    status: "success",
                    stepOrder: 0,
                    text: "someone else",
                    threadId: otherThread,
                    tool: false,
                    userId: "user-2",
                });
            });

            // Internal functions are unreachable from the harness's external
            // boundary, as in production — dispatch it the way the workflow does.
            const conversations = await harness.action(async (context: any) => await context.runAction(collectConversations, { userId: "user-1" }));
            const exported = conversations as { messages: { text?: string }[]; pins: unknown[]; thread: { title?: string } }[];

            expect(exported).toHaveLength(THREADS);
            expect(exported.flatMap((conversation) => conversation.messages)).toHaveLength(THREADS * MESSAGES_PER_THREAD);
            expect(exported.map((conversation) => conversation.thread.title)).not.toContain("Not mine");

            // The row has no role column; the export reads it from the stored UI message so a re-import can tell a reply that opens its own order from a prompt.
            const first = exported.find((conversation) => conversation.messages[0]?.text === "t0-m0");
            const roles = first?.messages.map((message) => (message as { role?: string }).role);
            const times = first?.messages.map((message) => (message as { createdAt?: number }).createdAt);

            expect(roles?.slice(0, 2)).toEqual(["user", "assistant"]);
            // A re-import keeps an imported message's source time; a row without one falls back to its creation time.
            expect(times?.[0]).toBe(1_600_000_000_000);
            expect(times?.[1]).toBeGreaterThan(1_600_000_000_000);
            // The notes guests left on the thread go with it.
            const guestNotes = (first as { guestNotes?: unknown[] } | undefined)?.guestNotes;

            expect(guestNotes).toHaveLength(101);
            // Every note whole, across both pages: its text and whether it is still held.
            expect(new Set(guestNotes?.map((note) => JSON.stringify(note)))).toEqual(
                new Set([JSON.stringify({ createdAt: 0, status: "held", text: "a guest note" })]),
            );
            // The owner's pins go with the thread: its note and the message it quotes, and not a collaborator's pin.
            expect(first?.pins).toStrictEqual([
                expect.objectContaining({ createdAt: 7, messageId: "t0-m1", messageRole: "assistant", note: "keep this", selectedText: "t0-m1" }),
            ]);
            expect(exported.find((conversation) => conversation.messages[0]?.text === "t1-m0")?.pins).toStrictEqual([]);
            // Each thread's links go with it, without their token hashes.
            expect((first as { guestLinks?: unknown[] } | undefined)?.guestLinks).toEqual([{ createdAt: 0, expiresAt: 1 }]);
            expect(exported.find((conversation) => conversation.messages[0]?.text === "t1-m0")).toMatchObject({ guestLinks: [{ createdAt: 5, expiresAt: 6 }] });

            // The snapshot links of each chat go with it, past one page of them, without their token hashes, and never another owner's.
            expect((first as { snapshots?: unknown[] } | undefined)?.snapshots).toEqual([
                { audience: "anyone", createdAt: 3, expiresAt: 4, includesToolDetails: false, messageCount: 11, messages: [] },
            ]);
            expect(
                (exported.find((conversation) => conversation.messages[0]?.text === "t1-m0") as { snapshots?: unknown[] } | undefined)?.snapshots,
            ).toHaveLength(51);
            expect(JSON.stringify(exported)).not.toContain("token-hash");

            for (const conversation of exported) {
                // Ascending, complete, in order.
                expect(conversation.messages.map((message) => message.text?.split("-", 2)[1])).toEqual(
                    Array.from({ length: MESSAGES_PER_THREAD }, (_unused, index) => `m${String(index)}`),
                );
            }
        } finally {
            harness.close();
        }
    });
    it("exports the frozen messages of a snapshot link within a budget, and says which links went without", async () => {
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

        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", { status: "active", title: "Shared", userId: "user-b" });

                // Nine links of about 1 MB each: eight fit the 8 MiB the export keeps for them, the ninth does not.
                for (let n = 0; n < 9; n += 1) {
                    const bodyId = await context.db.insert("chatSnapshotBodies", {
                        createdBy: "user-b",
                        expiresAt: 4,
                        messages: [{ createdAt: 1, id: "m0", parts: [{ text: "x".repeat(1_000_000), type: "text" }], role: "user" }],
                        ownerId: "user-b",
                    });

                    await context.db.insert("chatSnapshots", {
                        audience: "anyone",
                        bodyId,
                        createdAt: 3,
                        createdBy: "user-b",
                        expiresAt: 4,
                        includesToolDetails: false,
                        messageCount: 1,
                        ownerId: "user-b",
                        threadId,
                        title: "Title as frozen",
                        tokenHash: `token-hash-${String(n)}`,
                    });
                }
            });

            const exported = (await harness.action(async (context: any) => await context.runAction(collectConversations, { userId: "user-b" }))) as {
                snapshots: { contentOmitted?: boolean; messages?: unknown[]; title?: string }[];
            }[];
            const snapshots = exported[0]?.snapshots ?? [];

            expect(snapshots).toHaveLength(9);
            // The title the link froze, which is not the chat's current one.
            expect(snapshots.every((snapshot) => snapshot.title === "Title as frozen")).toBe(true);
            expect(snapshots.filter((snapshot) => snapshot.messages !== undefined)).toHaveLength(8);
            expect(snapshots.filter((snapshot) => snapshot.contentOmitted === true && snapshot.messages === undefined)).toHaveLength(1);
            expect(JSON.stringify(exported)).not.toContain("token-hash");
        } finally {
            harness.close();
        }
    });

    it("exports each thread's context summaries with it, and only that thread's", async () => {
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

        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const withSummary = await context.db.insert("threads", { status: "active", title: "Summarised", userId: "user-s" });
                const without = await context.db.insert("threads", { status: "active", title: "Short", userId: "user-s" });
                const row = async (threadId: string) =>
                    await context.db.insert("messages", {
                        message: { content: "hi", role: "user" },
                        order: 0,
                        status: "success",
                        stepOrder: 0,
                        text: "hi",
                        threadId,
                        tool: false,
                        userId: "user-s",
                    });

                await context.db.insert("threadContextSummaries", {
                    coveredCount: 50,
                    coveredUpToMessageId: await row(withSummary),
                    createdAt: 1_700_000_000_000,
                    summary: "The user planned a trip.",
                    taintedBy: ["web"],
                    threadId: withSummary,
                    userId: "user-s",
                });
                await row(without);
            });

            const exported = (await harness.action(async (context: any) => await context.runAction(collectConversations, { userId: "user-s" }))) as {
                contextSummaries?: { coveredCount: number; summary: string }[];
                thread: { title?: string };
            }[];

            expect(exported.find((conversation) => conversation.thread.title === "Summarised")?.contextSummaries).toMatchObject([
                { coveredCount: 50, summary: "The user planned a trip." },
            ]);
            expect(exported.find((conversation) => conversation.thread.title === "Short")?.contextSummaries).toStrictEqual([]);
        } finally {
            harness.close();
        }
    });

    it("exports each message's parent and each thread's active leaf, so a re-import can keep the active branch", async () => {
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

        const harness = lunoraTest(schema as never);

        try {
            const ids: Record<string, string> = {};

            await harness.run(async (context: any) => {
                // A prompt with two replies (a regenerate); the switcher points at the second.
                const threadId = await context.db.insert("threads", { status: "active", title: "Branched", userId: "user-b" });

                ids.thread = String(threadId);
                const prompt = await context.db.insert("messages", {
                    message: { content: "Plan", role: "user" },
                    order: 0,
                    status: "success",
                    stepOrder: 0,
                    text: "Plan",
                    threadId,
                    tool: false,
                    userId: "user-b",
                });
                const first = await context.db.insert("messages", {
                    message: { content: "A", role: "assistant" },
                    order: 0,
                    parentMessageId: prompt,
                    status: "success",
                    stepOrder: 1,
                    text: "A",
                    threadId,
                    tool: false,
                    userId: "user-b",
                });
                const second = await context.db.insert("messages", {
                    message: { content: "B", role: "assistant" },
                    order: 0,
                    parentMessageId: prompt,
                    status: "success",
                    stepOrder: 1,
                    text: "B",
                    threadId,
                    tool: false,
                    userId: "user-b",
                });

                await context.db.patch("threads", threadId, { activeLeafMessageId: second, snoozeChosenAt: 1000, snoozedUntil: 2000 });
                ids.first = String(first);
                ids.second = String(second);
                ids.prompt = String(prompt);

                const plain = await context.db.insert("threads", { status: "active", title: "Plain", userId: "user-b" });

                await context.db.insert("messages", {
                    message: { content: "Hi", role: "user" },
                    order: 0,
                    status: "success",
                    stepOrder: 0,
                    text: "Hi",
                    threadId: plain,
                    tool: false,
                    userId: "user-b",
                });
                ids.plain = String(plain);
            });

            const conversations = await harness.action(async (context: any) => await context.runAction(collectConversations, { userId: "user-b" }));
            const exported = conversations as {
                messages: { _id: string; parentMessageId?: string; text?: string }[];
                thread: { _id: string; activeLeafMessageId?: string; snoozeChosenAt?: number; snoozedUntil?: number; title?: string };
            }[];

            const branched = exported.find((conversation) => conversation.thread.title === "Branched");
            const plain = exported.find((conversation) => conversation.thread.title === "Plain");

            // The ids in the export resolve within the same export: the leaf and the parents name exported rows.
            expect(branched?.thread._id).toBe(ids.thread);
            expect(branched?.thread.activeLeafMessageId).toBe(ids.second);
            // The owner's snooze and its ordering stamp are their data too.
            expect(branched?.thread).toMatchObject({ snoozeChosenAt: 1000, snoozedUntil: 2000 });
            expect(branched?.messages.map((message) => message._id)).toEqual(expect.arrayContaining([ids.prompt, ids.first, ids.second]));
            expect(branched?.messages.find((message) => message._id === ids.first)?.parentMessageId).toBe(ids.prompt);
            expect(branched?.messages.find((message) => message._id === ids.second)?.parentMessageId).toBe(ids.prompt);
            expect(branched?.messages.find((message) => message._id === ids.prompt)?.parentMessageId).toBeUndefined();

            // A thread that never branched has no leaf, and its rows have no parent.
            expect(plain?.thread._id).toBe(ids.plain);
            expect(plain?.thread.activeLeafMessageId).toBeUndefined();
            expect(plain?.messages.every((message) => message.parentMessageId === undefined)).toBe(true);
        } finally {
            harness.close();
        }
    });
});

/**
 * A locked chat is the owner's own data-access right: the export carries its
 * title and every message, while the list stays a stub for clients. The lock
 * protects against someone using an already-signed-in browser, not against the
 * owner's export (plan note, GDPR open question 5). The export is only ever
 * built for the user the workflow names, so another user's locked chat stays out.
 */
describe("collectSharedPins", () => {
    it("reads a collaborator's pins on each thread they pinned, from the owner, after their grant is gone, and skips a pin with no route", async () => {
        registry.set("chat_pins_functions:listPinsForExport", listPinsForExport);
        registry.set("chat_pins_functions:listSharedPinRoutesForExport", listSharedPinRoutesForExport);

        const harness = lunoraTest(schema as never);

        shard.harness = harness;

        try {
            const threadId = await harness.run(async (context: any) => {
                const sharedThreadId = await context.db.insert("threads", {
                    mode: "text",
                    model: "gpt-4o",
                    status: "active",
                    title: "Shared",
                    userId: "user-owner",
                });

                await context.db.insert("threadPins", {
                    createdAt: 3,
                    messageId: "m-1",
                    messageRole: "assistant",
                    note: "collaborator note",
                    selectedText: "quoted",
                    threadId: sharedThreadId,
                    updatedAt: 4,
                    userId: "user-collab",
                });
                // The route outlives the grant: the collaborator holds no grant on this thread any more.
                await context.db.insert("sharedPinRoutes", { createdAt: 0, ownerId: "user-owner", threadId: sharedThreadId, userId: "user-collab" });

                // A pin written before routes were recorded has no route, so it is not found from here.
                const legacyThreadId = await context.db.insert("threads", {
                    mode: "text",
                    model: "gpt-4o",
                    status: "active",
                    title: "Legacy",
                    userId: "user-owner",
                });

                await context.db.insert("threadPins", {
                    createdAt: 5,
                    messageRole: "assistant",
                    note: "unrouted note",
                    threadId: legacyThreadId,
                    updatedAt: 5,
                    userId: "user-collab",
                });

                return sharedThreadId;
            });

            const shared = await harness.action(async (context: any) => await context.runAction(collectSharedPins, { userId: "user-collab" }));

            expect(shared).toStrictEqual([{ pins: [expect.objectContaining({ messageId: "m-1", note: "collaborator note" })], threadId }]);
        } finally {
            shard.harness = undefined;
            harness.close();
        }
    });

    it("lists a shared thread whose owner shard cannot be read as unreadable, and still exports the others", async () => {
        registry.set("chat_pins_functions:listPinsForExport", listPinsForExport);
        registry.set("chat_pins_functions:listSharedPinRoutesForExport", listSharedPinRoutesForExport);

        const harness = lunoraTest(schema as never);

        shard.harness = harness;

        try {
            const [readableId, unreachableId] = await harness.run(async (context: any) => {
                const ids: string[] = [];

                for (const title of ["Readable", "Unreachable"]) {
                    const threadId = await context.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title, userId: "user-owner" });

                    await context.db.insert("threadPins", {
                        createdAt: 3,
                        messageId: `m-${title}`,
                        messageRole: "assistant",
                        note: `${title} note`,
                        threadId,
                        updatedAt: 4,
                        userId: "user-collab",
                    });
                    await context.db.insert("sharedPinRoutes", { createdAt: 0, ownerId: "user-owner", threadId, userId: "user-collab" });
                    ids.push(threadId);
                }

                return ids;
            });

            shard.unreachableThreadId = unreachableId;

            const shared = await harness.action(async (context: any) => await context.runAction(collectSharedPins, { userId: "user-collab" }));

            expect(shared).toHaveLength(2);
            expect(shared).toContainEqual({ pins: [expect.objectContaining({ note: "Readable note" })], threadId: readableId });
            expect(shared).toContainEqual({ pins: [], threadId: unreachableId, unreadable: true });
        } finally {
            shard.unreachableThreadId = undefined;
            shard.harness = undefined;
            harness.close();
        }
    });
});

describe("collectConversations: a locked chat", () => {
    const LOCKED_TITLE = "Secret plan";

    const registerReaders = () => {
        registry.set("agent_messages:listMessagesByThreadIdAdmitted", listMessagesByThreadIdAdmitted);
        registry.set("agent_threads:listThreadsByUserIdInternal", listThreadsByUserIdInternal);
        registry.set("chat_archive_retention:listRetentionForExport", listRetentionForExport);
        registry.set("agent_threads:getThreadInternal", getThreadInternal);
        registry.set("gdpr_steps:collectThreadTags", collectThreadTags);
        registry.set("gdpr_steps:collectThreadCollections", collectThreadCollections);
        registry.set("agent_thread_summaries:listThreadSummariesForExport", listThreadSummariesForExport);
        registry.set("chat_guest_links:listGuestNotesForExport", listGuestNotesForExport);
        registry.set("chat_guest_links:listGuestLinksForExport", listGuestLinksForExport);
        registry.set("chat_snapshots:listSnapshotsForExport", listSnapshotsForExport);
        registry.set("chat_snapshots:readSnapshotBody", readSnapshotBody);
        registry.set("chat_pins_functions:listPinsForExport", listPinsForExport);
    };

    it("exports the owner's locked chat with its title and every message", async () => {
        registerReaders();

        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const threadId = await context.db.insert("threads", { lockedAt: 1_700_000_000_000, status: "active", title: LOCKED_TITLE, userId: "user-1" });

                for (let m = 0; m < 3; m += 1) {
                    await context.db.insert("messages", {
                        message: { content: `secret-${String(m)}`, role: "user" },
                        order: m,
                        status: "success",
                        stepOrder: 0,
                        text: `secret-${String(m)}`,
                        threadId,
                        tool: false,
                        userId: "user-1",
                    });
                }
            });

            const conversations = (await harness.action(async (context: any) => await context.runAction(collectConversations, { userId: "user-1" }))) as {
                messages: { text?: string }[];
                thread: { title?: string };
            }[];
            const locked = conversations.find((conversation) => conversation.thread.title === LOCKED_TITLE);

            expect(locked?.messages.map((message) => message.text)).toEqual(["secret-0", "secret-1", "secret-2"]);
        } finally {
            harness.close();
        }
    });

    it("does not export a locked chat to another user", async () => {
        registerReaders();

        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                await context.db.insert("threads", { lockedAt: 1_700_000_000_000, status: "active", title: LOCKED_TITLE, userId: "user-1" });
                await context.db.insert("threads", { status: "active", title: "Mine", userId: "user-2" });
            });

            const conversations = (await harness.action(async (context: any) => await context.runAction(collectConversations, { userId: "user-2" }))) as {
                thread: { title?: string };
            }[];

            expect(conversations.map((conversation) => conversation.thread.title)).toEqual(["Mine"]);
        } finally {
            harness.close();
        }
    });
});

describe("collectSnapshotPlaces", () => {
    it("exports the places a person holds, a claim that never became a link included, with no link, token or content", async () => {
        registry.set("chat_snapshots:listSnapshotSlotsForExport", listSnapshotSlotsForExport);

        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                // 50 places of the maker's: none has a link, as after creates that stopped between the claim and the insert.
                for (let slot = 0; slot < 50; slot += 1) {
                    await context.db.insert("chatSnapshotSlots", { claimedAt: 5, createdBy: "user-maker", expiresAt: 9, slot });
                }

                // Another maker's place is not this person's data.
                await context.db.insert("chatSnapshotSlots", { claimedAt: 5, createdBy: "user-other", expiresAt: 9, slot: 0 });
            });

            const places = (await harness.action(async (context: any) => await context.runAction(collectSnapshotPlaces, { userId: "user-maker" }))) as Record<
                string,
                unknown
            >[];

            expect(places).toHaveLength(50);
            expect(new Set(places.map((row) => row.slot)).size).toBe(50);
            expect(places.every((row) => row.claimedAt === 5 && row.expiresAt === 9)).toBe(true);
            expect(Object.keys(places[0] ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual(["claimedAt", "expiresAt", "id", "slot"]);
            expect(JSON.stringify(places)).not.toContain("user-other");
        } finally {
            harness.close();
        }
    });
});

describe("collectMadeSnapshots", () => {
    it("exports the links a person made on other people's chats, past one page, with no token, body or title", async () => {
        registry.set("chat_snapshots:listMadeSnapshotsForExport", listMadeSnapshotsForExport);

        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (context: any) => {
                const theirs = await context.db.insert("threads", { status: "active", title: "Their private chat", userId: "user-owner" });
                const mine = await context.db.insert("threads", { status: "active", title: "Mine", userId: "user-maker" });
                const link = async (threadId: string, ownerId: string, createdBy: string, tag: number) => {
                    const bodyId = await context.db.insert("chatSnapshotBodies", {
                        createdBy,
                        expiresAt: 4,
                        messages: [{ createdAt: 1, id: "m1", parts: [{ text: "the owner's words", type: "text" }], role: "user" }],
                        ownerId,
                    });

                    await context.db.insert("chatSnapshots", {
                        audience: "organization",
                        bodyId,
                        createdAt: 3,
                        createdBy,
                        expiresAt: 4,
                        includesToolDetails: true,
                        messageCount: tag,
                        organizationId: "org-1",
                        ownerId,
                        threadId,
                        title: "Their private chat",
                        tokenHash: `token-hash-${threadId}-${String(tag)}-${createdBy}`,
                    });
                };

                // More than two export pages of links the maker made on someone else's chat.
                for (let n = 0; n < 120; n += 1) {
                    await link(theirs, "user-owner", "user-maker", n);
                }

                // A link on the maker's own chat belongs to that conversation's export; one the owner made is the owner's.
                await link(mine, "user-maker", "user-maker", 500);
                await link(theirs, "user-owner", "user-owner", 600);
            });

            const made = (await harness.action(async (context: any) => await context.runAction(collectMadeSnapshots, { userId: "user-maker" }))) as Record<
                string,
                unknown
            >[];

            expect(made).toHaveLength(120);
            expect(new Set(made.map((row) => row.id)).size).toBe(120);
            expect(made.every((row) => row.audience === "organization" && row.createdAt === 3 && row.expiresAt === 4 && row.includesToolDetails === true)).toBe(
                true,
            );
            expect(Object.keys(made[0] ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual([
                "audience",
                "createdAt",
                "expiresAt",
                "id",
                "includesToolDetails",
                "messageCount",
                "threadId",
            ]);

            const text = JSON.stringify(made);

            expect(text).not.toContain("token-hash");
            expect(text).not.toContain("the owner's words");
            expect(text).not.toContain("Their private chat");
            expect(text).not.toContain("bodyId");
        } finally {
            harness.close();
        }
    });
});
