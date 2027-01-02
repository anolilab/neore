/**
 * Deferred object deletion, for callers that run inside a transaction.
 *
 * Lunora types `ctx.storage` as `ReadOnlyStorage` in queries **and mutations** —
 * only actions get `delete` / `generateUploadUrl` / `store`. Some runtimes allow
 * `ctx.storage.delete` in a mutation; Lunora does not, and it is right not to: a
 * mutation runs in a Durable Object transaction that can roll back, and an R2
 * delete cannot. A mutation that deleted an object and then aborted would leave
 * the row intact and the bytes gone.
 *
 * So mutations schedule the delete instead of performing it. This is strictly
 * better than the direct-delete approach, not merely a workaround: the row deletion
 * commits transactionally, and the object cleanup runs only if it did. A rolled-
 * back mutation never schedules anything.
 *
 * The trade is that cleanup is no longer synchronous with the row write — an
 * object may briefly outlive its row. Nothing reads objects without their row, so
 * that window is invisible. A delete that fails is recorded with its key
 * (`chatFileObjectDeletes`), and the sweep repeats it until the object is gone.
 *
 * An upload's state is the one object that is more than itself: it alone names
 * the upload's unfinished multipart upload, so whatever deletes it aborts that
 * first ({@link abortMultipartUploadOf}).
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { internalAction } from "../_generated/server";
import { UPLOAD_STATE_PREFIX } from "./chat-upload-staging";
import { storageLogger } from "./logger";

/** Failed keys one mutation records: each is a `.global()` insert, which counts against the invocation's D1 statements. */
const RECORDED_PER_CALL = 10;

/** What an abort reads of the state `@lunora/storage`'s R2 provider keeps per upload. */
interface UploadState {
    file?: { name?: string };
    upload?: { uploadId?: string };
}

/** Whether `key` is an upload's state, `upload-state/<userId>/<id>.json`. Its buffered segments sit a level below, under `<id>/`. */
const isUploadStateKey = (key: string): boolean =>
    key.startsWith(UPLOAD_STATE_PREFIX) && key.endsWith(".json") && key.slice(UPLOAD_STATE_PREFIX.length).split("/").length === 2;

/**
 * Where `key` is an upload's state, aborts the multipart upload it names. Call it before the state is deleted: parts left behind are
 * billed, and counted against no quota, until the bucket's lifecycle rule ends them. Best effort: a failure is logged, and the state
 * is deleted as before.
 */
export const abortMultipartUploadOf = async (storage: Pick<ActionCtx["storage"], "download" | "resumeMultipartUpload">, key: string): Promise<void> => {
    if (!isUploadStateKey(key)) {
        return;
    }

    try {
        const object = await storage.download(key);

        if (!object) {
            return;
        }

        const { file, upload } = (await new Response(object.body).json()) as UploadState;

        if (file?.name && upload?.uploadId) {
            await storage.resumeMultipartUpload(file.name, upload.uploadId).abort();
        }
    } catch (error) {
        storageLogger.warn(`Failed to abort the multipart upload of ${key}; the bucket's lifecycle rule ends it`, error);
    }
};

export const deleteObjects = internalAction.input({ keys: v.array(v.string()) }).action(async ({ args, ctx }) => {
    const failed: string[] = [];

    // All of them before any delete, so a chunk still being written cannot complete an object that was just deleted.
    for (const key of args.keys) {
        await abortMultipartUploadOf(ctx.storage, key);
    }

    // Sequential, and no failure ends the loop: one key must not strand the rest of the batch.
    for (const key of args.keys) {
        try {
            await ctx.storage.delete(key);
        } catch (error) {
            storageLogger.warn(`Failed to delete storage object ${key}; the sweep retries it`, error);
            failed.push(key);
        }
    }

    // The row that named the key is gone, so the record is the only way back to the object.
    for (let start = 0; start < failed.length; start += RECORDED_PER_CALL) {
        await ctx.runMutation(internal.agent.files.recordObjectDeletes, { storageIds: failed.slice(start, start + RECORDED_PER_CALL) });
    }
});

/**
 * Queue objects for deletion after the current mutation commits.
 *
 * Resolves once the cleanup is SCHEDULED, not once the objects are gone. Empty
 * input is a no-op rather than an empty scheduled action.
 */
/* eslint-disable-next-line @typescript-eslint/no-explicit-any -- called with a mutation's or an action's context, which share no type; only `scheduler` is read */
export const scheduleObjectDeletion = async (context: Record<string, any>, keys: (null | string | undefined)[]): Promise<void> => {
    const present = keys.filter((key): key is string => Boolean(key));

    if (present.length === 0) {
        return;
    }

    await context.scheduler.runAfter(0, internal.lib.storage_cleanup.deleteObjects, { keys: present });
};
