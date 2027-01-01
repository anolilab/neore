/**
 * Display-side counterpart of the context builder's signing: re-sign the media
 * in messages a QUERY is about to return (`agent/stored-media.ts`).
 *
 * Queries may sign — `ReadOnlyStorage` keeps `getSignedUrl`, which is HMAC only,
 * no R2 round trip — but a query's result is cached, so the expiry is bucketed
 * (`displayUrlExpiresInSeconds`) to keep the URLs identical across re-runs.
 */
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { ownedStorageKeys } from "../lib/storage-ownership";
import { displayUrlExpiresInSeconds, issuedStorageOrigins } from "../lib/storage-ref";
import type { MediaDoc } from "./stored-media";
import { resolveDocsStoredMedia } from "./stored-media";
import { systemDb } from "../lib/rls/scope";

/**
 * `chatOnly`: the chat an ORGANIZATION reader is reading (`agent/org-reader-projection.ts`). A message's media is signed because its
 * author owns it, and the author here is the chat's owner: without this an owner's vault file named in a tool result would be signed
 * for anyone the chat is shared with. With it, only a file the chat itself carries is: a chat file one of these rows lists in its
 * `fileIds`, or a vault file attached to the chat.
 *
 * `chatFiles`: the rows the caller already read for these docs' `fileIds`, used only to turn an id into its storage key; an id it does
 * not hold is never signed. Without it the rows are read here.
 */
export const signDocsForDisplay = async <D extends MediaDoc>(
    context: Pick<QueryCtx, "db" | "storage">,
    docs: ReadonlyArray<D>,
    options: { chatFiles?: ReadonlyMap<string, { storageId: string }>; chatOnly?: string } = {},
): Promise<D[]> => {
    const expiresInSeconds = displayUrlExpiresInSeconds();

    return await resolveDocsStoredMedia(docs, {
        // One read for the page, not one per file: `chatFiles` is `.global()`,
        // so each read is a D1 round trip.
        lookupKeys: async (fileIds) => {
            const { chatFiles } = options;

            if (chatFiles) {
                return new Map(
                    fileIds.flatMap((fileId) => {
                        const file = chatFiles.get(fileId);

                        return file ? [[fileId, file.storageId] as const] : [];
                    }),
                );
            }

            const { page: files } = await context.db.chatFiles.findMany({ where: { _id: { in: fileIds as Id<"chatFiles">[] } } });

            return new Map(files.map((file) => [file._id as string, file.storageId]));
        },
        // An ownership DECISION about the message author, who need not be the viewer
        // (a thread grantee, a public share): read past row-level security.
        lookupOwnedKeys: async (userId, keys) => {
            const owned = await ownedStorageKeys(systemDb(context), userId, keys);

            return options.chatOnly === undefined ? owned : await keysOfChat(context, options.chatOnly, docs, owned);
        },
        origins: issuedStorageOrigins(),
        sign: async (key) => await context.storage.getSignedUrl(key, { expiresInSeconds }),
    });
};

/** Ids or keys looked up in one read, and the rows read per key (a key is one file's, so a few at most). */
const LOOKUP_BATCH = 25;
const VAULT_ROWS_PER_KEY = 4;

/** The keys among `owned` that belong to the chat itself: chat files its rows list, and vault files attached to it. */
const keysOfChat = async (context: Pick<QueryCtx, "db">, chatId: string, docs: ReadonlyArray<MediaDoc>, owned: ReadonlySet<string>): Promise<Set<string>> => {
    const allowed = new Set<string>();

    if (owned.size === 0) {
        return allowed;
    }

    const fileIds = [...new Set(docs.flatMap((doc) => (doc as { fileIds?: string[] }).fileIds ?? []))];

    // In batches, each read with a limit that fits its batch: one `findMany` returns a single page, so a chat with more files than a
    // page would have its later ones refused.
    for (let start = 0; start < fileIds.length; start += LOOKUP_BATCH) {
        const batch = fileIds.slice(start, start + LOOKUP_BATCH) as Id<"chatFiles">[];
        const { page: files } = await context.db.chatFiles.findMany({ limit: batch.length, where: { _id: { in: batch } } });

        for (const file of files) {
            if (owned.has(file.storageId)) {
                allowed.add(file.storageId);
            }
        }
    }

    const keys = [...owned];

    for (let start = 0; start < keys.length; start += LOOKUP_BATCH) {
        const batch = keys.slice(start, start + LOOKUP_BATCH);
        const { page: vaultRows } = await systemDb(context).files.findMany({ limit: batch.length * VAULT_ROWS_PER_KEY, where: { key: { in: batch } } });

        for (const row of vaultRows) {
            if (row.chatId === chatId && row.key !== undefined) {
                allowed.add(row.key);
            }
        }
    }

    return allowed;
};
