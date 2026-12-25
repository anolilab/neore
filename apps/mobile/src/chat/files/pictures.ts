import { withCatch } from "@/lib/guarded";
import { settleQuietly } from "@/offline/quietly";

/**
 * The pictures a chat draws, fetched into a folder of our own. React Native's image loader would keep them in the system's image cache, which
 * the app cannot empty: a file here goes at sign-out with everything else.
 */
export interface PictureTools {
    /** Removes the folder; a missing one is not a failure. */
    clear: () => Promise<void>;
    download: (url: string, mediaType: string) => Promise<string | undefined>;
    remove: (uri: string) => void;
}

const MAX_KEPT = 40;

/** A stored file keeps its path; what follows is the signature, which is a new one on every read of the chat. */
export const keyOf = (threadId: string, url: string): string => `${threadId} ${url.split("?", 1)[0] ?? url}`;

export interface PictureRequest {
    mediaType: string;
    /** The chat it is shown in: its pictures go when the server refuses the chat. */
    threadId: string;
    url: string;
}

export const createPictures = (tools: PictureTools, maxKept: number = MAX_KEPT) => {
    const kept = new Map<string, { at: number; picture: Promise<string | undefined>; threadId: string }>();

    /** Forgets one at once, and removes its file now or when it comes. */
    const drop = (key: string): void => {
        const entry = kept.get(key);

        kept.delete(key);
        settleQuietly(async () => {
            const uri = await entry?.picture;

            if (uri !== undefined) {
                tools.remove(uri);
            }
        });
    };

    return {
        /** Forgets every picture and removes its file: a sign-out. One still on its way is removed when it comes. */
        clear: async (): Promise<void> => {
            for (const key of kept.keys()) {
                drop(key);
            }

            await tools.clear();
        },
        /** Drops one whose file turned out to be unreadable: the next ask fetches it anew. */
        discard: ({ threadId, url }: Omit<PictureRequest, "mediaType">): void => {
            drop(keyOf(threadId, url));
        },
        /** Removes the pictures of chats the reader may no longer see. */
        forget: (threadIds: ReadonlyArray<string>): void => {
            const refused = new Set(threadIds);

            for (const [key, { threadId }] of kept) {
                if (refused.has(threadId)) {
                    drop(key);
                }
            }
        },
        /** The picture's address on the phone, or `undefined` when it could not be fetched: the next ask tries again. Never rejects. */
        get: async ({ mediaType, threadId, url }: PictureRequest): Promise<string | undefined> => {
            const key = keyOf(threadId, url);
            const known = kept.get(key);

            if (known !== undefined) {
                // The one shown last is the last to go.
                kept.delete(key);
                kept.set(key, known);

                return await known.picture;
            }

            const picture = withCatch(
                async () => await tools.download(url, mediaType),
                () => undefined,
            );
            const entry = { at: Date.now(), picture, threadId };

            kept.set(key, entry);

            const [oldest] = kept.keys();

            if (oldest !== undefined && kept.size > maxKept) {
                drop(oldest);
            }

            const uri = await picture;
            const isKept = kept.get(key) === entry;

            if (uri === undefined && isKept) {
                kept.delete(key);
            }

            // One dropped meanwhile is not shown: its file is on its way out.
            return isKept ? uri : undefined;
        },
        /** Removes the pictures of every other chat, but for one fetched since `readStartedAt`: that list does not know its chat. */
        keepOnly: (threadIds: ReadonlyArray<string>, { readStartedAt }: { readStartedAt: number }): void => {
            const live = new Set(threadIds);

            for (const [key, { at, threadId }] of kept) {
                if (at <= readStartedAt && !live.has(threadId)) {
                    drop(key);
                }
            }
        },
    };
};
