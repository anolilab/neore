/**
 * The Events log, its sequence watermark, the Events webhook subscriptions, their queued deliveries and verification cache, in account
 * deletion (`gdpr/workflows/deletion-workflow.ts`, step "delete-user-mcp-events"). The account export carries the Events log
 * (`gdpr/workflows/export-workflow.ts`, step "collect-mcp-events") and the webhook hosts, subscriptions, deliveries and verifications
 * (step "collect-event-webhooks"). The log holds the owner's run and approval events; the subscriptions hold their callback URLs and
 * encrypted secrets, which the export leaves out. All are erased in batches, and the workflow calls again while `hasMore` says so.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { browserExportUserPrefix } from "../browser/export-pages";
import { withDependency } from "../lib/dependency";
import { MAX_LENGTH } from "../lib/validators";
import { endSubscription } from "./event-webhook-end";
import { assembleRevocationsStep, completeUploadOnce, REVOCATION_PART_BYTES, revocationsExportObjectKey, revocationsExportPageKey } from "./export-pages";
import { MAX_SUBSCRIPTIONS } from "./events-webhook";
import { readStoredObject, readStoredText } from "../lib/storage-read";

/** Host rows read per page of the account export. */
const EXPORT_HOST_PAGE = 100;

/** The most host rows one export reads: a named ceiling, past which the export says it stopped (`hostsTruncated`). */
const MAX_EXPORT_HOSTS = 5000;

/** Revocation rows one export step reads. The export workflow calls again from the cursor until the last page. */
export const EXPORT_REVOCATION_PAGE = 500;

const BATCH = 200;

/**
 * Rows the export reads per page. Whole rows are read, and a stored payload is at most `MAX_EVENT_PAYLOAD_BYTES` (`events-log.ts`,
 * 16 KiB), so a page holds at most 25 such rows at once, about 400 KiB.
 */
const EXPORT_PAGE = 25;

/**
 * The most events the export carries: the newest. A step result and the export file's dispatch body are each Lunora's 1 MiB, so a
 * longer history is cut, and the section says so (`truncated`), as a long browser history is cut in its export section.
 */
export const MAX_EXPORT_EVENTS = 500;

/** The bytes of event payloads the export carries, so the section stays well inside the 1 MiB step result and dispatch body. */
export const EXPORT_EVENT_BYTES = 512 * 1024;

/**
 * The rows one export may read, kept or skipped. An event left out for its size is still read, so a log of oversized events must not
 * keep the export step reading its whole history: past this the read stops, and the section says it was cut.
 */
export const EXPORT_SCAN_LIMIT = 1000;

/**
 * The bytes of event rows one export may read, kept or skipped, as the export serializes them. Stored payloads run to 16 KiB, so the row
 * limit alone lets one query read about 16 MiB; this matches the poll's read budget, so the section is cut before the transaction's limit.
 */
export const EXPORT_READ_BUDGET = 8 * 1024 * 1024;

/**
 * The user's newest Events, up to {@link MAX_EXPORT_EVENTS}, oldest first, for the export. The data is the event's stored payload,
 * as recorded: the thread it concerns and its outcome or request, never a secret.
 */
