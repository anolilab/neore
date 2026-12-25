/**
 * An image or video someone uploaded to the Git host with a pull request: `GET /source-control/media/{ticket}?url=…&comment=…`.
 *
 * The page cannot load one itself: a private upload wants the person's sign-in on the host. So the backend reads it with the person's
 * own token, never with a cookie. Which address that is, and that the upload is one of this pull request's repository, is the driver's
 * to say (`HostDriver.readUpload`); a token goes to the host's API origin alone, and an address on another origin that the host hands
 * out (its file storage) is fetched here WITHOUT it. What comes back is held to a size and to the kinds a browser shows as a picture or
 * a video, told by the first bytes, and is sent so that it can never run as a page.
 */
import type { HttpActionCtx } from "lunorash/server";

import { fetchWithDeadline } from "../lib/fetch-timeout";
import { inSystemShard } from "../lib/http-shard";
import { checkRateLimit } from "../lib/rate-limiter";
import { isHostCapabilityAvailable } from "./capabilities";
import { parseHostAddress } from "./host-address";
import { maxBytesOf, mediaByName, SIGNATURE_BYTES, sniffMedia } from "./media-kinds";
import type { MediaTicket } from "./media-ticket";
import { readMediaTicket } from "./media-ticket";
import { openHost } from "./open-host";
import { readFromHost } from "./read-host";
import { discard } from "./response";

/** The deadline covers the whole body, and a video is long. */
const MEDIA_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_URL_CHARS = 2000;
const MAX_COMMENT_ID_CHARS = 128;
/** One range from the start of the file or from the middle of it; any other form is answered with the whole file. */
const RANGE = /^bytes=(?<start>\d{1,12})-(?<end>\d{0,12})$/u;
const CONTENT_RANGE = /^bytes (?<start>\d+)-\d+\/(?<total>\d+)$/u;

const HEADERS = {
    "Accept-Ranges": "bytes",
    // The address names one person's ticket: their browser may keep the answer, nothing in between may.
    "Cache-Control": "private, max-age=3600",
    "Content-Disposition": "inline",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    // The app is on an origin of its own.
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
} as const;

const refuse = (status: 404 | 413 | 415 | 429 | 502): Response =>
    new Response(null, { headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }, status });

/** An address the host hands out may be anywhere, but never without https or inside a private network. */
const isPublicAddress = (address: string): boolean =>
    URL.canParse(address) && address.startsWith("https://") && !("problem" in parseHostAddress(new URL(address).origin));

interface Part {
    end: number;
    start: number;
}

/**
 * The body as it comes, with its first bytes put back in front, ended with an error once it is longer than it may be. `part` cuts those
 * bytes out of a whole file.
 */
const passOn = (first: Uint8Array, reader: ReadableStreamDefaultReader<Uint8Array>, maxBytes: number, part?: Part): ReadableStream<Uint8Array> => {
    let read = 0;
    let head: Uint8Array | undefined = first;

    return new ReadableStream<Uint8Array>({
        cancel: async (reason) => {
            await reader.cancel(reason);
        },
        pull: async (controller) => {
            for (;;) {
                const { done, value } = head === undefined ? await reader.read() : { done: false, value: head };

                head = undefined;

                if (done || value === undefined) {
                    controller.close();

                    return;
                }

                const from = read;

                read += value.byteLength;

                if (read > maxBytes) {
                    await reader.cancel();
                    controller.error(new Error("The upload is larger than this shows"));

                    return;
                }

                const wanted = part === undefined ? value : value.subarray(Math.max(0, part.start - from), Math.max(0, part.end + 1 - from));

                if (wanted.byteLength > 0) {
                    controller.enqueue(wanted);
                }

                if (part !== undefined && read > part.end) {
                    await reader.cancel();
                    controller.close();

                    return;
                }

                // A pull that hands on nothing is not repeated: read on until there is something.
                if (wanted.byteLength > 0) {
                    return;
                }
            }
        },
    });
};

/** The first bytes of a body, enough to tell what it is, and the reader to go on from. */
const readStart = async (response: Response): Promise<{ first: Uint8Array; reader: ReadableStreamDefaultReader<Uint8Array> } | null> => {
    const reader = response.body?.getReader();

    if (reader === undefined) {
        return null;
    }

    let first = new Uint8Array();

    while (first.byteLength < SIGNATURE_BYTES) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        const joined = new Uint8Array(first.byteLength + value.byteLength);

        joined.set(first);
        joined.set(value, first.byteLength);
        first = joined;
    }

    return { first, reader };
};

/** The part of a whole file of `length` bytes that was asked for: a host may serve none, and a player that asks for one plays nothing else. */
const partOf = (range: string | null, length: number): Part | undefined => {
    const groups = RANGE.exec(range ?? "")?.groups;
    const start = Number(groups?.["start"] ?? NaN);

    if (!Number.isSafeInteger(length) || Number.isNaN(start) || start >= length) {
        return undefined;
    }

    const end = groups?.["end"] === "" ? length - 1 : Math.min(Number(groups?.["end"]), length - 1);

    return end < start ? undefined : { end, start };
};

