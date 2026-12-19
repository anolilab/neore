/**
 * A reply paused on a request keeps its saved secret references through the pause (a consumer tool set to `ask`
 * resumes the run). When the person walks away from that pause the ciphertext goes at once instead of waiting out
 * its 24 hours: Stop with nothing live, a new message that moves the conversation past the request, and a Stop
 * that lands before a queued continuation started.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../../../test/registered-api";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../../../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../../../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const queuedJobs = vi.hoisted(() => [] as { args: Record<string, any> }[]);

vi.mock("../../../lib/job-queue", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../../lib/job-queue")>()),
        enqueueJob: vi.fn(async (_ref: unknown, args: Record<string, any>) => {
            queuedJobs.push({ args });
        }),
    };
});

// `lib/encryption` reads the key when it loads.
const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { default: schema } = await import("../../../schema");
const { createStreamWithMessage } = await import("../index");
const { stopActiveForThread } = await import("./library");
const { resumeClaimedRun } = await import("../../lib/tool-approval-resume");
const { recordPendingToolApprovals } = await import("../../tool-permissions");
const { discardSecretsOfThread } = await import("../../request-secret");
const { storeRequestedSecret } = await import("../../lib/secret-requests");

const OWNER = "user-owner";
const CONFIG = {
    autoMediaEnrichment: false,
    instructions: "system prompt",
    mcpServerNames: [],
    model: "test-model",
    replyKey: "stream-A",
    researchDepth: "balanced" as const,
    searchMode: "chat",
    shouldAutoContinue: true,
    startedBy: OWNER,
    toolNames: ["requestSecret"],
};

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);

/** An assistant row that asks for `approvalId` on a call of `toolName`, the way the run saves it. */
const insertRequestMessage = async (approvalId: string, toolName = "requestSecret") =>
    await run(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: {
                    content: [
                        { input: {}, toolCallId: `call-${approvalId}`, toolName, type: "tool-call" },
                        { approvalId, toolCallId: `call-${approvalId}`, type: "tool-approval-request" },
                    ],
                    role: "assistant",
                },
                order: 1,
                status: "success",
                stepOrder: 0,
                threadId,
                userId: OWNER,
            }),
    );

const insertSnapshot = async (
    status: "approved" | "pending",
    replyKey: string,
    streamId?: string,
    approvalId = `appr-${replyKey}-${status}`,
    secretRequest?: boolean,
) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("toolApprovalRuns", {
                approvalId,
                config: { ...CONFIG, replyKey },
                createdAt: Date.now(),
                status,
                ...(secretRequest !== undefined && { secretRequest }),
                ...(streamId !== undefined && { streamId }),
                threadId,
                userId: OWNER,
            }),
    );

/** A pending request as the pause writer stores it now: with the indexed `replyKey` field. */
const insertKeyedSnapshot = async (status: "approved" | "pending", replyKey: string, approvalId: string, secretRequest = false) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("toolApprovalRuns", {
                approvalId,
                config: { ...CONFIG, replyKey },
                createdAt: Date.now(),
                replyKey,
                secretRequest,
                status,
                threadId,
                userId: OWNER,
            }),
    );

const insertStream = async (status: "done" | "streaming", runClaimedAt?: number, messageId = "prompt") =>
    await run(
        async (ctx) =>
            await ctx.db.insert("persistentStreams", {
                expiresAt: Date.now() + 60_000,
                messageId,
                status,
                streamingConfig: { contentType: "text", model: "m" },
                threadId,
                userId: OWNER,
                ...(runClaimedAt !== undefined && { runClaimedAt }),
            }),
    );

const storeSecret = async (replyKey: string) =>
    await run(
        async (ctx) =>
            await storeRequestedSecret(ctx, {
                approvalId: `appr-${replyKey}`,
                label: "L",
                now: Date.now(),
                replyKey,
                threadId: threadId as never,
                use: { kind: "provider_key", provider: "openai" },
                userId: OWNER,
                value: "sk-live-0123456789-supersecret",
            }),
    );