export const collectMcpEventsForExport = internalQuery
    .input({ userId: v.string() })
    .output(
        v.object({
            events: v.array(
                v.object({ createdAt: v.number(), data: v.string(), eventId: v.string(), name: v.string(), seq: v.number(), timestamp: v.number() }),
            ),
            truncated: v.boolean(),
        }),
    )
    .query(async ({ args: { userId }, ctx }) => {
        // Newest first, a page at a time. Each row is measured against the byte budget as it is read, so the rows held at once are
        // one page and the kept ones, never the whole history. A stored payload is at most `MAX_EVENT_PAYLOAD_BYTES`
        // (`events-log.ts`), and the byte budget (`EXPORT_EVENT_BYTES`) is what bounds the section.
        const encoder = new TextEncoder();
        const newest: Doc<"mcpEvents">[] = [];
        let bytes = 0;
        let read = 0;
        let truncated = false;
        let cursor: string | undefined;
        let more = true;
        let scanned = 0;

        while (more) {
            const result = await ctx.db.mcpEvents.findMany({
                consistency: "primary",
                cursor,
                limit: EXPORT_PAGE,
                orderBy: [{ seq: "desc" }],
                where: { userId },
            });

            for (const row of result.page) {
                // A row past the cap, or past the scan limit, exists, so the history was cut: the read stops there.
                if (newest.length === MAX_EXPORT_EVENTS || scanned === EXPORT_SCAN_LIMIT) {
                    truncated = true;
                    more = false;
                    break;
                }

                scanned += 1;

                // Measured as the export writes the event: JSON escapes quotes, backslashes and control characters, so their raw
                // bytes understate the size.
                const shaped = { createdAt: row.createdAt, data: row.data, eventId: row.eventId, name: row.name, seq: row.seq, timestamp: row.timestamp };
                const size = encoder.encode(JSON.stringify(shaped)).byteLength;

                // Every row read counts, kept or skipped. Past the read budget the scan stops, and the section says it was cut.
                if (read + size > EXPORT_READ_BUDGET) {
                    truncated = true;
                    more = false;
                    break;
                }

                read += size;

                // An event that does not fit is left out, and the older ones that do fit are still kept: the section never exceeds the
                // budget, and the gap it leaves is what `truncated` says.
                if (bytes + size > EXPORT_EVENT_BYTES) {
                    truncated = true;
                    continue;
                }

                bytes += size;
                newest.push(row);
            }

            cursor = result.isDone ? undefined : (result.continueCursor ?? undefined);
            more &&= cursor !== undefined;
        }

        return {
            events: newest.toReversed().map((row) => {
                return { createdAt: row.createdAt, data: row.data, eventId: row.eventId, name: row.name, seq: row.seq, timestamp: row.timestamp };
            }),
            truncated,
        };
    });

/**
 * Deletes up to `BATCH` of each of the user's event, subscription, delivery and verification rows per call. Once all are empty,
 * the user's sequence watermark goes last, so the log is never left without the sequence it issues from. Idempotent on retry.
 */
export const deleteUserMcpEvents = internalMutation
    .input({ userId: v.string() })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args: { userId }, ctx }) => {
        // One row past the batch says whether more follow: a batch that ends the log is not reported as more.
        // From the primary: a replica that lags the deletion could report the log empty while rows remain.
        const { page } = await ctx.db.mcpEvents.findMany({ consistency: "primary", limit: BATCH + 1, where: { userId } });
        const { page: subscriptions } = await ctx.db.eventWebhookSubscriptions.findMany({
            consistency: "primary",
            limit: BATCH + 1,
            where: { userId },
        });
        const { page: deliveries } = await ctx.db.eventWebhookDeliveries.findMany({
            consistency: "primary",
            limit: BATCH + 1,
            where: { userId },
        });
        const { page: verifications } = await ctx.db.eventWebhookVerifications.findMany({
            consistency: "primary",
            limit: BATCH + 1,
            where: { userId },
        });

        for (const row of page.slice(0, BATCH)) {
            await ctx.db.delete("mcpEvents", row._id);
        }

        for (const row of deliveries.slice(0, BATCH)) {
            await ctx.db.delete("eventWebhookDeliveries", row._id);
        }

        for (const row of verifications.slice(0, BATCH)) {
            await ctx.db.delete("eventWebhookVerifications", row._id);
        }

        for (const row of subscriptions.slice(0, BATCH)) {
            await ctx.db.delete("eventWebhookSubscriptions", row._id);
        }

        if ([page, subscriptions, deliveries, verifications].some((batch) => batch.length > BATCH)) {
            return { hasMore: true };
        }

        const { page: watermarks } = await ctx.db.mcpEventWatermarks.findMany({ consistency: "primary", where: { userId } });

        for (const row of watermarks) {
            await ctx.db.delete("mcpEventWatermarks", row._id);
        }

        return { hasMore: false };
    });

/** Export pages of the webhook deliveries and verifications, and the most rows each section keeps. Past the ceiling the export says so. */
const EXPORT_ROW_PAGE = 200;
const MAX_EXPORT_DELIVERIES = 5000;
const MAX_EXPORT_VERIFICATIONS = 500;

/** Every page of one table read for the owner, up to `max` rows. Past the ceiling the read stops and reports `truncated`. */
const exportPages = async <T>(
    read: (cursor: string | null) => Promise<{ continueCursor?: string | null; isDone: boolean; page: T[] }>,
    max: number,
): Promise<{ rows: T[]; truncated: boolean }> => {
    const rows: T[] = [];
    let cursor: string | null = null;

    for (;;) {
        const result = await read(cursor);

        rows.push(...result.page);

        if (result.isDone) {
            return { rows, truncated: false };
        }

        if (rows.length >= max) {
            return { rows: rows.slice(0, max), truncated: true };
        }

        cursor = result.continueCursor ?? null;
    }
};

