/**
 * Display URLs for workflow images kept by file reference (`imageFileId`).
 *
 * The stored content names the file and never a URL, because a signed URL expires. On
 * read, each such node gets a fresh `imageUrl` — but only when the workflow's OWNER holds
 * a grant for the file. A viewer of a shared or gallery workflow therefore sees exactly
 * what the author could see: no grant is written for anyone else, and unpublishing the
 * workflow ends the viewer's access with it. A FORK is the one exception: the forker
 * becomes the copy's owner, so they are granted what the author held ({@link grantWorkflowFiles}).
 *
 * The same owner-granted files are counted in their `refcount` while a workflow
 * references them ({@link workflowCountChanges}), or the unused-file sweep deletes them.
 * A workflow references a file by `imageFileId` (an image node, a video's captured
 * frames) or by a file node's `fileId`. A file node counts only when its file is reference
 * video or audio: that upload purpose (`lib/reference-media-upload.ts`) is newer than
 * the workflows saved before it, which could name only a document, and a document was
 * never counted, so counting one now would release a reference that was never added.
 * A fork is granted the same set, never a document.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { insertChatFileAccess } from "../agent/table-writes";
import { displayUrlExpiresInSeconds } from "../lib/storage-ref";

interface ImageNode {
    data?: { fileId?: unknown; frameFileIds?: unknown; imageFileId?: unknown; imageUrl?: unknown };
}

type Database = Pick<QueryCtx, "db">["db"];

const nodesOf = (content: unknown): ImageNode[] => {
    const nodes = (content as { nodes?: unknown } | null | undefined)?.nodes;

    return Array.isArray(nodes) ? (nodes as ImageNode[]) : [];
};

const distinctFileIds = (values: unknown[]): Id<"chatFiles">[] =>
    [...new Set(values.filter((id): id is string => typeof id === "string"))] as Id<"chatFiles">[];

/** The distinct stored-file ids an image node names: `imageFileId`, and the frames a video node captured. */
export const imageFileIdsOf = (content: unknown): Id<"chatFiles">[] =>
    distinctFileIds(
        nodesOf(content).flatMap((node) => {
            const frames = node?.data?.frameFileIds;

            return [node?.data?.imageFileId, ...(typeof frames === "object" && frames !== null ? Object.values(frames) : [])];
        }),
    );

/** The distinct stored-file ids a file node names by `fileId`. */
export const fileNodeFileIdsOf = (content: unknown): Id<"chatFiles">[] => distinctFileIds(nodesOf(content).map((node) => node?.data?.fileId));

/** Every distinct stored-file id a workflow's nodes name: the candidates {@link workflowCountChanges} filters. */
export const workflowFileIds = (content: unknown): Id<"chatFiles">[] => distinctFileIds([...imageFileIdsOf(content), ...fileNodeFileIdsOf(content)]);

/** The existing chat files among `fileIds` that `ownerId` holds a grant for: two reads. */
const grantedFiles = async (db: Database, ownerId: string, fileIds: Id<"chatFiles">[]) => {
    if (fileIds.length === 0) {
        return [];
    }

    const { page: grants } = await db.chatFileAccess.findMany({ where: { fileId: { in: fileIds }, userId: ownerId } });
    const granted = [...new Set(grants.map((grant) => grant.fileId as Id<"chatFiles">))];

    if (granted.length === 0) {
        return [];
    }

    const { page: files } = await db.chatFiles.findMany({ where: { _id: { in: granted } } });

    return files;
};

type GrantedFile = { _id: string; mediaType: string };

/** A reference video or audio clip: the only file-node media a workflow counts, and a fork is granted. */
const isReferenceMedia = (mediaType: string): boolean => mediaType.startsWith("video/") || mediaType.startsWith("audio/");

/**
 * The ids of `files` that `content` counts: its image files and captured frames, and its file
 * nodes' files only when those are reference media. Membership comes from this content alone, so
 * a file that moved from an image node to a document node counts on the side that still names it as an image.
 */
const countedIdsOf = (content: unknown, files: GrantedFile[]): Set<string> => {
    const images = new Set<string>(imageFileIdsOf(content));
    const clips = new Set<string>(fileNodeFileIdsOf(content));

    return new Set(files.filter((file) => images.has(file._id) || (clips.has(file._id) && isReferenceMedia(file.mediaType))).map((file) => file._id));
};

/**
 * The most files one workflow counts. The list is stored on the row beside the graph, so it is bounded on its own (1,000 ids are about 40 KB,
 * next to a graph of up to 2 MB). A save that would count more is refused whole, before anything is counted: a list cut short would leave a
 * named file uncounted, which is the one thing the list is there to prevent.
 */
export const MAX_COUNTED_FILES = 1000;

