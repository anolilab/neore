import { Directory, File, Paths } from "expo-file-system";

import { createSerialQueue } from "@/lib/serial-queue";
import { noBackupFolder } from "@/offline/no-backup-folder";

import { deleteClip } from "./clip-files";

/**
 * Finished recordings whose words are not in a message box yet, one per chat, in a folder of their own: the system can end the app while
 * one waits (left in the background, or on its way to the server), and the chat offers it again after the restart. In the folder the
 * system does not empty and that is marked to stay out of backups. A file's name holds its chat's key and its length, so there is no list
 * beside it to go stale. A sign-out deletes them all.
 */
export interface KeptRecording {
    durationMs: number;
    uri: string;
}

/** One nobody asked for again is deleted after a week. */
export const KEEP_MS = 7 * 24 * 60 * 60_000;

const NAME = /^(?<key>.+)~(?<durationMs>\d+)\.m4a$/u;

const FOLDER = "kept-recordings";

/** Where an earlier version kept them, which the system empties. */
const cacheFolder = (): Directory => new Directory(Paths.cache, FOLDER);

/** One opening or emptying at a time: two at once would both move what an earlier version left. */
const inTurn = createSerialQueue();

const parentFolder = async (): Promise<Directory> => new Directory(`file://${encodeURI(await noBackupFolder())}`);

/**
 * The folder, made when it is not there, with what an earlier version left moved into it. Android lets expo-file-system write to a path outside
 * the app's files and cache only where something is already, so the folder is made by its parent, and a file is moved into it, never to a path of its own.
 */
const openFolderOnce = async (): Promise<Directory> => {
    const parent = await parentFolder();
    const kept = new Directory(parent, FOLDER);

    if (!kept.exists) {
        parent.createDirectory(FOLDER);
    }

    const earlier = cacheFolder();

    if (earlier.exists) {
        for (const file of earlier.list()) {
            // eslint-disable-next-line no-await-in-loop -- one file after the other
            await file.move(kept, { overwrite: true });
        }

        earlier.delete();
    }

    return kept;
};

const openFolder = async (): Promise<Directory> => await inTurn(openFolderOnce);

/** The ones a message box holds now: the same chat opened twice offers one only once. */
const held = new Set<string>();

const recordingsIn = (kept: Directory): (KeptRecording & { key: string })[] => {
    const found: (KeptRecording & { key: string })[] = [];

    for (const file of kept.list()) {
        const named = file instanceof File ? NAME.exec(file.name)?.groups : undefined;

        if (file instanceof File && named?.key !== undefined) {
            found.push({ durationMs: Number(named.durationMs), key: decodeURIComponent(named.key), uri: file.uri });
        }
    }

    return found;
};

/** Moves a finished recording to where it outlives the app, and answers where it is then: its old place when it cannot be moved. */
export const keepRecording = async (chatKey: string | undefined, { durationMs, uri }: KeptRecording): Promise<string> => {
    if (chatKey === undefined) {
        return uri;
    }

    const clip = new File(uri);

    try {
        const folder = await openFolder();

        for (const earlier of recordingsIn(folder)) {
            if (earlier.key === chatKey && !held.has(earlier.uri)) {
                deleteClip(earlier.uri);
            }
        }

        const name = `${encodeURIComponent(chatKey)}~${String(Math.round(durationMs))}.m4a`;
        const place = new File(folder, name).uri;

        if (new File(place).exists) {
            return uri;
        }

        await clip.move(folder);
        // Its old name means nothing here: an app that is ended in between leaves a file for the sweep.
        clip.rename(name);
        held.add(place);

        return place;
    } catch (error) {
        console.warn("Could not keep the voice recording for a restart.", error);

        // It follows its file, which may have moved and not have got its name.
        return clip.uri;
    }
};

/** Deletes what nobody asked for in {@link KEEP_MS}, whatever its name: nothing else empties this folder. */
const sweep = (folder: Directory, now: number): void => {
    for (const file of folder.list()) {
        if (file instanceof File && !held.has(file.uri) && now - (file.modificationTime ?? now) > KEEP_MS) {
            deleteClip(file.uri);
        }
    }
};

/** At the start of the app: a recording of a chat that is never opened again must go too. */
export const sweepKeptRecordings = async (now = Date.now()): Promise<void> => {
    sweep(await openFolder(), now);
};

/** The recording an earlier run left for this chat. It is the caller's until `letGo`. */
export const takeKeptRecording = async (chatKey: string, now = Date.now()): Promise<KeptRecording | undefined> => {
    try {
        const folder = await openFolder();
        let found: KeptRecording | undefined;

        sweep(folder, now);

        for (const { durationMs, key, uri } of recordingsIn(folder)) {
            if (key === chatKey && !held.has(uri)) {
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

    await inTurn(async () => {
        const earlier = cacheFolder();

        if (earlier.exists) {
            earlier.delete();
        }

        const kept = new Directory(await parentFolder(), FOLDER);

        if (kept.exists) {
            kept.delete();
        }
    });
};
