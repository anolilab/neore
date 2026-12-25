/**
 * Voice input for the phone's message box, over RPC: what a recording may be before it is made (`getVoiceAllowance`), and one
 * clip of up to a minute in, its text out (`transcribeClip`), for phone builds from before the route. Newer ones send the
 * recording to `POST /voice/transcribe` (`transcription-http.ts`), since an RPC body ends at 1 MiB. The rules and the metering are
 * `lib/transcribe.ts`.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalQuery } from "../_generated/server";
import { authAction, rateLimit } from "../lib/crpc";
import { MAX_DICTATION_SECONDS } from "../lib/document-limits";
import { createRatelimit, type RateLimitKey } from "../lib/rate-limiter";
import { gatewayFetch } from "../lib/services";
import { admitVoiceInput, beginTranscription, chargedSeconds, dailyLimitError } from "./lib/transcribe";

/** Longest clip one RPC call takes. */
export const MAX_CLIP_SECONDS = 60;

/**
 * A minute of the app's 32 kbit/s mono recording is about 320 KB as base64; this leaves room for container overhead, well under
 * the 1 MiB RPC body limit.
 */
export const MAX_CLIP_BASE64 = 600_000;

export const transcribeClip = authAction
    .use(rateLimit("voice/transcribe"))
    .input({
        /** The recorded clip, base64. The format is read from its bytes. Sensitive: kept out of request logs. */
        audio: v.sensitive(v.string().check((value) => value.length > 0 && value.length <= MAX_CLIP_BASE64, { message: "The recording is too long" })),
        /** How long the recording ran, as the phone measured it. */
        durationMs: v.number().check((value) => value > 0 && value <= MAX_CLIP_SECONDS * 1000 + 1000, { message: "The recording is too long" }),
    })
    .output(v.object({ text: v.string() }))
    .action(async ({ args, ctx }) => {
        const seconds = chargedSeconds((args.audio.length * 3) / 4, args.durationMs);
        const transcribe = await beginTranscription(ctx, {
            audio: args.audio,
            caller: { organizationId: ctx.user.activeOrganization?.id, plan: ctx.user.plan ?? null, userId: ctx.user.userId },
            gateway: gatewayFetch(ctx),
            seconds,
        });
        const text = await transcribe();

        // Lengths only: neither the audio, the words nor who spoke them are logged.
        ctx.log.event("voice.transcribe", { chars: text.length, seconds });

        return { text };
    });

/** What is left of a day's voice input seconds. A read: nothing is charged. */
export const readDailySecondsLeft = internalQuery
    .input({ key: v.string(), userId: v.string() })
    .output(v.number())
    .query(async ({ args: { key, userId }, ctx }) => {
        const { remaining } = await createRatelimit(key, ctx.db as never).getRemaining(userId);

        return Math.max(0, Math.floor(remaining));
    });

/**
 * How long a recording the caller may make now, asked as the phone starts one: a refusal after ten minutes of speaking would
 * cost the person all of it. Refuses with the words `transcribeClip` and the route refuse with. Nothing is charged.
 */
export const getVoiceAllowance = authAction
    .use(rateLimit("voice/allowance"))
    .output(v.object({ secondsLeft: v.number() }))
    .action(async ({ ctx }) => {
        const { userId } = ctx.user;
        const dailyKey: RateLimitKey | undefined = await admitVoiceInput(ctx, {
            organizationId: ctx.user.activeOrganization?.id,
            plan: ctx.user.plan ?? null,
            userId,
        });

        if (dailyKey === undefined) {
            return { secondsLeft: MAX_DICTATION_SECONDS };
        }

        const left: number = await ctx.runQuery(internal.voice.transcription.readDailySecondsLeft, { key: dailyKey, userId });

        if (left < 1) {
            throw dailyLimitError();
        }

        return { secondsLeft: Math.min(left, MAX_DICTATION_SECONDS) };
    });
