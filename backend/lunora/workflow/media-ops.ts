/**
 * A frame a video node hands to the next clip. A `frame-start` or `frame-end` wire is cut from the
 * clip its source produced in this run by fal's frame extraction, then stored as a chat file the
 * run's owner can read. Nothing is captured in the browser and no earlier run's frame is reused.
 */
import { LunoraError, v } from "lunorash/server";

import { storeFile } from "../agent/client";
import { internalAction } from "../_generated/server";
import { contentMatchesType, SNIFF_BYTES } from "../lib/content-sniff";
import { FETCH_TIMEOUT_LONG_MS, fetchOk } from "../lib/fetch-timeout";
import { MAX_LENGTH } from "../lib/validators";
import type { FrameKind } from "./mentions";
import { chargePaidCall } from "./video-billing";

export const FRAME_EXTRACT_ENDPOINT = "fal-ai/ffmpeg-api/extract-frame";

/** fal's name for each frame a wire can carry. */
const FAL_FRAME_TYPE: Record<FrameKind, "first" | "last"> = { end: "last", start: "first" };

const POLL_INTERVAL_MS = 1000;

/**
 * The whole poll window. Extraction takes seconds; a request still queued after this is abandoned
 * (fal bills it either way, so there is no point waiting on it inside a run).
 */
export const EXTRACT_DEADLINE_MS = 3 * 60 * 1000;

/** fal's queue host. The platform key is sent to the URLs fal returns, so only this host is followed. */
const FAL_QUEUE_HOST = "queue.fal.run";

/** The types a frame is stored as. A frame is a still image, so a video or a document is refused. */
const FRAME_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);

/** A `Content-Type` value's bare, lowercased type; empty when there is none. */
const frameTypeOf = (value: string | null | undefined): string => value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

const unsupportedFrameMessage = (type: string): string => `fal.ai returned a frame of type ${type || "unknown"}; only JPEG, PNG and WebP frames are stored`;

/** The most bytes a frame may be. A frame is a single decoded image; anything larger is not one we asked for. */
export const FRAME_MAX_BYTES = 20 * 1024 * 1024;

interface FalExtractResult {
    images?: { content_type?: string; url?: string }[];
}

/**
 * A URL fal returned for polling or the result. It must be https on the queue host the submit used:
 * a response that names any other host would receive the platform key.
 */
const assertFalQueueUrl = (value: string | undefined, name: string): string => {
    let url: URL | undefined;

    try {
        url = new URL(value ?? "");
    } catch {
        url = undefined;
    }

    if (url?.protocol !== "https:" || url.hostname !== FAL_QUEUE_HOST) {
        throw new Error(`fal.ai returned a ${name} outside ${FAL_QUEUE_HOST}; the key is not sent to it`);
    }

    return url.href;
};

/**
 * The host fal serves its output files from (`v3.fal.media`, `fal.media`). The frame is downloaded with no key,
 * but the URL is still fal's word, so only an https URL on that host is fetched.
 */
const FAL_MEDIA_HOST = /^(?:[a-z0-9-]+\.)*fal\.media$/u;

const assertFalMediaUrl = (value: string | undefined): string => {
    let url: URL | undefined;

    try {
        url = new URL(value ?? "");
    } catch {
        url = undefined;
    }

    if (url?.protocol !== "https:" || !FAL_MEDIA_HOST.test(url.hostname)) {
        throw new Error("fal.ai returned a frame URL outside fal.media; the frame is not fetched");
    }

    return url.href;
};

/**
 * The body's bytes, read against `maxBytes` as they arrive. A declared length over the cap is refused
 * before any byte is read; an undeclared one is cut off once it passes the cap. Either way the body is
 * cancelled rather than left open.
 */
const readFrameBytes = async (response: Response, maxBytes: number): Promise<Uint8Array> => {
    const tooLarge = `fal.ai frame exceeds ${FRAME_MAX_BYTES} bytes`;
    const declared = Number(response.headers.get("content-length"));

    if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel();
        throw new Error(tooLarge);
    }

    const reader = response.body?.getReader();

    if (!reader) {
        return new Uint8Array();
    }

    const chunks: Uint8Array[] = [];
    let total = 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        total += value.byteLength;

        if (total > maxBytes) {
            await reader.cancel();
            throw new Error(tooLarge);
        }

        chunks.push(value);
    }

    const bytes = new Uint8Array(total);
    let offset = 0;

    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return bytes;
};

/**
 * The frame's bytes from fal's media host, typed and sniffed before they are stored. The download follows no redirect, and
 * `falType` (fal's own type, possibly empty) is checked before it. Without it, the download's Content-Type stands in.
 */
const downloadFrame = async (url: string, falType: string): Promise<Blob> => {
    // Checked before the download: a 3xx would name a host fal did not.
    const download = await fetchOk(assertFalMediaUrl(url), {
        errorPrefix: "Frame download failed",
        redirect: "manual",
        timeoutMs: FETCH_TIMEOUT_LONG_MS,
    });
    const declaredType = falType || frameTypeOf(download.headers.get("content-type"));

    if (!FRAME_TYPES.has(declaredType)) {
        await download.body?.cancel();
        throw new Error(unsupportedFrameMessage(declaredType));
    }

    const bytes = await readFrameBytes(download, FRAME_MAX_BYTES);

    // The leading bytes must agree with the type the frame is stored as.
    if (!contentMatchesType(bytes.subarray(0, SNIFF_BYTES), declaredType)) {
        throw new Error(`fal.ai returned frame bytes that do not match the declared type ${declaredType}`);
    }

    return new Blob([bytes], { type: declaredType });
};