/**
 * The owner's Events webhook hosts, subscriptions, queued deliveries and verification records, for the account export. Only what the
 * owner can read back: the host names, each subscription's name, callback URL, arguments and times, each delivery's event and state, and
 * each verification's callback URL and principal. The signing secret (ciphertext), the key hash and the API key id are left out.
 */
export const collectEventWebhooksForExport = internalQuery
    .input({ userId: v.string() })
    .output(
        v.object({
            deliveries: v.array(
                v.object({
                    attempts: v.number(),
                    createdAt: v.number(),
                    eventId: v.string(),
                    kind: v.string(),
                    lastError: v.string(),
                    name: v.string(),
                    seq: v.number(),
                    status: v.string(),
                    timestamp: v.number(),
                    updatedAt: v.number(),
                }),
            ),
            deliveriesTruncated: v.boolean(),
            hosts: v.array(v.object({ createdAt: v.number(), host: v.string() })),
            hostsTruncated: v.boolean(),
            subscriptions: v.array(v.object({ argumentsKey: v.string(), createdAt: v.number(), expiresAt: v.number(), name: v.string(), url: v.string() })),
            verifications: v.array(v.object({ createdAt: v.number(), principal: v.string(), url: v.string(), verifiedUntil: v.number() })),
            verificationsTruncated: v.boolean(),
        }),
    )
    .query(async ({ args: { userId }, ctx }) => {
        // Every page until the last; only the named ceiling stops it early, and then the export says so.
        const hosts: Doc<"eventWebhookHosts">[] = [];
        let cursor: string | null = null;
        let hostsTruncated = false;

        for (;;) {
            const result: { continueCursor?: string | null; isDone: boolean; page: Doc<"eventWebhookHosts">[] } = await ctx.db.eventWebhookHosts.findMany({
                consistency: "primary",
                cursor,
                limit: EXPORT_HOST_PAGE,
                where: { userId },
            });

            hosts.push(...result.page);

            if (result.isDone) {
                break;
            }

            if (hosts.length >= MAX_EXPORT_HOSTS) {
                hostsTruncated = true;
                break;
            }

            cursor = result.continueCursor ?? null;
        }

        const { page: subscriptions } = await ctx.db.eventWebhookSubscriptions.findMany({
            consistency: "primary",
            limit: MAX_SUBSCRIPTIONS,
            where: { userId },
        });
        const deliveries = await exportPages(
            async (next) => await ctx.db.eventWebhookDeliveries.findMany({ consistency: "primary", cursor: next, limit: EXPORT_ROW_PAGE, where: { userId } }),
            MAX_EXPORT_DELIVERIES,
        );
        const verifications = await exportPages(
            async (next) =>
                await ctx.db.eventWebhookVerifications.findMany({ consistency: "primary", cursor: next, limit: EXPORT_ROW_PAGE, where: { userId } }),
            MAX_EXPORT_VERIFICATIONS,
        );

        return {
            deliveries: deliveries.rows.map((row) => {
                return {
                    attempts: row.attempts,
                    createdAt: row.createdAt,
                    eventId: row.eventId,
                    kind: row.kind,
                    lastError: row.lastError,
                    name: row.name,
                    seq: row.seq,
                    status: row.status,
                    timestamp: row.timestamp,
                    updatedAt: row.updatedAt,
                };
            }),
            deliveriesTruncated: deliveries.truncated,
            hosts: hosts.map((row) => {
                return { createdAt: row.createdAt, host: row.host };
            }),
            hostsTruncated,
            subscriptions: subscriptions.map((row) => {
                return { argumentsKey: row.argumentsKey, createdAt: row.createdAt, expiresAt: row.expiresAt, name: row.name, url: row.url };
            }),
            verifications: verifications.rows.map((row) => {
                return { createdAt: row.createdAt, principal: row.principal, url: row.url, verifiedUntil: row.verifiedUntil };
            }),
            verificationsTruncated: verifications.truncated,
        };
    });

