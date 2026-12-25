import { api } from "@neore/backend/api";
import { installBearer } from "@neore/client-runtime";
import { File, UploadTask, UploadType } from "expo-file-system";

import { fetchAccessToken } from "@/auth/grant";
import { secureGrantStore } from "@/auth/secure-store";
import { sendSessions } from "@/chat/send-sessions";
import { loadConfig } from "@/lib/config";
import { getClient } from "@/lib/lunora";

import type { AttachmentList, SentFile } from "./attachment-list";
import type { UploadInput } from "./upload-file";
import { uploadChatFile, UploadError } from "./upload-file";

const sendBytes: UploadInput["sendBytes"] = async ({ headers, signal, uri, url }) =>
    await new UploadTask(new File(uri), url, {
        headers,
        httpMethod: "PATCH",
        sessionType: "foreground",
        signal,
        uploadType: UploadType.BINARY_CONTENT,
    }).uploadAsync();

/** Uploads a message box's files with the phone's own sign-in. Sign-out stops it, as it stops a send (`sendSessions`). */
export const uploadAttachments = async (attachments: AttachmentList): Promise<SentFile[] | undefined> => {
    const controller = new AbortController();
    const session = sendSessions.begin(controller);
    const { lunoraUrl } = loadConfig();

    try {
        return await attachments.upload(async (file, signal) => {
            // Asked for each file: a long upload can outlive one token.
            const jwt = await fetchAccessToken({ fetch, lunoraUrl, store: secureGrantStore });

            // A sign-out while it was asked for: nothing goes out under it.
            if (jwt === null || signal.aborted) {
                throw new UploadError("failed");
            }

            installBearer(getClient(), jwt);

            return await uploadChatFile({
                fetch,
                file,
                finalize: async (input) => await getClient().action(api.file.finalizeChatUpload, input),
                jwt,
                lunoraUrl,
                sendBytes,
                signal,
            });
        }, controller);
    } finally {
        session.end();
    }
};