/**
 * One frame of a clip, from fal's queue. The request is submitted ONCE: a failed poll or download
 * throws rather than submitting again, because every submit is billed. A caller that retries the
 * whole run pays for the frame again, which is the price of a fresh run, not of this helper.
 */
export const extractFrameImage = async (
    videoUrl: string,
    frame: FrameKind,
    apiKey: string,
    pollIntervalMs = POLL_INTERVAL_MS,
    onSubmitted?: () => void,
): Promise<Blob> => {
    // Every request that carries the key refuses a redirect: a 3xx would otherwise be
    // followed to whatever host it names, with the `Authorization` header. "manual" hands
    // the 3xx to `fetchOk`, which throws on it; a Worker does not know "error".
    const headers = { Authorization: `Key ${apiKey}` };
    const submit = await fetchOk(`https://${FAL_QUEUE_HOST}/${FRAME_EXTRACT_ENDPOINT}`, {
        body: JSON.stringify({ frame_type: FAL_FRAME_TYPE[frame], video_url: videoUrl }),
        errorPrefix: "fal.ai frame extraction failed",
        headers: { ...headers, "Content-Type": "application/json" },
        includeBody: true,
        method: "POST",
        redirect: "manual",
    });

    // fal has accepted the request, so it is billed from here on, whatever the rest of the call does.
    onSubmitted?.();

    const queued = (await submit.json()) as { response_url?: string; status_url?: string };

    if (!queued.status_url || !queued.response_url) {
        throw new Error("fal.ai returned no queue URLs for the frame");
    }

    // Checked before the first keyed request: a rejected URL has received nothing.
    const statusUrl = assertFalQueueUrl(queued.status_url, "status URL");
    const resultUrl = assertFalQueueUrl(queued.response_url, "result URL");
    const deadline = Date.now() + EXTRACT_DEADLINE_MS;

    while (Date.now() < deadline) {
        const statusResponse = await fetchOk(statusUrl, { errorPrefix: "fal.ai frame status failed", headers, redirect: "manual" });
        const status = (await statusResponse.json()) as { error?: string; status?: string };

        if (status.status === "COMPLETED") {
            const resultResponse = await fetchOk(resultUrl, { errorPrefix: "fal.ai frame result failed", headers, redirect: "manual" });
            const result = (await resultResponse.json()) as FalExtractResult;
            const image = result.images?.[0];

            if (!image?.url) {
                throw new Error("fal.ai returned no frame image");
            }

            // fal's type is optional. One it names that is not a still image is refused before anything is downloaded.
            const falType = frameTypeOf(image.content_type);

            if (falType !== "" && !FRAME_TYPES.has(falType)) {
                throw new Error(unsupportedFrameMessage(falType));
            }

            return await downloadFrame(image.url, falType);
        }

        if (status.status !== "IN_QUEUE" && status.status !== "IN_PROGRESS") {
            throw new Error(`fal.ai frame extraction failed: ${status.error ?? status.status ?? "unknown status"}`);
        }

        await new Promise((resolve) => {
            setTimeout(resolve, pollIntervalMs);
        });
    }

    throw new Error("fal.ai frame extraction timed out");
};

/**
 * Extracts a frame of a clip and stores it for `userId`. Called by a video node that has a frame wire. The
 * extraction is charged here, once fal has accepted it (`charge`, keyed by the run and the source clip so
 * the second reader of the frame pays nothing): a failure before that, such as a missing key or a refused
 * submit, is not billed, and a failure after it still is.
 */
export const extractVideoFrame = internalAction
    .input({
        charge: v.optional(
            v.object({
                costMicrodollars: v.number(),
                orgId: v.string().max(MAX_LENGTH.id),
                requestId: v.string().max(MAX_LENGTH.long),
            }),
        ),
        frame: v.union(v.literal("start"), v.literal("end")),
        threadId: v.string().max(MAX_LENGTH.id),
        userId: v.string().max(MAX_LENGTH.id),
        videoUrl: v.string().max(MAX_LENGTH.url),
    })
    .output(v.object({ fileId: v.string(), mimeType: v.string() }))
    .action(async ({ args: { charge, frame, threadId, userId, videoUrl }, ctx: context }) => {
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        let accepted = false;
        let blob: Blob;

        try {
            blob = await extractFrameImage(videoUrl, frame, falApiKey, POLL_INTERVAL_MS, () => {
                accepted = true;
            });
        } finally {
            if (accepted && charge) {
                await chargePaidCall(context, { ...charge, modelId: FRAME_EXTRACT_ENDPOINT }, userId);
            }
        }

        const { file } = await storeFile(context, blob, { threadId, userId });

        return { fileId: file.fileId, mimeType: blob.type };
    });
