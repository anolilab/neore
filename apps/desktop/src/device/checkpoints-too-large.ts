/**
 * Which folders' latest copy was too large to make, for the local window only. The switch stays on and the next turn tries again, so the window says
 * why a turn was not copied and where the weight is. A note holds one top-level name at most, never a path, and nothing here is posted.
 */
import type { TooLargeNote } from "../acp/checkpoints";
import type { AcpView } from "../acp/types";

/** What the window gets for one folder. */
export interface TooLargeFolder {
    /** The one top-level name that held most of what went over; absent when no single directory did. */
    directory?: string;
}

/** The notes of folders whose checkpoints switch is on, by folder id (a folder with none is absent). A folder switched off has nothing to say. */
export const tooLargeFolders = (notes: ReadonlyArray<TooLargeNote>, view: AcpView): Record<string, TooLargeFolder> => {
    const found: Record<string, TooLargeFolder> = {};

    for (const note of notes) {
        if (view.folderFeatures?.[note.folderId]?.checkpoints === true) {
            found[note.folderId] = note.directory === undefined ? {} : { directory: note.directory };
        }
    }

    return found;
};