/** Whether the reference still holds its ciphertext. */
const holdsValue = async (ref: string): Promise<boolean> =>
    await run(async (ctx) => {
        const rows: { encryptedValue?: string; ref: string }[] = await ctx.db.query("requestedSecrets").collect();

        return rows.find((row) => row.ref === ref)?.encryptedValue !== undefined;
    });

/** Records, into `sink`, every `toolApprovalRuns` read made on `ctx` from here on: a query's index, or "findMany" for a batched lookup. */
const recordApprovalIndexes = (ctx: any, sink: (string | undefined)[], rowsRead?: { count: number }) => {
    const findMany = ctx.db.toolApprovalRuns.findMany.bind(ctx.db.toolApprovalRuns);

    ctx.db.toolApprovalRuns.findMany = (...parameters: unknown[]) => {
        sink.push("findMany");

        return findMany(...parameters);
    };

    const query = ctx.db.query.bind(ctx.db);

    ctx.db.query = (table: string) => {
        const builder = query(table);

        if (table !== "toolApprovalRuns") {
            return builder;
        }

        const slot = sink.length;

        sink.push(undefined);

        const withIndex = builder.withIndex.bind(builder);

        builder.withIndex = (index: string, ...rest: unknown[]) => {
            sink[slot] = index;

            const indexed = withIndex(index, ...rest);

            // The rows each indexed read returns, so a lookup that drops its key predicate and reads the thread's rows shows.
            for (const method of ["collect", "first", "take"] as const) {
                const original = indexed[method].bind(indexed);

                indexed[method] = async (...parameters: unknown[]) => {
                    const result = await original(...parameters);

                    if (rowsRead !== undefined) {
                        rowsRead.count += Array.isArray(result) ? result.length : Number(result !== null && result !== undefined);
                    }

                    return result;
                };
            }

            return indexed;
        };

        return builder;
    };
};

beforeAll(async () => {
    registerModule(registry, "chat_streaming_persistent_library", await import("./library"));
    registerModule(registry, "chat_tool_permissions", await import("../../tool-permissions"));
}, 60_000);

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = await run(async (ctx) => await ctx.db.insert("threads", { model: "m", status: "active", title: "t", userId: OWNER }));
});

afterEach(() => {
    harness.close();
});

