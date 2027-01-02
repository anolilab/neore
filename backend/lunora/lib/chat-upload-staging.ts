/**
 * Staging keys for browser uploads.
 *
 * Every upload — a chat attachment, a vault or knowledge-base file, a chat
 * import — reaches R2 the same way: the browser sends the bytes over TUS to the
 * upload route (`lib/upload-route.ts`), which writes them to a STAGING key, and
 * a finalize step (`file.ts#finalizeChatUpload`, `vault/functions.ts#saveVaultFile`,
 * `chat-import/functions.ts#startImportJob`) takes the object from there.
 *
 * The key carries its owner — `uploads/<userId>/<uploadId>` — so ownership is a
 * property of the key rather than a row to look up. Reference media (a purpose
 * other than chat) sits one segment deeper, `uploads/<userId>/reference-media/<uploadId>`,
 * so each finalize addresses only its own purpose's objects. The upload route names the
 * object from the CALLER's identity and the id `@visulima/storage` generates,
 * never from anything the client sends, and the client only ever hands back the
 * `uploadId`; a finalize rebuilds the key from the caller's identity, so it can
 * only ever address the caller's own prefix.
 *
 * The resumable upload's own state (progress, buffered segments) lives under
 * {@link uploadStatePrefixFor}, also per user: a `PATCH`/`HEAD` naming another
 * user's upload id finds no state and answers 404.
 *
 * Objects never finalized are deleted by a per-key reap the upload route
 * schedules when an upload is created ({@link STAGING_TTL_MS}) and, as a
 * backstop, by the shard housekeeping sweep (`file.ts#sweepStagedChatUploads`),
 * which also clears abandoned upload state.
 *
 * The `knowledge` purpose is the one exception: its upload is not staged. It is
 * written straight to the key its `knowledgeFiles` row will name,
 * `knowledge/<userId>/<uploadId>`, so its finalize
 * (`knowledge/uploads.ts#finalizeKnowledgeUpload`) copies nothing. That key is
 * outside {@link STAGING_PREFIX}: no staging finalize addresses it, and neither
 * the per-key reap nor the sweep deletes it. One that no row names is deleted by
 * a job of its own once it has sat untouched for {@link KNOWLEDGE_UPLOAD_IDLE_MS},
 * and at the latest {@link UNCLAIMED_KNOWLEDGE_UPLOAD_TTL_MS} after its create
 * (`knowledge/uploads.ts#reapKnowledgeUpload`). Until then the bytes it declared
 * count against the uploader's quota (`knowledgeUploadReservations`).
 */

/** Every staging object lives under this prefix, and nothing else does. */
export const STAGING_PREFIX = "uploads/";

/** Resumable-upload state, per user. Never a staging key: no upload is named under it. */
export const UPLOAD_STATE_PREFIX = "upload-state/";

/**
 * How long a staging object may wait for its finalize before it is reaped, and
 * how long an upload's state may sit untouched before the purge drops it.
 */
export const STAGING_TTL_MS = 60 * 60 * 1000;

/**
 * The same for a chat upload over 25 MiB: one of up to 2 GiB can still be being copied into the file store when
 * {@link STAGING_TTL_MS} ends, and the reap must not delete the copy's source.
 */
export const LARGE_STAGING_TTL_MS = 24 * 60 * 60 * 1000;

/** Where a `knowledge` upload is written, for good. The batch imports (`knowledge/documents.ts`) store under it too, named by a UUID. */
export const KNOWLEDGE_UPLOAD_PREFIX = "knowledge/";

/** How long a `knowledge` upload may sit with nothing written to its state before its reap discards it. */
export const KNOWLEDGE_UPLOAD_IDLE_MS = 60 * 60 * 1000;

/** The longest a `knowledge` upload may wait for its finalize, counted from its create, however it moves. */
export const UNCLAIMED_KNOWLEDGE_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

/** How long `@lunora/storage` leases an upload to the one chunk being written: a write can still finish within this of a drop. */
export const UPLOAD_LEASE_MS = 60 * 1000;

/** A reservation older than this has lost its reap; the shard's housekeeping discards it. */
export const STALE_KNOWLEDGE_RESERVATION_MS = 25 * 60 * 60 * 1000;

/**
 * What a guest hears from the upload route and from the finalize: neither takes a guest's `knowledge` upload, whose key
 * would still name the guest after a merge moved its row (`knowledge/uploads.ts#discardUnclaimedUpload`).
 */
