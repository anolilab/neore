import { HOST_PERMISSION_KEY_START } from "./permission-alert";

/**
 * Reads the dedupe key of the inbox row a host-run thread writes when its pause is still open after the grace period
 * (`permission-alert.ts#hostPermissionKey`, written by `ingest.ts#raiseHostPermissionAlert`): `host_permission:<stream id>:<slot of the
 * request that began the pause>`. The phone push reads the stream back from it (`notifications/phone-delivery.ts`); a key that is not
 * exactly this shape reads as `undefined`, and the row keeps the generic alert.
 */

/** Ids are short and plain (`[\w-]`), as everywhere a key is split. */
const STREAM_ID = /^[\w-]{1,64}$/u;

const SLOT = /^\d{1,15}$/u;

export const parseHostPermissionKey = (dedupeKey: string): { streamId: string } | undefined => {
    if (!dedupeKey.startsWith(HOST_PERMISSION_KEY_START)) {
        return undefined;
    }

    const rest = dedupeKey.slice(HOST_PERMISSION_KEY_START.length);
    const split = rest.lastIndexOf(":");
    const streamId = rest.slice(0, split);
    const slot = rest.slice(split + 1);

    if (split === -1 || !STREAM_ID.test(streamId) || !SLOT.test(slot)) {
        return undefined;
    }

    return { streamId };
};
