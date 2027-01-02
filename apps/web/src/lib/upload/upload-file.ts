/**
 * Send a file to the backend's upload route (`backend/lunora/lib/upload-route.ts`)
 * over TUS — chunked and resumable, with progress — and answer its upload id,
 * which the finalize procedures take: `file.finalizeChatUpload`,
 * `vault_functions.saveVaultFile`, `chat_import_functions.startImportJob`.
 *
 * The session's bearer token rides the `Authorization` header of every request,
 * never the URL. It is read once per upload, since a 25 MB file finishes well
 * inside the token's lifetime; a `knowledge` upload or a file over 25 MB, which
 * may be 2 GiB, reads a new one when the held one runs out.
 *
 * A `knowledge` upload reserves its size against the quota from its create, so one
 * cancelled or failed here is terminated (TUS `DELETE`), which frees it at once.
 * So is any upload over 25 MB, which would otherwise leave its parts behind.
 */
import { createTusAdapter } from "@lunora/client/upload";
import { exceedsDocumentLimit } from "@neore/backend/document-limits";
import { tokenStillValid } from "@neore/client-runtime";

import getSessionToken from "@/lib/auth/server-functions";
import env from "@/lib/env";
import { acquireUnloadGuard } from "@/lib/unload-guard";

import { failureFor, UploadFailedError } from "./upload-error";

/** The HTTP status the TUS client's error carries, or 0 for a transport failure. */
const statusOf = (error: unknown): number =>
    typeof error === "object" && error !== null && "status" in error && typeof error.status === "number" ? error.status : 0;

const bearerHeaders = (token: null | string | undefined): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {});

/** The headers of each request of an upload that can outlast its token: the held one while it is still good, else a new one. */
const renewedBearerHeaders = (): (() => Promise<Record<string, string>>) => {
    let held: { readAt: number; token: string } | undefined;

    return async () => {
        if (!held || !tokenStillValid(held.token, held.readAt)) {
            const readAt = Date.now();
            const token = await getSessionToken();

            // No answer keeps the last one: the server says whether it still holds.
            if (token) {
                held = { readAt, token };
            }
        }

        return bearerHeaders(held?.token);
    };
};

/** How long a termination may take. */
const TERMINATE_TIMEOUT_MS = 15_000;

/** How long `@lunora/storage` leases an upload to the chunk being written: its own 60 s, which it does not export. */
const UPLOAD_LEASE_MS = 60_000;

/**
 * When a refused termination is sent again. Soon, as the server lets go once it sees the cut-off chunk fail; then once the lease has
 * run out, which is all that frees it where the runtime cancelled that request instead.
 */
const TERMINATE_RETRY_DELAYS_MS = [3000, UPLOAD_LEASE_MS + 1000];

/** Where an upload URL's query or fragment starts. */
const URL_SUFFIX = /[?#]/u;

/**
 * TUS termination of an upload given up on, sent again while the server is still writing a chunk of it (409, or 423). A failure is
 * ignored: the server's reap drops the upload then.
 */
const terminateUpload = async (url: string, headers: () => Promise<Record<string, string>>, delays = TERMINATE_RETRY_DELAYS_MS): Promise<void> => {
    try {
        const { status } = await fetch(url, {
            headers: { ...(await headers()), "Tus-Resumable": "1.0.0" },
            method: "DELETE",
            signal: AbortSignal.timeout(TERMINATE_TIMEOUT_MS),
        });

        const [delay, ...later] = delays;

        if (delay !== undefined && (status === 409 || status === 423)) {
            await new Promise<void>((resolve) => {
                setTimeout(resolve, delay);
            });
            await terminateUpload(url, headers, later);
        }
    } catch {
        // Nothing to tell the person: the upload has already ended for them.
    }
};

export interface UploadFileOptions {
    /** The type the file is stored, and checked, as — `file.type` is empty for some extensions. */
    contentType: string;

    /** Whole percent, 0–100, as bytes are acknowledged by the server. */
    onProgress?: (percent: number) => void;

    /**
     * What the file is for, declared on the create. `reference-media` takes a
     * workflow's video and audio (`document-limits.ts`); `knowledge` a
     * knowledge-base document, which `knowledge.uploads.finalizeKnowledgeUpload`
     * takes; absent is a chat attachment, which refuses that video and audio.
     */
    purpose?: "knowledge" | "reference-media";
    signal?: AbortSignal;
}

const sendFile = async (file: File, { contentType, onProgress, purpose, signal }: UploadFileOptions): Promise<string> => {
    // Set for an upload that can outlast its token, which is also terminated when given up: a `knowledge` one (it reserves quota)
    // or a large one.
    const renewed = purpose === "knowledge" || exceedsDocumentLimit(file.size) ? renewedBearerHeaders() : undefined;
    const headers = renewed ?? bearerHeaders(await getSessionToken());
    const endpoint = new URL("/uploads", env.VITE_LUNORA_URL);

    if (purpose) {
        endpoint.searchParams.set("purpose", purpose);
    }

    // The upload's own URL, once the create has answered with it.
    let uploadUrl: string | undefined;
    const adapter = createTusAdapter({
        endpoint: endpoint.href,
        headers,
        // `mimeType` wins over the client's own `filetype` (= `file.type`) on the server.
        metadata: { mimeType: contentType },
        // Not the adapter's `terminateOnAbort`: it drops the answer, and a refused `DELETE` is sent again.
        ...(renewed && {
            onBeforeRequest: ({ method, url }) => {
                // Every request but the create names the upload.
                if (method !== "POST") {
                    uploadUrl = url;
                }

                return {};
            },
        }),
    });
    const giveUp = (): void => {
        if (renewed && uploadUrl !== undefined) {
            void terminateUpload(uploadUrl, renewed);
        }
    };

    if (onProgress) {
        // The client rounds, so it says 100 with bytes still to send: 100 waits for the upload to complete.
        adapter.setOnProgress((percent) => onProgress(Math.min(99, percent)));
    }

    signal?.addEventListener("abort", () => adapter.abort(), { once: true });

    try {
        const { id } = await adapter.upload(file);

        // The last byte can beat a cancel.
        signal?.throwIfAborted();
        onProgress?.(100);

        // The TUS client (`@visulima/storage-client`, behind `@lunora/client/upload`) takes the id as the upload URL's last segment,
        // query and all, and the server's `Location` keeps the create's `?purpose=`.
        const [uploadId = ""] = id.split(URL_SUFFIX, 1);

        return uploadId;
    } catch (error) {
        // Cancelled or failed, nothing will finalize this upload.
        giveUp();

        if (signal?.aborted) {
            throw new DOMException("The upload was aborted", "AbortError");
        }

        const status = statusOf(error);

        throw new UploadFailedError(failureFor(status), status, error);
    }
};

export const uploadFile = async (file: File, options: UploadFileOptions): Promise<string> => {
    if (options.signal?.aborted) {
        throw new DOMException("The upload was aborted", "AbortError");
    }

    // The bytes leave from this tab, so closing it ends the upload.
    const releaseUnloadGuard = acquireUnloadGuard();

    try {
        return await sendFile(file, options);
    } finally {
        releaseUnloadGuard();
    }
};
