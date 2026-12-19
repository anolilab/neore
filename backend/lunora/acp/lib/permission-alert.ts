/**
 * The inbox row for a host-run thread that waits for a permission (`acp/ingest.ts#applyTurnPost`). The row is written
 * only for a pause that is still open after a grace period, and is marked read when the pause closes.
 */
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { markReadByKeyPrefix } from "../../notifications/mark-read";
import { HOST_PERMISSION_KEY_PREFIX } from "../../notifications/read-suppression";

/**
 * A pause is raised in the bell, the desktop alert and the phone only if it is still open this long after it began. A
 * person at the computer answers the prompt there within seconds, and an alert for that is noise; one who is away sees
 * the row 30 seconds late, which costs little against the 30 minutes the computer's core waits for an answer.
 */
export const HOST_PERMISSION_ALERT_GRACE_MS = 30_000;

/** Every pause row's `dedupeKey` starts with this (the prefix is owned by `notifications/read-suppression.ts`, which decides what a read row is pushed). */
export const HOST_PERMISSION_KEY_START = HOST_PERMISSION_KEY_PREFIX;

/** Every pause row of one stream starts with this. */
export const hostPermissionKeyPrefix = (streamId: Id<"persistentStreams">): string => `${HOST_PERMISSION_KEY_START}${streamId}:`;

/** The row's `dedupeKey`: one per pause, named by the slot of the request that opened it. Another change to its format needs the readers told. */
export const hostPermissionKey = (streamId: Id<"persistentStreams">, pauseSeq: number): string => `${hostPermissionKeyPrefix(streamId)}${String(pauseSeq)}`;

/**
 * The pause on `streamId` is over (answered, or its turn ended): its row, if the grace period already wrote one, is
 * read. A stream has one open pause at a time, so every unread row of the stream is that pause's. Inside the grace
 * period there is no row, and the scheduled job finds the pause closed and writes none.
 */
export const markHostPermissionAlertsRead = async (
    ctx: Pick<MutationCtx, "db">,
    userId: string,
    streamId: Id<"persistentStreams">,
    now: number,
): Promise<void> => {
    await markReadByKeyPrefix(ctx, userId, hostPermissionKeyPrefix(streamId), now);
};