export const assertCountedFilesWithinLimit = (list: ReadonlyArray<unknown>): void => {
    if (list.length > MAX_COUNTED_FILES) {
        throw new LunoraError("BAD_REQUEST", `A workflow may hold at most ${String(MAX_COUNTED_FILES)} stored files`);
    }
};

/**
 * The files a save counts that the graph already named before it (a row from before the list, or a grant that arrived after the step), at
 * most. Each count is two D1 statements, and a request has 50: a row that names dozens of files would otherwise not be saveable on its first
 * save. What is left is counted by the saves after it. A file the save newly names is always counted in full, and one that is not counted
 * yet is never released, so the wait only leaves a count lower than the graph needs, as it was before the list.
 */
export const CARRIED_FILES_PER_SAVE = 5;

/**
 * What writing `content` over `previousContent` does to the files a workflow counted, given `counted`, the list it remembers
 * (`projects.workflowCountedFiles`; none for a row from before the column, which reads as an empty list):
 * - `added`: named, not yet in the list, and counted now: the owner holds a grant for it, and a file node's file is reference media
 *   ({@link countedIdsOf}). A file named before its owner held a grant is not counted then, and is here once the grant exists, at most
 *   {@link CARRIED_FILES_PER_SAVE} of those a save.
 * - `released`: in the list and no longer named. Nothing else is ever released, and no grant is read for it: the list says a count was added.
 * - `list`: what the workflow counts afterwards, the list for the row. A file whose grant went away stays in it while a step names it.
 */
export const workflowCountChanges = async (
    db: Database,
    ownerId: string,
    counted: ReadonlyArray<string> | undefined,
    content: unknown,
    previousContent?: unknown,
): Promise<{ added: Id<"chatFiles">[]; list: Id<"chatFiles">[]; released: Id<"chatFiles">[] }> => {
    const held = new Set(counted);
    const named = workflowFileIds(content);
    const stillNamed = new Set<string>(named);
    const namedBefore = new Set<string>(workflowFileIds(previousContent));
    const candidates = named.filter((id) => !held.has(id));
    const countedNow = countedIdsOf(content, await grantedFiles(db, ownerId, candidates));
    const eligible = candidates.filter((id) => countedNow.has(id));
    const carried = new Set(eligible.filter((id) => namedBefore.has(id)).slice(0, CARRIED_FILES_PER_SAVE));
    const added = eligible.filter((id) => !namedBefore.has(id) || carried.has(id));

    return {
        added,
        list: [...named.filter((id) => held.has(id)), ...added],
        released: [...held].filter((id) => !stillNamed.has(id)) as Id<"chatFiles">[],
    };
};

/**
 * Grant `toUserId` the files of `content` that `fromUserId` (a fork's source author)
 * holds a grant for and the workflow counts ({@link countedIdsOf}): image and frame files,
 * and reference media. A document is never granted: its extracted text would reach the
 * forker's prompts through `/chat/start`. An id the author holds no grant for is never granted.
 */
export const grantWorkflowFiles = async (db: MutationCtx["db"], fromUserId: string, toUserId: string, content: unknown): Promise<void> => {
    const files = await grantedFiles(db, fromUserId, workflowFileIds(content));
    const fileIds = [...countedIdsOf(content, files)] as Id<"chatFiles">[];

    if (fileIds.length === 0) {
        return;
    }

    const { page: existing } = await db.chatFileAccess.findMany({ where: { fileId: { in: fileIds }, userId: toUserId } });
    const held = new Set(existing.map((grant) => grant.fileId as string));

    for (const fileId of fileIds) {
        if (!held.has(fileId)) {
            await insertChatFileAccess(db, fileId, toUserId);
        }
    }
};

/**
 * Signs the image files the owner holds a grant for. Only an `imageFileId` gets a URL
 * (`imageUrl`), so only those are signed: a file node's file is played or read by id.
 */
export const signWorkflowImages = async <T>(context: Pick<QueryCtx, "db" | "storage">, ownerId: string | undefined, content: T): Promise<T> => {
    const fileIds = imageFileIdsOf(content);

    if (!ownerId || fileIds.length === 0) {
        return content;
    }

    const { nodes } = content as unknown as { nodes: ImageNode[] };
    const expiresInSeconds = displayUrlExpiresInSeconds();
    const files = await grantedFiles(context.db, ownerId, fileIds);
    const urls = new Map(
        await Promise.all(files.map(async (file) => [file._id as string, await context.storage.getSignedUrl(file.storageId, { expiresInSeconds })] as const)),
    );

    return {
        ...content,
        nodes: nodes.map((node) => {
            const url = typeof node.data?.imageFileId === "string" ? urls.get(node.data.imageFileId) : undefined;

            return url && node.data ? { ...node, data: { ...node.data, imageUrl: url } } : node;
        }),
    } as T;
};
