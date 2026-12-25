import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { isAvailableAsync, shareAsync } from "expo-sharing";

import { settleQuietly } from "@/offline/quietly";

import type { ChatFile } from "./chat-files";
import { safeFileName } from "./chat-files";
import type { FileTools, OpenOutcome } from "./open-file";
import { openChatFile } from "./open-file";
import { voicePlayer } from "./phone-voice-player";
import type { PictureTools } from "./pictures";
import { createPictures } from "./pictures";

/** Inside the cache folder, which no backup copies: `opened` holds the file handed to another app, `shown` the pictures the chat draws, `played` its voice notes. */
type FolderName = "opened" | "played" | "shown";

const folder = (name: FolderName): Directory => new Directory(Paths.cache, "chat-files", name);

/**
 * `File.downloadFileAsync` keeps no file for an answer that is not a success, and says the status only in its message. The whole phrase: a
 * failed connection's message can hold a port (`…:443`).
 */
const REFUSED = /response has status:? 4\d{2}\b/u;

const clearFolder = (name: FolderName): void => {
    const kept = folder(name);

    if (kept.exists) {
        kept.delete();
    }
};

const sweep = { isDone: false };

/** Removes what an earlier run of the app left, once and before anything new is written: nothing knows those files any more. */
export const sweepChatFiles = (): void => {
    if (sweep.isDone) {
        return;
    }

    sweep.isDone = true;

    // What cannot be removed lies in the cache directory: the next launch, or the system, takes it.
    settleQuietly(async () => clearFolder("opened"));
    settleQuietly(async () => clearFolder("shown"));
    settleQuietly(async () => clearFolder("played"));
};

/** Downloads into a folder of its own, so the file keeps its name whatever else is there. */
const downloadInto = async (name: FolderName, url: string, fileName: string): Promise<string> => {
    sweepChatFiles();

    const target = new Directory(folder(name), randomUUID());

    target.create({ intermediates: true });

    try {
        const { uri } = await File.downloadFileAsync(url, new File(target, fileName));

        return uri;
    } catch (error) {
        // Android leaves what had come of a connection that broke.
        settleQuietly(async () => target.delete());

        throw error;
    }
};

export const fileTools: FileTools = {
    canShare: isAvailableAsync,
    clear: async () => clearFolder("opened"),
    download: async (url, name) => {
        try {
            return { kind: "file", uri: await downloadInto("opened", url, name) };
        } catch (error) {
            return { kind: error instanceof Error && REFUSED.test(error.message) ? "refused" : "failed" };
        }
    },
    share: async (uri, { mimeType, title }) => {
        await shareAsync(uri, { dialogTitle: title, mimeType });
    },
};

const keptIn = (name: "played" | "shown"): PictureTools => {
    return {
        clear: async () => clearFolder(name),
        download: async (url, mediaType) => await downloadInto(name, url, safeFileName(undefined, mediaType)),
        remove: (uri) => new File(uri).parentDirectory.delete(),
    };
};

export const chatPictures = createPictures(keptIn("shown"));

/** The voice notes that were played, kept as the pictures are. Two minutes of one are 4 MB, so only a few. */
export const chatRecordings = createPictures(keptIn("played"), 8);

/** The chat whose file was handed out last, and when. */
const opened: { at: number; threadId?: string } = { at: 0 };

/** Hands a chat's file to the phone (`open-file.ts`). */
export const openThreadFile = async (threadId: string, file: ChatFile, isShown: () => boolean): Promise<OpenOutcome> => {
    opened.at = Date.now();
    opened.threadId = threadId;

    return await openChatFile(fileTools, file, isShown);
};

/** Removes the files of chats the reader may no longer see. */
export const forgetChatFiles = (threadIds: ReadonlyArray<string>): void => {
    chatPictures.forget(threadIds);
    voicePlayer.forget((threadId) => threadIds.includes(threadId));
    chatRecordings.forget(threadIds);

    if (opened.threadId !== undefined && threadIds.includes(opened.threadId)) {
        settleQuietly(fileTools.clear());
    }
};

/** Removes the files of every chat that the complete chat list, read from `readStartedAt` on, does not hold. */
export const keepChatFiles = (liveThreadIds: ReadonlyArray<string>, { readStartedAt }: { readStartedAt: number }): void => {
    chatPictures.keepOnly(liveThreadIds, { readStartedAt });
    chatRecordings.keepOnly(liveThreadIds, { readStartedAt });

    if (opened.threadId !== undefined && opened.at <= readStartedAt && !liveThreadIds.includes(opened.threadId)) {
        settleQuietly(fileTools.clear());
    }
};

/** Removes every chat file on the phone: a sign-out. */
export const clearChatFiles = async (): Promise<void> => {
    voicePlayer.close();

    // Each is tried, whatever becomes of the others.
    const results = await Promise.allSettled([chatPictures.clear(), chatRecordings.clear(), fileTools.clear()]);
    const failure = results.find((result) => result.status === "rejected");

    if (failure) {
        throw failure.reason;
    }
};