/** The upload as the page gets it, or a refusal. `name` is the end of its address: all a part from the middle has to tell its kind by. */
export const answerMedia = async (upload: Response, name: string, asked: string | null): Promise<Response> => {
    const range = CONTENT_RANGE.exec(upload.headers.get("content-range") ?? "")?.groups;
    const isPart = upload.status === 206 && range !== undefined;
    const isFromStart = !isPart || range["start"] === "0";
    // Of a body that came packed, the length is the packed one's.
    const packed = upload.headers.get("content-encoding") !== null;
    const length = packed ? NaN : Number(upload.headers.get("content-length") ?? NaN);
    const total = isPart ? Number(range["total"]) : length;
    const start = await readStart(upload).catch(() => null);

    if (start === null) {
        await discard(upload);

        return refuse(502);
    }

    const { first, reader } = start;
    // A first part can be shorter than a signature (a player asks for two bytes to see whether parts are served).
    const type = isFromStart && first.byteLength >= SIGNATURE_BYTES ? sniffMedia(first) : mediaByName(name);

    if (type === null || total > maxBytesOf(type)) {
        await reader.cancel().catch(() => undefined);

        return refuse(type === null ? 415 : 413);
    }

    const part = isPart ? undefined : partOf(asked, length);
    let contentRange = isPart ? upload.headers.get("content-range") : null;

    if (part !== undefined) {
        contentRange = `bytes ${String(part.start)}-${String(part.end)}/${String(length)}`;
    }

    const size = part === undefined ? length : part.end - part.start + 1;

    return new Response(passOn(first, reader, maxBytesOf(type), part), {
        headers: {
            ...HEADERS,
            ...(Number.isSafeInteger(size) && { "Content-Length": String(size) }),
            ...(contentRange !== null && { "Content-Range": contentRange }),
            "Content-Type": type,
        },
        status: contentRange === null ? 200 : 206,
    });
};

const nameOf = (address: string): string => new URL(address).pathname.split("/").at(-1) ?? "";

const readMedia = async (
    context: HttpActionCtx,
    { number, repository, userId }: MediaTicket,
    wanted: { commentId: string | null; range: string | null; url: string },
): Promise<Response> => {
    const { ok } = await checkRateLimit(context, "sourceControl/media", { key: userId });

    if (!ok) {
        return refuse(429);
    }

    const { driver, readToken } = await openHost(context, userId, repository);
    const { readUpload } = driver;

    if (readUpload === undefined || !isHostCapabilityAvailable(driver.view.capabilities, "pullRequest.media")) {
        return refuse(404);
    }

    const { commentId, range, url } = wanted;
    const read = await readFromHost(driver, await readToken(), async (request) => {
        return {
            answer: await readUpload(request, { number, repository }, { commentId, url }, { timeoutMs: MEDIA_TIMEOUT_MS, ...(range !== null && { range }) }),
        };
    });

    if (read.status !== "ok") {
        return refuse(read.status === "rate_limited" ? 429 : 404);
    }

    const { answer } = read;
    const location = answer.headers.get("location");

    if (location === null) {
        return await answerMedia(answer, nameOf(url), range);
    }

    // The file's own address, good for a moment. The token stays behind, and nothing it might lead to is followed.
    if (!isPublicAddress(location)) {
        return refuse(404);
    }

    const stored = await fetchWithDeadline(location, {
        headers: range === null ? {} : { Range: range },
        redirect: "manual",
        timeoutMs: MEDIA_TIMEOUT_MS,
    }).catch(() => null);

    if (stored === null || !stored.ok) {
        await stored?.body?.cancel().catch(() => undefined);

        return refuse(stored === null ? 502 : 404);
    }

    return await answerMedia(stored, nameOf(location), range);
};

/** The route. Nothing the request says is acted on before its ticket is proven, and the account is the one the ticket names. */
export const serveMedia = async (context: HttpActionCtx, request: Request, ticket: string): Promise<Response> => {
    const opened = await readMediaTicket(ticket, Date.now());
    const query = new URL(request.url).searchParams;
    const url = query.get("url") ?? "";
    const commentId = query.get("comment");

    if (opened === undefined || url.length > MAX_URL_CHARS || !URL.canParse(url) || (commentId?.length ?? 0) > MAX_COMMENT_ID_CHARS) {
        return refuse(404);
    }

    const range = request.headers.get("range");

    return await inSystemShard(
        context,
        opened.userId,
        async (shardCtx) => await readMedia(shardCtx, opened, { commentId, range: range !== null && RANGE.test(range) ? range : null, url }),
    );
};
