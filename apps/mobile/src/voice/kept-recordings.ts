import { Directory, File, Paths } from "expo-file-system";

import { deleteClip } from "./clip-files";

/**
 * Finished recordings whose words are not in a message box yet, one per chat, in a folder of their own: the system can end the app while
 * one waits (left in the background, or on its way to the server), and the chat offers it again after the restart. In the cache
 * directory, which no backup copies. A file's name holds its chat's key and its length, so there is no list beside it to go stale. A
 * sign-out deletes them all.
 */
export interface KeptRecording {
    durationMs: number;
    uri: string;
}

/** One nobody asked for again is deleted after a week. */
export const KEEP_MS = 7 * 24 * 60 * 60_000;

const NAME = /^(?<key>.+)~(?<durationMs>\d+)\.m4a$/u;

const folder = (): Directory => new Directory(Paths.cache, "kept-recordings");

/** The ones a message box holds now: the same chat opened twice offers one only once. */
const held = new Set<string>();

const recordings = (): (KeptRecording & { file: File; key: string })[] => {
    const kept = folder();

    if (!kept.exists) {
        return [];
    }

    const found: (KeptRecording & { file: File; key: string })[] = [];

    for (const file of kept.list()) {
        const named = file instanceof File ? NAME.exec(file.name)?.groups : undefined;

        if (file instanceof File && named?.key !== undefined) {
            found.push({ durationMs: Number(named.durationMs), file, key: decodeURIComponent(named.key), uri: file.uri });
        }
    }

    return found;
};

/** Moves a finished recording to where it outlives the app, and answers its new place; the old one when it cannot be moved. */
export const keepRecording = async (chatKey: string | undefined, { durationMs, uri }: KeptRecording): Promise<string> => {
    if (chatKey === undefined) {
        return uri;
    }

    try {
        for (const earlier of recordings()) {
            if (earlier.key === chatKey && !held.has(earlier.uri)) {
                deleteClip(earlier.uri);
            }
        }

        folder().create({ idempotent: true, intermediates: true });

        const kept = new File(folder(), `${encodeURIComponent(chatKey)}~${String(Math.round(durationMs))}.m4a`);

        if (kept.exists) {
            return uri;
        }

        await new File(uri).move(kept);

        const place = new File(folder(), kept.name).uri;

        held.add(place);

        return place;
    } catch (error) {
        console.warn("Could not keep the voice recording for a restart.", error);

        return uri;
    }
};

/** The recording an earlier run left for this chat. It is the caller's until `letGo`. */
export const takeKeptRecording = (chatKey: string, now = Date.now()): KeptRecording | undefined => {
    try {
        let found: KeptRecording | undefined;

        for (const { durationMs, file, key, uri } of recordings()) {
            if (held.has(uri)) {
                continue;
            }

            if (now - (file.modificationTime ?? now) > KEEP_MS) {
                deleteClip(uri);
            } else if (key === chatKey) {
                found = { durationMs, uri };
            }
        }

        if (found !== undefined) {
            held.add(found.uri);
        }

        return found;
    } catch (error) {
        console.warn("Could not look for a kept voice recording.", error);

        return undefined;
    }
};

/** The recording is done with, or its message box is gone. */
export const letGo = (uri: string | undefined): void => {
    if (uri !== undefined) {
        held.delete(uri);
    }
};

/** Deletes every kept recording: a sign-out. */
export const clearKeptRecordings = async (): Promise<void> => {
    held.clear();

    const kept = folder();

    if (kept.exists) {
        kept.delete();
    }
};
