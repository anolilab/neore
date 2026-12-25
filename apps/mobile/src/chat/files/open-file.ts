/**
 * Hands a chat's file to the phone: downloaded into the app's cache folder, then given to the system's own sheet, which can show it, save it
 * or send it to another app. One file is kept at a time: the one before goes with the next, and at sign-out, since the app it was given to
 * may still be reading it when the sheet closes.
 */
import type { ChatFile } from "./chat-files";

export interface FileTools {
    canShare: () => Promise<boolean>;
    /** Removes everything handed out before; a missing folder is not a failure. */
    clear: () => Promise<void>;
    /** Downloads `url` to a fresh folder: the file's address on the phone, or whether the server refused it. Nothing is kept of a failure. */
    download: (url: string, name: string) => Promise<{ kind: "failed" | "refused" } | { kind: "file"; uri: string }>;
    share: (uri: string, options: { mimeType: string; title: string }) => Promise<void>;
}

/**
 * `expired`: the signed address has ended, or the file is no longer the reader's; the chat has to be read again for a new one. `left`: the chat was left meanwhile, so no sheet opens over
 * another screen.
 */
export type OpenOutcome = "expired" | "failed" | "left" | "opened" | "unsupported";

export const openChatFile = async (tools: FileTools, file: Pick<ChatFile, "mediaType" | "name" | "url">, isShown: () => boolean): Promise<OpenOutcome> => {
    try {
        if (!await tools.canShare()) {
            return "unsupported";
        }

        await tools.clear();

        const downloaded = await tools.download(file.url, file.name);

        if (downloaded.kind !== "file") {
            return downloaded.kind === "refused" ? "expired" : "failed";
        }

        if (!isShown()) {
            await tools.clear();

            return "left";
        }

        await tools.share(downloaded.uri, { mimeType: file.mediaType, title: file.name });

        return "opened";
    } catch {
        return "failed";
    }
};
