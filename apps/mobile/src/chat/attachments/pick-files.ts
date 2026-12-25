import { getDocumentAsync } from "expo-document-picker";
import type { ImagePickerAsset } from "expo-image-picker";
import { launchCameraAsync, launchImageLibraryAsync, requestCameraPermissionsAsync } from "expo-image-picker";

import type { LocalFile } from "./file-rules";

/** Where a file for the message comes from. */
export type FileSource = "camera" | "files" | "photos";

export type PickedFile = Omit<LocalFile, "size">;

/** `denied`: the camera is not allowed. `canAskAgain` is false once only the system settings can allow it. */
export type PickOutcome = { canAskAgain: boolean; kind: "denied" } | { files: PickedFile[]; kind: "picked" };

const NOTHING: PickOutcome = { files: [], kind: "picked" };

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/** The camera gives a photo no name a person would know it by. */
const photoName = (at: Date): string =>
    `photo-${String(at.getFullYear())}-${twoDigits(at.getMonth() + 1)}-${twoDigits(at.getDate())}-${twoDigits(at.getHours())}${twoDigits(at.getMinutes())}${twoDigits(at.getSeconds())}.jpg`;

const photoOf = ({ fileName, mimeType = "", uri }: ImagePickerAsset): PickedFile => {
    return { name: fileName ?? uri.split("/").at(-1) ?? uri, type: mimeType, uri };
};

const takePhoto = async (): Promise<PickOutcome> => {
    const permission = await requestCameraPermissionsAsync();

    if (!permission.granted) {
        return { canAskAgain: permission.canAskAgain, kind: "denied" };
    }

    const { assets } = await launchCameraAsync({ mediaTypes: ["images"], quality: 1 });

    if (assets === null) {
        return NOTHING;
    }

    return {
        files: assets.map(({ mimeType = "image/jpeg", uri }) => {
            return { name: photoName(new Date()), type: mimeType, uri };
        }),
        kind: "picked",
    };
};

/** The system's own picker, which needs no permission: the app gets the chosen photos and nothing else of the library. */
const pickPhotos = async (room: number): Promise<PickOutcome> => {
    const { assets } = await launchImageLibraryAsync({ allowsMultipleSelection: room > 1, mediaTypes: ["images"], orderedSelection: true, quality: 1, selectionLimit: room });

    return assets === null ? NOTHING : { files: assets.map((asset) => photoOf(asset)), kind: "picked" };
};

/** Every type can be chosen: a picker held to the allowed types greys out source files its system has no type for. The file rules say why one is refused. */
const pickDocuments = async (): Promise<PickOutcome> => {
    const { assets } = await getDocumentAsync({ copyToCacheDirectory: true, multiple: true, type: "*/*" });

    if (assets === null) {
        return NOTHING;
    }

    return {
        files: assets.map(({ mimeType = "", name, uri }) => {
            return { name, type: mimeType, uri };
        }),
        kind: "picked",
    };
};

/** Opens the camera or a system picker. `room` is how many more files the message takes. No files when it was closed. Rejects when it cannot open. */
export const pickFiles = async (source: FileSource, room: number): Promise<PickOutcome> => {
    if (source === "camera") {
        return await takePhoto();
    }

    return source === "photos" ? await pickPhotos(room) : await pickDocuments();
};
