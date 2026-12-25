import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

import type { LocalFile } from "@/chat/attachments/file-rules";

import { isSavedAgain, jpegNameOf, photoFormatOf, photoSizeOf } from "./photo-plan";

const QUALITY = 0.85;

/**
 * The photo as it can be sent: an iPhone's HEIC as a JPEG, a heavy or very long one made smaller. Saving it again also drops what the camera
 * wrote into it, its place included. A photo that cannot be opened stays as it is, and the file rules judge it.
 */
export const preparePhoto = async (file: LocalFile): Promise<LocalFile> => {
    const format = photoFormatOf(file);

    if (format === undefined) {
        return file;
    }

    try {
        const photo = ImageManipulator.manipulate(file.uri);
        const opened = await photo.renderAsync();

        if (!isSavedAgain(file, opened)) {
            return file;
        }

        const size = photoSizeOf(opened);
        const image = await (size ? photo.resize(size) : photo).renderAsync();
        const { uri } = await image.saveAsync({ compress: QUALITY, format: format === "png" ? SaveFormat.PNG : SaveFormat.JPEG });

        // In place of the original, so the one copy is still deleted with its folder.
        await new File(uri).move(new File(file.uri), { overwrite: true });

        return { ...file, name: format === "jpeg" ? jpegNameOf(file.name) : file.name, size: new File(file.uri).size, type: `image/${format}` };
    } catch (error) {
        console.warn("Could not prepare a shared photo.", error);

        return file;
    }
};
