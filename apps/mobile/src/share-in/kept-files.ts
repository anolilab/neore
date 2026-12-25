import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";

import type { LocalFile } from "@/chat/attachments/file-rules";

/** The app's own copies of shared files, a folder each, in the cache directory. A share lives in memory only, so a launch finds none it needs. */
const keptFolder = (): Directory => new Directory(Paths.cache, "shared-files");

const deleteQuietly = (folder: Directory): void => {
    try {
        if (folder.exists) {
            folder.delete();
        }
    } catch {
        // It is in the cache directory: the next launch, or the system, deletes it.
    }
};

/** Deletes the copies an earlier run left behind: its shares ended with it. */
export const deleteLeftoverFiles = (): void => {
    deleteQuietly(keptFolder());
};

/** Deletes one shared file's copy: it uploaded, was removed, or nobody will open its share any more. */
export const discardFile = (uri: string): void => {
    deleteQuietly(new File(uri).parentDirectory);
};

/** Moves a file out of expo-sharing's folder, which its next clear empties, into the app's own. `undefined` when it cannot be read. */
export const keepFile = async ({ name, type, uri }: Omit<LocalFile, "size">): Promise<LocalFile | undefined> => {
    const folder = new Directory(keptFolder(), randomUUID());

    try {
        folder.create({ intermediates: true });
        // Not under the shared name, which is another app's text: that one is only shown and sent.
        await new File(uri).move(new File(folder, "file"));

        const kept = new File(folder, "file");

        return { name, size: kept.size, type, uri: kept.uri };
    } catch (error) {
        console.warn("Could not read a shared file.", error);
        deleteQuietly(folder);

        return undefined;
    }
};
