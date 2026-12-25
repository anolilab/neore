import type { LocalFile } from "@/chat/attachments/file-rules";

import { keepFile } from "./kept-files";
import { preparePhoto } from "./prepare-photo";

/** Moves files another app or a picker handed over into the app's own folder, photos made ready to send, and names the ones that could not be read. */
export const keepFiles = async (found: ReadonlyArray<Omit<LocalFile, "size">>): Promise<{ files: LocalFile[]; unreadable: string[] }> => {
    const kept = await Promise.all(found.map(async (file) => await keepFile(file)));
    const files: LocalFile[] = [];

    for (const file of kept) {
        if (file !== undefined) {
            // eslint-disable-next-line no-await-in-loop -- one at a time: an open photo takes tens of megabytes of memory
            files.push(await preparePhoto(file));
        }
    }

    return {
        files,
        unreadable: found.filter((_file, index) => kept[index] === undefined).map(({ name }) => name),
    };
};
