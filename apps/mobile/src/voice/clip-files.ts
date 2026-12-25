import { File } from "expo-file-system";

/** Deletes a recording. Every one is a temporary file and goes as soon as its text is in the draft, or it is discarded. */
export const deleteClip = (uri: string | undefined): void => {
    if (!uri) {
        return;
    }

    try {
        const file = new File(uri);

        if (file.exists) {
            file.delete();
        }
    } catch (error) {
        console.warn("Could not delete the voice clip.", error);
    }
};

const leftovers = { areDeleted: false };

/** Deletes, once a run, what an earlier run of the app was ended with: the recorder keeps its files in a folder of their own. */
export const deleteLeftoverClips = (current: string): void => {
    if (leftovers.areDeleted) {
        return;
    }

    leftovers.areDeleted = true;

    try {
        const file = new File(current);
        const entries = file.parentDirectory.list();

        for (const entry of entries) {
            if (entry instanceof File && entry.name.startsWith("recording-") && entry.uri !== file.uri) {
                entry.delete();
            }
        }
    } catch (error) {
        console.warn("Could not delete older voice clips.", error);
    }
};
