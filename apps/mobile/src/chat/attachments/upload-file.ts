import { CHAT_UPLOAD_CONTENT_MISMATCH, CHAT_UPLOAD_TOO_LARGE, CHAT_UPLOAD_UNSUPPORTED_TYPE } from "@neore/backend/chat-upload-codes";

import type { Fetch } from "@/auth/grant";

import type { LocalFile } from "./file-rules";

/** `refused`: the server will not take this file, so only removing it helps. Anything else can be tried again. */
export type UploadFailure = "failed" | "refused";

export class UploadError extends Error {
    public readonly reason: UploadFailure;

    public constructor(reason: UploadFailure) {
        super(`Upload failed: ${reason}`);
        this.name = "UploadError";
        this.reason = reason;
    }
}

const REFUSED_STATUSES: ReadonlySet<number> = new Set([413, 415]);

const REFUSED_CODES: ReadonlySet<unknown> = new Set([CHAT_UPLOAD_CONTENT_MISMATCH, CHAT_UPLOAD_TOO_LARGE, CHAT_UPLOAD_UNSUPPORTED_TYPE]);

const failureOfStatus = (status: number): UploadError => new UploadError(REFUSED_STATUSES.has(status) ? "refused" : "failed");

export const uploadFailureOf = (error: unknown): UploadFailure => {
    if (error instanceof UploadError) {
        return error.reason;
    }

    return REFUSED_CODES.has((error as { data?: { code?: unknown } } | null)?.data?.code) ? "refused" : "failed";
};

export interface UploadInput {
    fetch: Fetch;
    file: LocalFile;
    /** `file.finalizeChatUpload`: checks what arrived and answers the id a message attaches. */
    finalize: (input: { filename: string; uploadId: string }) => Promise<{ fileId: string }>;
    jwt: string;
    lunoraUrl: string;
    /** Sends the file's bytes from disk as the body of a PATCH, and answers its status. */
    sendBytes: (input: { headers: Record<string, string>; signal: AbortSignal; uri: string; url: string }) => Promise<{ status: number }>;
    signal: AbortSignal;
}

/** How long the create may take: it carries no bytes. As long as a chat's start (`CHAT_START_TIMEOUT_MS`). */
export const CREATE_TIMEOUT_MS = 15_000;

/** Asks for an upload, and gives up after {@link CREATE_TIMEOUT_MS}: the phone's `fetch` has no deadline of its own. */
const createUpload = async (fetch: Fetch, url: string, init: RequestInit, signal: AbortSignal): Promise<Response> => {
    const deadline = new AbortController();
    const stop = (): void => {
        deadline.abort();
    };
    const timer = setTimeout(stop, CREATE_TIMEOUT_MS);

    signal.addEventListener("abort", stop);

    try {
        return await fetch(url, { ...init, signal: deadline.signal });
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
    }
};

/**
 * Uploads one file for a message, by the backend's upload route (`backend/lunora/lib/upload-route.ts`): a create that declares
 * its size and type, its bytes in one TUS request, then the finalize. The bytes go from disk through the native uploader,
 * never through JavaScript memory or a function's arguments. A failed upload starts over; its staged part expires on the server.
 */
export const uploadChatFile = async ({ fetch, file, finalize, jwt, lunoraUrl, sendBytes, signal }: UploadInput): Promise<string> => {
    const headers = { Authorization: `Bearer ${jwt}`, "Tus-Resumable": "1.0.0" };
    const created = await createUpload(
        fetch,
        `${lunoraUrl}/uploads`,
        {
            headers: { ...headers, "Upload-Length": String(file.size), "Upload-Metadata": `mimeType ${btoa(file.type)}` },
            method: "POST",
        },
        signal,
    );
    // The id is the last part of the new upload's address. The address itself is built here, so the token goes to no other host.
    const [address = ""] = (created.headers.get("Location") ?? "").split("?", 1);
    const uploadId = address.split("/").at(-1) ?? "";

    if (uploadId === "" || !created.ok) {
        throw failureOfStatus(created.status);
    }

    const sent = await sendBytes({
        headers: { ...headers, "Content-Type": "application/offset+octet-stream", "Upload-Offset": "0" },
        signal,
        uri: file.uri,
        url: `${lunoraUrl}/uploads/${uploadId}`,
    });

    if (sent.status !== 200 && sent.status !== 204) {
        throw failureOfStatus(sent.status);
    }

    if (signal.aborted) {
        throw new UploadError("failed");
    }

    const { fileId } = await finalize({ filename: file.name, uploadId });

    return fileId;
};
