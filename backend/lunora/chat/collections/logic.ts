/**
 * Pure rules for thread collections, kept apart from the procedures so they are testable without a database.
 *
 * A collection is a person's named set of their OWN chats. A chat is in at most one (`threads.collectionId`).
 */
import { THREAD_TAG_COLORS } from "../tags/logic";

// A collection's name is normalised and compared as a tag's is: whitespace collapsed, duplicates found ignoring case.
export { hasDuplicateTagName as hasDuplicateCollectionName, normalizeTagName as normalizeCollectionName } from "../tags/logic";

/** The palette a collection's colour comes from: the tag palette, so the web app draws both from one set of classes. */
export const COLLECTION_COLORS = THREAD_TAG_COLORS;

export type CollectionColor = (typeof COLLECTION_COLORS)[number];

export const COLLECTION_NAME_MAX_LENGTH = 40;

/** Per-person ceiling; it also bounds the collection read that rides on the thread list. */
export const MAX_COLLECTIONS_PER_USER = 20;

/** A collection holds at most this many chats (trashed members included: they come back on a restore). */
export const MAX_COLLECTION_MEMBERS = 25;

/** Chats one `setThreadsCollection` call may name. */
export const MAX_THREADS_PER_CALL = MAX_COLLECTION_MEMBERS;

/** Collected chats the first-paint read takes: every collection full, as the manual-order read is bounded. */
export const MAX_COLLECTED_THREADS_READ = MAX_COLLECTIONS_PER_USER * MAX_COLLECTION_MEMBERS;

/** Returns an error message, or `undefined` when the (already normalised) name is acceptable. */
export const validateCollectionName = (name: string): string | undefined => {
    if (name.length === 0) {
        return "Collection name cannot be empty";
    }

    if (name.length > COLLECTION_NAME_MAX_LENGTH) {
        return `Collection name cannot exceed ${COLLECTION_NAME_MAX_LENGTH} characters`;
    }

    return undefined;
};

/** Why `setThreadsCollection` left a chat as it was. A fixed list: the web words each one. */
export const COLLECTION_REFUSAL_CODES = ["cap", "gone", "not_root", "stateless", "temporary"] as const;

export type CollectionRefusalCode = (typeof COLLECTION_REFUSAL_CODES)[number];

/** The chat's own fields that decide whether it may join a collection. */
export interface JoinCandidate {
    deleted?: boolean | null;
    isTemporary?: boolean | null;
    statelessMode?: boolean | null;
    userId?: string | null;
}

/**
 * Why a chat may not join the caller's collection, or `undefined` when it may. Only a lasting root chat of the caller's own joins:
 * a chat that is gone, trashed or someone else's answers `gone` alike, so the answer is no oracle for which chat ids exist. Whether
 * the chat has a parent (a branch, side chat, continuation or sub-agent child) is read from its relationship row by the caller.
 */
export const joinRefusal = (thread: JoinCandidate | null, callerId: string, hasParent: boolean): Exclude<CollectionRefusalCode, "cap"> | undefined => {
    if (thread === null || thread.deleted === true || thread.userId !== callerId) {
        return "gone";
    }

    if (thread.isTemporary === true) {
        return "temporary";
    }

    if (thread.statelessMode === true) {
        return "stateless";
    }

    return hasParent ? "not_root" : undefined;
};

/**
 * Splits the chats of one call into those that join and those the collection has no room for. `memberIds` are the chats already in
 * the collection (a chat already in it takes no room), `incoming` the ones that passed {@link joinRefusal}, in the order named.
 */
export const admitWithinCap = (
    memberIds: ReadonlySet<string>,
    incoming: ReadonlyArray<string>,
    max: number = MAX_COLLECTION_MEMBERS,
): { admitted: string[]; overCap: string[] } => {
    const taken = new Set(memberIds);
    const admitted: string[] = [];
    const overCap: string[] = [];

    for (const id of incoming) {
        if (taken.has(id)) {
            admitted.push(id);
        } else if (taken.size < max) {
            taken.add(id);
            admitted.push(id);
        } else {
            overCap.push(id);
        }
    }

    return { admitted, overCap };
};

/** Why `archiveCollectionThreads` left a member as it was. A fixed list, in the order the checks run. */
export const ARCHIVE_SKIP_CODES = ["gone", "already_archived", "locked", "running", "waiting", "guest_link"] as const;

export type ArchiveSkipCode = (typeof ARCHIVE_SKIP_CODES)[number];