/**
 * One page of the hosts the owner removed, with the time of each removal, for the account export. A removed host stays on the server as its
 * hostname and removal time, so the export carries them too. Revocations are rate-limited, not capped, so the export workflow reads every
 * page from `cursor` until it is `null`, one workflow step per page (`gdpr/workflows/export-workflow.ts`).
 */
export const collectEventWebhookRevocationsForExport = internalQuery
    .input({ cursor: v.optional(v.string()), userId: v.string() })
    .output(v.object({ cursor: v.union(v.string(), v.null()), revocations: v.array(v.object({ host: v.string(), revokedAt: v.number() })) }))
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const result = await ctx.db.eventWebhookRevocations.findMany({
            consistency: "primary",
            cursor: cursor ?? null,
            limit: EXPORT_REVOCATION_PAGE,
            where: { userId },
        });

        return {
            cursor: result.isDone ? null : (result.continueCursor ?? null),
            revocations: result.page.map((row) => {
                return { host: row.host, revokedAt: row.createdAt };
            }),
        };
    });

/**
 * Stops an export step once its run has stopped: the object it writes under `key` is deleted, and the step fails. With `isFinalObject`, a
 * request that has completed keeps `key`: it is the published download, and a second workflow instance of the same request (a retried
 * start) must not delete it.
 */
export const stopIfRunStopped = async (
    ctx: { runQuery: (reference: never, args: never) => Promise<unknown>; storage: { delete: (key: string) => Promise<void> } },
    key: string,
    runKey: string,
    userId: string,
    isFinalObject = false,
): Promise<void> => {
    const runQuery = ctx.runQuery as (reference: unknown, args: unknown) => Promise<unknown>;

    if ((await runQuery(internal.usage.gdpr.exportRunStopped, { runKey, userId })) !== true) {
        return;
    }

    const request = isFinalObject
        ? ((await runQuery(internal.gdpr.functions.getRequestById, { requestId: runKey.split(":", 1)[0] })) as Doc<"gdprRequests"> | null)
        : null;

    if (request?.userId !== userId || request.status !== "completed") {
        await withDependency("file storage", () => ctx.storage.delete(key));
    }

    throw new LunoraError("CONFLICT", "The export has stopped: its request ended or the account's deletion is underway");
};

/** The most a stored removed-host page can be: {@link EXPORT_REVOCATION_PAGE} rows of a host name (253 characters at most) and a time. */
const REVOCATION_PAGE_MAX_BYTES = 512 * 1024;

/**
 * One page of the removed hosts ({@link collectEventWebhookRevocationsForExport}), read in this action's own query and stored at `key`
 * (`export-pages.ts#revocationsExportPageKey`); only its `next` cursor goes back to the workflow. Nothing is stored once the run has
 * stopped (`usage/gdpr.ts#exportRunStopped`), and a page whose write ends after it stopped is deleted again.
 */
export const storeEventWebhookRevocationsExportPage = internalAction
    .input({
        cursor: v.optional(v.string()),
        key: v.string(),
        runKey: v.string().max(MAX_LENGTH.key),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ next: v.optional(v.string()) }))
    .action(async ({ args: { cursor, key, runKey, userId }, ctx }) => {
        // Only ever under the user's own export prefix: a key anywhere else would write another account's object.
        if (!key.startsWith(browserExportUserPrefix(userId))) {
            throw new LunoraError("FORBIDDEN", "A removed-host page belongs under the user's own export prefix");
        }

        await stopIfRunStopped(ctx, key, runKey, userId);

        const page = (await ctx.runQuery(internal.public_api.gdpr.collectEventWebhookRevocationsForExport, {
            ...(cursor !== undefined && { cursor }),
            userId,
        })) as { cursor: string | null; revocations: { host: string; revokedAt: number }[] };
        const blob = new Blob([JSON.stringify({ revocations: page.revocations })], { type: "application/json" });

        await withDependency("file storage", () =>
            ctx.storage.store(key, blob, { allowedContentTypes: ["application/json"], contentType: "application/json", maxSize: REVOCATION_PAGE_MAX_BYTES }),
        );

        await stopIfRunStopped(ctx, key, runKey, userId);

        return page.cursor === null ? {} : { next: page.cursor };
    });