export const KNOWLEDGE_UPLOAD_GUEST_MESSAGE = "Sign in to add files to your knowledge base.";

/** `@visulima/storage`'s generated ids: nanoid's 21 URL-safe characters. */
const UPLOAD_ID = /^[\w-]{21}$/u;

/**
 * The invariant every key in this module rests on: a user id is ONE non-empty
 * path segment, with no `/`. {@link purposeOfStagingKey} reads the purpose from
 * the segment count, and a key with an extra slash in the id would otherwise
 * name another user's prefix. An id that breaks it is a bug, so it throws here
 * rather than being spelled into a key.
 */
export const assertKeySafeUserId = (userId: string): void => {
    if (userId === "" || userId.includes("/")) {
        throw new Error("A staging key's user id must be a non-empty path segment without '/'");
    }
};

/** The prefix one user's staging objects live under. */
export const stagingPrefixFor = (userId: string): string => {
    assertKeySafeUserId(userId);

    return `${STAGING_PREFIX}${userId}/`;
};

/** The prefix one user's resumable-upload state lives under. */
export const uploadStatePrefixFor = (userId: string): string => {
    assertKeySafeUserId(userId);

    return `${UPLOAD_STATE_PREFIX}${userId}/`;
};

/** Where `@lunora/storage` keeps one upload's state, `<statePrefix><id>.json` (`upload-route.test.ts` pins it). */
export const uploadStateKeyFor = (userId: string, uploadId: string): string => `${uploadStatePrefixFor(userId)}${uploadId}.json`;

/**
 * What an upload is for. Chat is the default and what every object without a
 * stamp is. `reference-media` is a workflow's video and audio (`document-limits.ts`).
 * `knowledge` is a knowledge-base document, written to its final key.
 */
export type UploadPurpose = "chat" | "knowledge" | "reference-media";

/** The R2 custom-metadata key every staged object is stamped with. Absent means chat (objects from before the stamp). */
export const PURPOSE_METADATA_KEY = "purpose";

/** The key segment a staged purpose's objects live under. Chat has none: its keys are the historical `uploads/<userId>/<uploadId>`. */
const PURPOSE_SEGMENT: Readonly<Record<Exclude<UploadPurpose, "chat" | "knowledge">, string>> = { "reference-media": "reference-media" };

/**
 * The key `uploadId` is written to for `userId` and `purpose` — always spelled
 * from a server-trusted identity and purpose. A purpose gets its own segment
 * (or, for `knowledge`, its own prefix), so a chat finalize cannot even name
 * another purpose's object.
 */
export const stagingKeyFor = (userId: string, uploadId: string, purpose: UploadPurpose = "chat"): string => {
    if (purpose === "knowledge") {
        assertKeySafeUserId(userId);

        return `${KNOWLEDGE_UPLOAD_PREFIX}${userId}/${uploadId}`;
    }

    return purpose === "chat" ? `${stagingPrefixFor(userId)}${uploadId}` : `${stagingPrefixFor(userId)}${PURPOSE_SEGMENT[purpose]}/${uploadId}`;
};

/** Whether `uploadId` is shaped like one the upload route generates — nothing that could climb out of a prefix. */
export const isUploadId = (uploadId: string): boolean => UPLOAD_ID.test(uploadId);

/** The purpose a key was minted for, read from its shape. Anything that is not a purpose's shape is chat. */
export const purposeOfStagingKey = (key: string): UploadPurpose => {
    if (key.startsWith(KNOWLEDGE_UPLOAD_PREFIX)) {
        const [userId, uploadId, ...more] = key.slice(KNOWLEDGE_UPLOAD_PREFIX.length).split("/");

        // A batch import's object sits beside these, named by a UUID: it is no upload.
        return userId && uploadId !== undefined && isUploadId(uploadId) && more.length === 0 ? "knowledge" : "chat";
    }

    const rest = key.startsWith(STAGING_PREFIX) ? key.slice(STAGING_PREFIX.length).split("/") : [];

    return rest.length === 3 && rest[1] === PURPOSE_SEGMENT["reference-media"] ? "reference-media" : "chat";
};

/** Whether an object's custom metadata stamps it with `purpose`. No stamp is chat, which is what objects written before the stamp are. */
export const stagedPurposeIs = (customMetadata: Record<string, string> | undefined, purpose: UploadPurpose): boolean =>
    (customMetadata?.[PURPOSE_METADATA_KEY] ?? "chat") === purpose;
