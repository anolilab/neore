/**
 * `POST /voice/transcribe?durationMs=…` — a recording's bytes in, its text out, for the phone's message box. A route and not a
 * procedure because a recording of several minutes is larger than an RPC body may be, and not the upload route because an upload
 * is staged in storage: the audio goes from this request to the gateway and is written nowhere. The rules and the metering are
 * `lib/transcribe.ts`.
 *
 * What is refused before the audio is sent on has a status of its own. Once the provider is asked, the answer is a 200 whose body
 * begins with spaces, one every few seconds, and ends with the JSON: a long recording takes the provider longer than a phone's
 * network stack waits in silence (60 seconds). So a failure from then on is in the body, `{ error: { code, message } }` like the others.
 */
import type { HttpActionCtx } from "lunorash/server";
import { LunoraError } from "lunorash/server";

import { getCurrentUserInternal } from "../auth/lib/helper";
import { MAX_DICTATION_SECONDS } from "../lib/document-limits";
import { logger } from "../lib/logger";
import { checkRateLimit, getRateLimitKey, getUserTier, type RateLimitKey } from "../lib/rate-limiter";
import type { ServiceFetch } from "../lib/services";
import { beginTranscription, chargedSeconds } from "./lib/transcribe";

const voiceLogger = logger.scope("voice");

export const KEEP_ALIVE_MS = 5000;

/** `no-transform`: an edge that compressed the answer would hold the spaces back. */
const ANSWER_HEADERS = { "Cache-Control": "no-store, no-transform", "Content-Type": "application/json" };

const FAILED = { error: { code: "TRANSCRIPTION_FAILED", message: "The recording could not be turned into text" } };

const refusal = (status: number, code: string, message: string): Response => Response.json({ error: { code, message } }, { headers: ANSWER_HEADERS, status });

const refusalOf = (error: unknown): Response => {
    if (error instanceof LunoraError && (error.code === "FORBIDDEN" || error.code === "TOO_MANY_REQUESTS")) {
        return refusal(error.code === "FORBIDDEN" ? 403 : 429, error.code, error.message);
    }

    // The class only: nothing of the recording or of who spoke may reach the log.
    voiceLogger.error("A transcription could not start", { error: (error as Error | undefined)?.constructor?.name });

    return refusal(500, "INTERNAL_SERVER_ERROR", "Could not start the transcription");
};

/** `work` never rejects. Answers at once and keeps the connection busy with spaces, which JSON ignores, until `work` has its answer. */
const answerWhenDone = (work: Promise<unknown>): Response => {
    const encoder = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;

    return new Response(
        new ReadableStream<Uint8Array>({
            cancel: () => {
                clearInterval(timer);
                timer = undefined;
            },
            start: (controller) => {
                timer = setInterval(() => {
                    controller.enqueue(encoder.encode(" "));
                }, KEEP_ALIVE_MS);

                void (async () => {
                    const answer = await work;

                    // Cancelled: the phone is gone, and the stream takes nothing more.
                    if (timer === undefined) {
                        return;
                    }

                    clearInterval(timer);
                    controller.enqueue(encoder.encode(JSON.stringify(answer)));
                    controller.close();
                })();
            },
        }),
        { headers: ANSWER_HEADERS },
    );
};

/** `base64` of bytes, in slices: one spread of megabytes overflows the stack. A multiple of three, so the slices join without padding. */
const SLICE_BYTES = 3 * 8192;

const toBase64 = (bytes: Uint8Array): string => {
    let encoded = "";

    for (let start = 0; start < bytes.length; start += SLICE_BYTES) {
        encoded += btoa(String.fromCodePoint(...bytes.subarray(start, start + SLICE_BYTES)));
    }

    return encoded;
};

/** `gateway` is the Worker's own binding: an HTTP action has no `ctx.services`. */
export const transcribeRecording = async (context: HttpActionCtx, request: Request, gateway: ServiceFetch): Promise<Response> => {
    const user = await getCurrentUserInternal(context);

    if (!user?._id) {
        return refusal(401, "UNAUTHORIZED", "Not authenticated");
    }

    const userId: string = user._id;
    const plan = user.plan ?? null;
    const perMinute = getRateLimitKey("voice/transcribe", getUserTier({ plan })) as RateLimitKey;
    const limited = await checkRateLimit(context, perMinute, { key: userId, throws: false });

    if (!limited.ok) {
        return refusal(429, "TOO_MANY_REQUESTS", "Too many recordings at once. Wait a moment, then try again.");
    }

    const durationMs = Number(new URL(request.url).searchParams.get("durationMs") ?? NaN);

    if (!(durationMs > 0 && durationMs <= MAX_DICTATION_SECONDS * 1000 + 1000)) {
        return refusal(400, "BAD_REQUEST", "The recording is too long");
    }

    const audio = new Uint8Array(await request.arrayBuffer());

    if (audio.length === 0) {
        return refusal(400, "BAD_REQUEST", "The recording is empty");
    }

    // A recording at the limit is charged no more than the limit, whatever its encoder made of it: the free allowance is one of them.
    const seconds = Math.min(chargedSeconds(audio.length, durationMs), MAX_DICTATION_SECONDS);

    let transcribe: () => Promise<string>;

    try {
        transcribe = await beginTranscription(context, {
            audio: toBase64(audio),
            caller: { organizationId: user.activeOrganization?.id, plan, userId },
            gateway,
            seconds,
        });
    } catch (error) {
        return refusalOf(error);
    }

    const work = (async () => {
        try {
            return { text: await transcribe() };
        } catch (error) {
            voiceLogger.error("A transcription failed", { error: (error as Error | undefined)?.message, seconds });

            return FAILED;
        }
    })();

    // The person may leave while the provider works: what it measured is still charged, and a failed call still given back.
    context.waitUntil?.(work);

    return answerWhenDone(work);
};