/**
 * One step of writing the removed callback hosts as a file of their own (`export-pages.ts#assembleRevocationsStep`): up to
 * {@link REVOCATION_PAGES_PER_STEP} of the `pages` stored pages are read and uploaded in parts of exactly 5 MiB, and the workflow calls
 * again from `nextPage` until `key` comes back. The upload's id and parts travel in `state`, which the workflow keeps between steps, so a
 * retry resumes the same upload. One step reads few pages, so no invocation's limits depend on how large the history is. Nothing is
 * written once the run has stopped, and a file whose write ends after it stopped is deleted again.
 */
export const appendRevocationsExportFile = internalAction
    .input({
        fromPage: v.number(),
        pages: v.number(),
        prefix: v.string().max(MAX_LENGTH.key),
        requestId: v.string().max(MAX_LENGTH.id),
        runKey: v.string().max(MAX_LENGTH.key),
        state: v.object({
            parts: v.array(v.object({ etag: v.string(), partNumber: v.number() })),
            uploadId: v.optional(v.string()),
            written: v.number(),
        }),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            // The step failed after it may have opened the upload: the state names it, so the workflow can abort it.
            failed: v.optional(v.boolean()),
            key: v.optional(v.string()),
            nextPage: v.number(),
            state: v.object({
                parts: v.array(v.object({ etag: v.string(), partNumber: v.number() })),
                uploadId: v.optional(v.string()),
                written: v.number(),
            }),
        }),
    )
    .action(async ({ args: { fromPage, pages, prefix, requestId, runKey, state, userId }, ctx }) => {
        if (!prefix.startsWith(browserExportUserPrefix(userId))) {
            throw new LunoraError("FORBIDDEN", "The removed-host pages belong under the user's own export prefix");
        }

        const key = revocationsExportObjectKey(userId, requestId);

        await stopIfRunStopped(ctx, key, runKey, userId, true);

        const carryKey = (page: number): string => `${prefix}revocations-carry-${String(page)}.bin`;
        // The id of an upload this step opened, kept for the failure path: a step that throws returns nothing, so the failure is returned.
        let opened: string | undefined;
        let result: Awaited<ReturnType<typeof assembleRevocationsStep>>;

        try {
            result = await assembleRevocationsStep(
                {
                    alreadyComplete: async () => (await ctx.storage.getMetadata(key)) !== null,
                    complete: async (uploadId, parts) => {
                        await completeUploadOnce(
                            async () => {
                                await withDependency("file storage", () => ctx.storage.resumeMultipartUpload(key, uploadId).complete(parts));
                            },
                            async () => (await ctx.storage.getMetadata(key)) !== null,
                        );
                    },
                    readCarry: async (page) => {
                        const carry = await readStoredObject(ctx.storage, carryKey(page), { maxBytes: REVOCATION_PART_BYTES * 2 });

                        return new Uint8Array(carry.bytes);
                    },
                    readPage: async (page) =>
                        await readStoredText(ctx.storage, revocationsExportPageKey(prefix, page), { maxBytes: REVOCATION_PAGE_MAX_BYTES }),
                    storeWhole: async (bytes) => {
                        await withDependency("file storage", () =>
                            ctx.storage.store(key, new Blob([bytes as unknown as ArrayBuffer], { type: "application/json" }), {
                                allowedContentTypes: ["application/json"],
                                contentType: "application/json",
                            }),
                        );
                    },
                    uploadPart: async (uploadId, partNumber, bytes) => {
                        const upload =
                            uploadId === undefined
                                ? await withDependency("file storage", () => ctx.storage.createMultipartUpload(key, { contentType: "application/json" }))
                                : ctx.storage.resumeMultipartUpload(key, uploadId);

                        // Kept before the part is written: a part that fails still leaves the upload open.
                        opened = upload.uploadId;

                        const part = await withDependency("file storage", () => upload.uploadPart(partNumber, bytes));

                        return { etag: part.etag, partNumber: part.partNumber, uploadId: upload.uploadId };
                    },
                    writeCarry: async (page, bytes) => {
                        await withDependency("file storage", () =>
                            ctx.storage.store(carryKey(page), new Blob([bytes as unknown as ArrayBuffer], { type: "application/octet-stream" }), {
                                allowedContentTypes: ["application/octet-stream"],
                                contentType: "application/octet-stream",
                                maxSize: REVOCATION_PART_BYTES * 2,
                            }),
                        );
                    },
                },
                { fromPage, pages, state },
            );
        } catch (error) {
            console.error("The removed-host file's step failed:", error);

            return {
                failed: true,
                nextPage: fromPage,
                state: { ...state, ...((opened ?? state.uploadId) !== undefined && { uploadId: opened ?? state.uploadId }) },
            };
        }

        if (result.done) {
            await stopIfRunStopped(ctx, key, runKey, userId, true);
        }

        return { ...(result.done && { key }), nextPage: result.nextPage, state: result.state };
    });