describe("a paused reply that is abandoned", () => {
    it("loses its saved reference when Stop is pressed with nothing live, and another reply's is kept", async () => {
        const paused = await storeSecret("stream-A");
        const approvedElsewhere = await storeSecret("stream-B");

        await insertSnapshot("pending", "stream-A");
        await insertSnapshot("approved", "stream-B");
        await insertStream("done", Date.now());

        const reads: (string | undefined)[] = [];

        await run(async (ctx) => {
            recordApprovalIndexes(ctx, reads);

            return await ctx.runMutation(stopActiveForThread, { threadId });
        });

        // What the stop read, before this test's own reads below (the recorder stays on the harness's ctx).
        const stopReads = [...reads];

        expect(await holdsValue(paused)).toBe(false);
        expect(await holdsValue(approvedElsewhere)).toBe(true);
        // With nothing live the cleanup reads the pending set once, and looks up no reply key.
        expect(stopReads).toEqual(["by_threadId_status_createdAt"]);
    });

    it("keeps it while a claimed live reply is stopped through its own run, which drops its references when it ends", async () => {
        const live = String(await insertStream("streaming", Date.now()));
        const ref = await storeSecret(live);

        await insertSnapshot("pending", live);

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

        expect(await holdsValue(ref)).toBe(true);
    });

    it("drops a stopped paused reply's references although another reply is live", async () => {
        const paused = String(await insertStream("done", Date.now(), "prompt-A"));
        const live = String(await insertStream("streaming", Date.now(), "prompt-B"));
        const stopped = await storeSecret(paused);
        const running = await storeSecret(live);

        await insertSnapshot("pending", paused, paused);

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { messageId: "prompt-A", threadId }));

        expect(await holdsValue(stopped)).toBe(false);
        expect(await holdsValue(running)).toBe(true);
    });

    it("does not read the approval history when a claimed run is stopped by its id and nothing is paused on a request", async () => {
        const live = String(await insertStream("streaming", Date.now(), "prompt"));

        for (let index = 0; index < 26; index += 1) {
            await insertSnapshot("approved", live, live, `appr-history-${index}`);
        }

        // The index of every approval-table query the stop's own transaction makes: a read of the thread's whole history
        // (`by_threadId`, or no index) counts, whoever reads it. Only the pending lookup and a point read by id remain.
        const approvalIndexes: (string | undefined)[] = [];
        const stoppedRun = await run(async (ctx) => {
            recordApprovalIndexes(ctx, approvalIndexes);

            return await ctx.runMutation(stopActiveForThread, { streamId: live, threadId });
        });

        expect(stoppedRun).toBe(true);
        expect(approvalIndexes.toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual(["by_approvalId", "by_threadId_status_createdAt"]);

        const stopped = await run(async (ctx) => await ctx.db.persistentStreams.findFirst({ where: { _id: live as never } }));

        expect(stopped?.status).toBe("done");
    });

    it("stops an unclaimed approval continuation under its original reply's key and leaves a sibling reply's request and ciphertext alone", async () => {
        const original = String(await insertStream("done", Date.now(), "prompt"));
        const sibling = String(await insertStream("done", Date.now(), "prompt"));
        const continuation = String(await insertStream("streaming", undefined, "prompt"));
        const own = await storeSecret(original);
        const other = await storeSecret(sibling);

        // The answered request started the continuation; the pause's other request is still pending under the original key.
        await insertSnapshot("approved", original, continuation, "appr-answered");
        await insertSnapshot("pending", original, undefined, "appr-own-pending", true);
        await insertSnapshot("pending", sibling, undefined, "appr-sibling-pending", true);

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { streamId: continuation, threadId }));

        const snapshots: { approvalId: string; resolvedBy?: string; status: string }[] = await run(
            async (ctx) => await ctx.db.query("toolApprovalRuns").collect(),
        );
        const byApproval = (approvalId: string) => snapshots.find((row) => row.approvalId === approvalId);

        expect(byApproval("appr-own-pending")).toMatchObject({ status: "denied" });
        expect(await holdsValue(own)).toBe(false);
        expect(byApproval("appr-sibling-pending")).toMatchObject({ status: "pending" });
        expect(byApproval("appr-sibling-pending")).not.toHaveProperty("resolvedBy");
        expect(await holdsValue(other)).toBe(true);
    });

    const newMessage = async (sink: (string | undefined)[]) =>
        await run(async (ctx) => {
            recordApprovalIndexes(ctx, sink);

            return await ctx.runMutation(createStreamWithMessage, {
                messageId: "m2",
                streamingConfig: { contentType: "text", model: "m" },
                threadId,
                userId: OWNER,
            });
        });

    it("keeps the references of live continuations on every page of live streams, in one send", async () => {
        const first = await storeSecret("stream-A");
        const second = await storeSecret("stream-B");
        const abandoned = await storeSecret("stream-C");

        await insertSnapshot("pending", "stream-A");
        await insertSnapshot("pending", "stream-B");
        // A third candidate no live stream continues keeps the set from emptying, so the walk reads both pages whatever their order.
        await insertSnapshot("pending", "stream-C");

        // 51 live streams (a page of 50 and one more) span two pages: the continuations of the first two candidates are on either.
        await insertSnapshot("approved", "stream-A", String(await insertStream("streaming", Date.now())), "appr-cont-A");

        for (let index = 0; index < 49; index += 1) {
            await insertStream("streaming", Date.now());
        }

        await insertSnapshot("approved", "stream-B", String(await insertStream("streaming", Date.now())), "appr-cont-B");

        const lookups: (string | undefined)[] = [];

        await newMessage(lookups);

        expect(await holdsValue(first)).toBe(true);
        expect(await holdsValue(second)).toBe(true);
        expect(await holdsValue(abandoned)).toBe(false);
        // One lookup per page of 50 live streams (two pages), not one per stream.
        expect(lookups.filter((index) => index === "findMany")).toHaveLength(2);
    });

    it("stops looking up live streams' reply keys once every candidate reply has a live run", async () => {
        const ref = await storeSecret("stream-A");

        await insertSnapshot("pending", "stream-A");

        // 51 live streams cross a page of 50. Two of them continue the one candidate reply, so one is on the first page whatever
        // the order, and the walk stops after that page; the other 49 streams have no snapshot.
        for (let index = 0; index < 2; index += 1) {
            await insertSnapshot("approved", "stream-A", String(await insertStream("streaming", Date.now())), `appr-cont-${index}`);
        }

        for (let index = 0; index < 49; index += 1) {
            await insertStream("streaming", Date.now());
        }

        const lookups: (string | undefined)[] = [];

        await newMessage(lookups);

        expect(await holdsValue(ref)).toBe(true);
        expect(lookups.filter((index) => index === "findMany")).toHaveLength(1);
    });

    it("reads only the stopped reply's pending requests when a stop names a run among many unrelated pending ones", async () => {
        const live = String(await insertStream("streaming", undefined, "prompt"));
        const own = await storeSecret(live);

        await insertKeyedSnapshot("pending", live, "appr-own-pending", true);

        for (let index = 0; index < 26; index += 1) {
            await insertKeyedSnapshot("pending", `other-${index}`, `appr-other-${index}`, true);
        }

        const reads: (string | undefined)[] = [];
        const rowsRead = { count: 0 };

        await run(async (ctx) => {
            recordApprovalIndexes(ctx, reads, rowsRead);

            return await ctx.runMutation(stopActiveForThread, { streamId: live, threadId });
        });

        // What the stop read, before this test's own reads below (the recorder stays on the harness's ctx).
        const stopReads = [...reads];
        const stopRows = rowsRead.count;

        const snapshots: { approvalId: string; status: string }[] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(snapshots.find((row) => row.approvalId === "appr-own-pending")).toMatchObject({ status: "denied" });
        expect(snapshots.filter((row) => row.status === "pending")).toHaveLength(26);
        expect(await holdsValue(own)).toBe(false);
        // Exactly these approval-table reads, and no broad one (not `by_threadId`, not an unindexed scan): the stop's own `take(1)`
        // probe of pending requests, the point read by approval id in the goal cleanup, the stopped stream's reply key by its id, and the
        // reply's rows through the reply-key index twice (rows with the key, then rows without the field).
        expect(stopReads.toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
            "by_approvalId",
            "by_threadId_status_createdAt",
            "by_threadId_status_replyKey",
            "by_threadId_status_replyKey",
            "by_threadId_streamId",
        ]);
        // And they return only the probe's one row and the stopped reply's own: the 26 unrelated pending requests are never read.
        expect(stopRows).toBe(2);
    });

    it("indexes a pause reached again by a legacy continuation under the continuation's stream, and its stop clears that request", async () => {
        queuedJobs.length = 0;

        const keyless: Omit<typeof CONFIG, "replyKey"> & { replyKey?: string } = { ...CONFIG, replyKey: undefined };
        // A snapshot from before reply keys: no `config.replyKey`, no `streamId` yet.
        const runId = await run(
            async (ctx) =>
                await ctx.db.insert("toolApprovalRuns", {
                    approvalId: "appr-legacy",
                    config: keyless,
                    createdAt: Date.now(),
                    status: "approved",
                    threadId,
                    userId: OWNER,
                }),
        );
        const continuation = await run(
            async (ctx) =>
                await resumeClaimedRun(ctx, { approvalId: "appr-legacy", approved: true, config: keyless, ownerId: OWNER, runId, threadId: threadId as never }),
        );

        // The queued continuation runs under the stream's own key, the one a pause it reaches again records.
        const queued = queuedJobs.at(-1)?.args.config;

        expect(queued).toMatchObject({ replyKey: continuation });

        const ref = await storeSecret(continuation);

        await run(
            async (ctx) =>
                await ctx.runMutation(recordPendingToolApprovals, {
                    approvalIds: ["appr-renewed"],
                    config: queued,
                    secretApprovalIds: ["appr-renewed"],
                    threadId,
                    userId: OWNER,
                }),
        );

        const rows: { approvalId: string; replyKey?: string; status: string }[] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(rows.find((row) => row.approvalId === "appr-renewed")).toMatchObject({ replyKey: continuation, status: "pending" });

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { streamId: continuation, threadId }));

        const stopped = await run(async (ctx) => await ctx.db.persistentStreams.findFirst({ where: { _id: continuation as never } }));

        expect(stopped?.status).toBe("done");

        const after: { approvalId: string; status: string }[] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(after.find((row) => row.approvalId === "appr-renewed")).toMatchObject({ status: "denied" });
        expect(await holdsValue(ref)).toBe(false);
    });

    it("keys the secret an answer saved for a keyless snapshot to the continuation, so a stop by its id clears the ciphertext", async () => {
        const keyless: Omit<typeof CONFIG, "replyKey"> & { replyKey?: string } = { ...CONFIG, replyKey: undefined };
        const runId = await run(
            async (ctx) =>
                await ctx.db.insert("toolApprovalRuns", {
                    approvalId: "appr-keyless",
                    config: keyless,
                    createdAt: Date.now(),
                    status: "approved",
                    threadId,
                    userId: OWNER,
                }),
        );
        // The answer saves the value before the continuation's stream exists, with no key to give it.
        const ref = await run(
            async (ctx) =>
                await storeRequestedSecret(ctx, {
                    approvalId: "appr-keyless",
                    label: "L",
                    now: Date.now(),
                    threadId: threadId as never,
                    use: { kind: "provider_key", provider: "openai" },
                    userId: OWNER,
                    value: "sk-live-0123456789-supersecret",
                }),
        );
        const continuation = await run(
            async (ctx) =>
                await resumeClaimedRun(ctx, {
                    approvalId: "appr-keyless",
                    approved: true,
                    config: keyless,
                    ownerId: OWNER,
                    runId,
                    threadId: threadId as never,
                }),
        );

        const rows: { ref: string; replyKey?: string }[] = await run(async (ctx) => await ctx.db.query("requestedSecrets").collect());

        expect(rows.find((row) => row.ref === ref)?.replyKey).toBe(continuation);
        expect(await holdsValue(ref)).toBe(true);

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { streamId: continuation, threadId }));

        expect(await holdsValue(ref)).toBe(false);
    });

    it("abandons the stopped replies' pending requests when the named prompt matches no live reply", async () => {
        await insertStream("done", Date.now(), "old-prompt");

        const live = String(await insertStream("streaming", undefined, "prompt-B"));
        const ref = await storeSecret(live);

        await insertSnapshot("pending", live, undefined, "appr-live", true);

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { messageId: "old-prompt", threadId }));

        const snapshots: { approvalId: string; status: string }[] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(snapshots.find((snapshot) => snapshot.approvalId === "appr-live")?.status).toBe("denied");
        expect(await holdsValue(ref)).toBe(false);
    });

    it("keeps a sibling continuation's references when one run sharing the reply key ends", async () => {
        const first = String(await insertStream("streaming", Date.now()));
        const second = String(await insertStream("streaming", Date.now()));
        const ref = await storeSecret("stream-A");

        await insertSnapshot("approved", "stream-A", first, "appr-1");
        await insertSnapshot("approved", "stream-A", second, "appr-2");

        await run(async (ctx) => await ctx.runMutation(discardSecretsOfThread, { streamId: first, threadId: threadId as never }));

        expect(await holdsValue(ref)).toBe(true);

        await run(async (ctx) => await ctx.db.patch("persistentStreams", second as never, { status: "done" }));
        await run(async (ctx) => await ctx.runMutation(discardSecretsOfThread, { streamId: first, threadId: threadId as never }));

        expect(await holdsValue(ref)).toBe(false);
    });

    it("loses it when a new message moves the conversation past the request", async () => {
        const ref = await storeSecret("stream-A");

        await insertSnapshot("pending", "stream-A");
        await run(
            async (ctx) =>
                await ctx.runMutation(createStreamWithMessage, {
                    messageId: "m2",
                    streamingConfig: { contentType: "text", model: "m" },
                    threadId,
                    userId: OWNER,
                }),
        );

        expect(await holdsValue(ref)).toBe(false);
    });

    it("loses it when Stop lands before the queued continuation started, which claimStreamRun would refuse", async () => {
        const ref = await storeSecret("stream-A");
        const continuation = await insertStream("streaming");

        await insertSnapshot("approved", "stream-A", continuation);

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

        expect(await holdsValue(ref)).toBe(false);
    });

    it("keeps the references of a reply whose continuation is live while another request of the same pause stays pending", async () => {
        const ref = await storeSecret("stream-A");
        const continuation = await insertStream("streaming", Date.now());

        await insertSnapshot("pending", "stream-A");
        await insertSnapshot("approved", "stream-A", continuation);
        await run(
            async (ctx) =>
                await ctx.runMutation(createStreamWithMessage, {
                    messageId: "m2",
                    streamingConfig: { contentType: "text", model: "m" },
                    threadId,
                    userId: OWNER,
                }),
        );

        expect(await holdsValue(ref)).toBe(true);
    });

    it("clears only the paused replies' references in one pass and leaves a reply that was not paused", async () => {
        const first = await storeSecret("stream-A");
        const second = await storeSecret("stream-B");
        const other = await storeSecret("stream-C");

        await insertSnapshot("pending", "stream-A");
        await insertSnapshot("pending", "stream-B");
        await insertSnapshot("approved", "stream-C");

        const { discardPausedThreadSecrets } = await import("../../lib/secret-requests");
        const dropped = await run(async (ctx) => await discardPausedThreadSecrets(ctx, { threadId: threadId as never }));

        expect(dropped).toBe(2);
        expect(await holdsValue(first)).toBe(false);
        expect(await holdsValue(second)).toBe(false);
        expect(await holdsValue(other)).toBe(true);
    });

    it("loses only the stopped prompt's references when Stop names a prompt with nothing live", async () => {
        const streamA = String(await insertStream("done", Date.now(), "prompt-A"));
        const streamB = String(await insertStream("done", Date.now(), "prompt-B"));
        const stopped = await storeSecret(streamA);
        const paused = await storeSecret(streamB);

        await insertSnapshot("pending", streamA, streamA);
        await insertSnapshot("pending", streamB, streamB);
        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { messageId: "prompt-A", threadId }));

        expect(await holdsValue(stopped)).toBe(false);
        expect(await holdsValue(paused)).toBe(true);
    });

    it("denies the abandoned pause's requests and reads a late spend as abandoned", async () => {
        const ref = await storeSecret("stream-A");

        await insertRequestMessage("appr-stream-A-pending");
        await insertSnapshot("pending", "stream-A");
        await run(
            async (ctx) =>
                await ctx.runMutation(createStreamWithMessage, {
                    messageId: "m2",
                    streamingConfig: { contentType: "text", model: "m" },
                    threadId,
                    userId: OWNER,
                }),
        );

        const [snapshot] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(snapshot).toMatchObject({ resolvedBy: "abandoned", status: "denied" });

        const { takeRequestedSecret } = await import("../../lib/secret-requests");
        const spend = await run(
            async (ctx) => await takeRequestedSecret(ctx, { kind: "provider_key", now: Date.now(), ref, startedBy: OWNER, threadId, userId: OWNER }),
        );

        expect(spend).toStrictEqual({ ok: false, status: "abandoned" });
    });

    it("leaves a plain tool approval answerable when its paused reply is stopped, although its references go", async () => {
        const ref = await storeSecret("stream-A");

        await insertRequestMessage("appr-stream-A-pending", "mcp_files__read");
        await insertSnapshot("pending", "stream-A");
        await insertStream("done", Date.now());

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

        const [snapshot] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(snapshot).toMatchObject({ status: "pending" });
        expect(await holdsValue(ref)).toBe(false);
    });

    describe.each([
        { claimed: false, keepsValue: false },
        { claimed: true, keepsValue: true },
    ])("Stop of a reply whose continuation is live (claimed: $claimed)", ({ claimed, keepsValue }) => {
        it("denies the other secret request of the reply and keeps only what a claimed run settles", async () => {
            const continuation = String(await insertStream("streaming", claimed ? Date.now() : undefined));
            const ref = await storeSecret("stream-A");

            await insertRequestMessage("answered");
            await insertRequestMessage("other");
            await insertSnapshot("approved", "stream-A", continuation, "answered");
            await insertSnapshot("pending", "stream-A", undefined, "other");

            await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

            const runs = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

            expect(runs.find((row: { approvalId: string }) => row.approvalId === "other")).toMatchObject({ resolvedBy: "abandoned", status: "denied" });
            expect(await holdsValue(ref)).toBe(keepsValue);
        });
    });

    it("keeps the ciphertext of the other continuation of one pause when an unclaimed one is stopped by its prompt", async () => {
        const stopped = String(await insertStream("streaming", undefined, "prompt-A"));
        const other = String(await insertStream("streaming", Date.now(), "prompt-B"));
        const ref = await storeSecret("stream-A");

        await insertSnapshot("approved", "stream-A", stopped, "one");
        await insertSnapshot("approved", "stream-A", other, "two");

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { messageId: "prompt-A", threadId }));

        expect(await holdsValue(ref)).toBe(true);
    });

    it("keeps the ciphertext until a claimed continuation settles when Stop ends every continuation of one pause", async () => {
        const unclaimed = String(await insertStream("streaming", undefined, "prompt-A"));
        const claimed = String(await insertStream("streaming", Date.now(), "prompt-B"));
        const ref = await storeSecret("stream-A");

        await insertSnapshot("approved", "stream-A", unclaimed, "one");
        await insertSnapshot("approved", "stream-A", claimed, "two");

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

        expect(await holdsValue(ref)).toBe(true);
    });

    it("finds an old pending secret request below more than 40 newer rows", async () => {
        const ref = await storeSecret("stream-A");

        await insertRequestMessage("appr-stream-A-pending");
        await insertSnapshot("pending", "stream-A");

        for (let index = 0; index < 60; index += 1) {
            await insertRequestMessage(`newer-${index}`, "mcp_files__read");
        }

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

        const [snapshot] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(snapshot).toMatchObject({ resolvedBy: "abandoned", status: "denied" });
        expect(await holdsValue(ref)).toBe(false);
    });

    it("reads a late spend as abandoned after a stopped unclaimed continuation, with another secret request pending", async () => {
        const continuation = String(await insertStream("streaming"));
        const ref = await storeSecret("stream-A");

        await insertRequestMessage("other");
        await insertSnapshot("approved", "stream-A", continuation, "answered");
        await insertSnapshot("pending", "stream-A", undefined, "other");

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

        const { takeRequestedSecret } = await import("../../lib/secret-requests");
        const spend = await run(
            async (ctx) => await takeRequestedSecret(ctx, { kind: "provider_key", now: Date.now(), ref, startedBy: OWNER, threadId, userId: OWNER }),
        );

        expect(spend).toStrictEqual({ ok: false, status: "abandoned" });
    });

    it("denies a request the snapshot marks as a secret without reading any message", async () => {
        const ref = await storeSecret("stream-A");

        await insertSnapshot("pending", "stream-A", undefined, "marked", true);
        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

        const [snapshot] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(snapshot).toMatchObject({ resolvedBy: "abandoned", status: "denied" });
        expect(await holdsValue(ref)).toBe(false);
    });

    it("does not page through the history because of a leftover plain approval", async () => {
        await insertSnapshot("pending", "stream-A", undefined, "plain", false);

        for (let index = 0; index < 120; index += 1) {
            await insertRequestMessage(`newer-${index}`, "mcp_files__read");
        }

        const { discardPausedThreadSecrets } = await import("../../lib/secret-requests");
        const reads: string[] = [];

        await run(async (ctx) => {
            const db = new Proxy(ctx.db, {
                get: (target, property, receiver) =>
                    property === "query"
                        ? (table: string) => {
                              reads.push(table);

                              return target.query(table);
                          }
                        : Reflect.get(target, property, receiver),
            });

            await discardPausedThreadSecrets({ db } as never, { threadId: threadId as never });
        });

        expect(reads).not.toContain("messages");

        const [snapshot] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(snapshot).toMatchObject({ status: "pending" });
    });

    it("reads at most a few pages of history to classify a snapshot that predates the marker", async () => {
        await insertRequestMessage("legacy");
        await insertSnapshot("pending", "stream-A", undefined, "legacy");

        for (let index = 0; index < 400; index += 1) {
            await insertRequestMessage(`newer-${index}`, "mcp_files__read");
        }

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

        const [snapshot] = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(snapshot).toMatchObject({ status: "pending" });
    });
});
