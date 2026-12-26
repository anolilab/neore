/**
 * Deletes the objects under `prefix` a listing at a time, except `keep`: the one object a row still names (`agent/extraction-jobs.ts`).
 * `deleteObjectsUnder` (`browser/gdpr.ts`) lists again from the start after each delete, which a kept object would hold in place forever; this one
 * follows the listing's cursor. None left is not an error.
 */
export const deleteObjectsExcept = async (
    storage: {
        delete: (key: string) => Promise<unknown>;
        list: (prefix: string, options: { cursor?: string; limit: number }) => Promise<{ cursor?: string; objects: { key: string }[]; truncated?: boolean }>;
    },
    prefix: string,
    keep: null | string,
): Promise<void> => {
    let cursor: string | undefined;

    do {
        const listing = await storage.list(prefix, { ...(cursor !== undefined && { cursor }), limit: 100 });

        await Promise.all(listing.objects.filter((object) => object.key !== keep).map(async (object) => await storage.delete(object.key)));
        cursor = listing.truncated === true ? listing.cursor : undefined;
    } while (cursor !== undefined);
};
