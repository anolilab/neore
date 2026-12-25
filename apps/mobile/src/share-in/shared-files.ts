import type { ResolvedSharePayload, SharePayload } from "expo-sharing";
import { getResolvedSharedPayloadsAsync } from "expo-sharing";
import { Platform } from "react-native";

import type { LocalFile } from "@/chat/attachments/file-rules";

import { keepFiles } from "./keep-files";

export const isFilePayload = ({ shareType }: Pick<SharePayload, "shareType">): boolean => shareType !== "text" && shareType !== "url";

/** The file name at the end of an address, as a person reads it. */
const nameOf = (uri: string): string => {
    const last = uri.split("/").at(-1) ?? uri;

    try {
        return decodeURIComponent(last);
    } catch {
        return last;
    }
};

const readResolved = async (): Promise<ResolvedSharePayload[]> => {
    try {
        return await getResolvedSharedPayloadsAsync();
    } catch (error) {
        console.warn("Could not read the shared files.", error);

        return [];
    }
};

/**
 * Where the shared files are. Android hands over addresses in the other app, which expo-sharing copies first; when it copies
 * none, the addresses are left, which no file is read from, so each is named as one that could not be. iOS has copied them
 * already, and is not asked to resolve them: that would also fetch a link shared beside them.
 */
const findFiles = async (payloads: ReadonlyArray<SharePayload>): Promise<Omit<LocalFile, "size">[]> => {
    const resolved = Platform.OS === "android" ? await readResolved() : [];

    if (resolved.length === 0) {
        return payloads.filter((payload) => isFilePayload(payload)).map(({ mimeType = "", value }) => {
            return { name: nameOf(value), type: mimeType, uri: value };
        });
    }

    return resolved.filter((payload) => isFilePayload(payload)).map(({ contentMimeType, contentUri, mimeType = "", originalName, value }) => {
        return { name: originalName ?? nameOf(value), type: contentMimeType ?? mimeType, uri: contentUri ?? value };
    });
};

/** Takes the files of a share: the app's own copies, photos made ready to send, and the names of the ones that could not be read. */
export const keepSharedFiles = async (payloads: ReadonlyArray<SharePayload>): Promise<{ files: LocalFile[]; unreadable: string[] }> =>
    await keepFiles(await findFiles(payloads));