/**
 * Aborts the removed-hosts upload of a failed export (`upload` is the id its steps kept): unfinished parts hold removed-host data. An
 * abort that fails is surfaced with the id, and nothing is deleted behind it.
 */
export const abortRevocationsExportUpload = internalAction
    .input({ requestId: v.string().max(MAX_LENGTH.id), uploadId: v.string(), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(async ({ args: { requestId, uploadId, userId }, ctx }) => {
        try {
            await ctx.storage.resumeMultipartUpload(revocationsExportObjectKey(userId, requestId), uploadId).abort();
        } catch (error) {
            throw new LunoraError("INTERNAL_SERVER_ERROR", `The removed-host upload ${uploadId} could not be aborted`, { cause: error });
        }

        return null;
    });

/**
 * Deletes the removed-hosts file of a failed or cancelled export (the object is derived from the user and request, as the file's steps
 * derive it), unless the request has completed: the file is then its published download, and a second workflow instance of the same
 * request (a retried start) must not take it away.
 */
export const deleteRevocationsExportFile = internalAction
    .input({ requestId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(async ({ args: { requestId, userId }, ctx }) => {
        const request = (await ctx.runQuery(internal.gdpr.functions.getRequestById, {
            requestId: requestId as Doc<"gdprRequests">["_id"],
        })) as Doc<"gdprRequests"> | null;

        if (request?.userId === userId && request.status === "completed") {
            return null;
        }

        // A request started over under the same id is writing the object again: the late cleanup of the run before must not take it.
        if (request?.userId === userId && (request.status === "pending" || request.status === "processing")) {
            return null;
        }

        const key = revocationsExportObjectKey(userId, requestId);

        if ((await ctx.storage.getMetadata(key)) !== null) {
            await withDependency("file storage", () => ctx.storage.delete(key));
        }

        return null;
    });

/**
 * Deletes the removed-hosts file of an expired export and, once storage confirms it (or the object is already absent), clears the
 * request's reference to it and its expiry. A delete that storage rejects throws and leaves the reference, so the expiry sweep
 * (`gdpr/request-sweeps.ts`) asks again on its next run. The request is re-read here: only a completed export of the stated age loses its file.
 */
export const expireRevocationsExportFile = internalAction
    .input({ requestId: v.id("gdprRequests") })
    .output(v.null())
    .action(async ({ args: { requestId }, ctx }) => {
        const request = (await ctx.runQuery(internal.gdpr.functions.getRequestById, { requestId })) as Doc<"gdprRequests"> | null;

        if (!request || request.status !== "completed" || request.expiresAt === undefined || request.expiresAt >= Date.now() || !request.revocationsStorageId) {
            return null;
        }

        const key = request.revocationsStorageId;

        if ((await ctx.storage.getMetadata(key)) !== null) {
            await withDependency("file storage", () => ctx.storage.delete(key));
        }

        await ctx.runMutation(internal.gdpr.functions.clearExpiredRevocationsReference, { requestId, revocationsStorageId: key });

        return null;
    });

/**
 * Erases the account's Events webhook subscriptions, with their callback URLs and secrets, and its verification records (the
 * admin cleanup, `auth/hooks.ts`).
 */
export const deleteEventSubscriptionsOf = async (ctx: Pick<MutationCtx, "db">, userId: string, now: number): Promise<void> => {
    const { page } = await ctx.db.eventWebhookSubscriptions.findMany({ consistency: "primary", where: { userId } });

    // Each ends through the shared path, which arms the shard so the sweep drains the deliveries it queued.
    for (const row of page) {
        await endSubscription(ctx, row, now);
    }

    // Deleted rows leave the query, so each pass starts from the front until a page comes back done.
    for (;;) {
        const { isDone, page: verifications } = await ctx.db.eventWebhookVerifications.findMany({ consistency: "primary", limit: BATCH, where: { userId } });

        for (const row of verifications) {
            await ctx.db.delete("eventWebhookVerifications", row._id);
        }

        if (isDone || verifications.length === 0) {
            break;
        }
    }
};
