/**
 * What turning a person's recording into text takes, whichever way it arrived: the RPC action of older phone builds
 * (`voice/transcription.ts`, a minute at most) or the route (`voice/transcription-http.ts`). The audio and the text are saved
 * NOWHERE here — the client puts the text into its draft, and the person decides whether to send it.
 *
 * Metering, in the order it runs:
 * - guests are refused, as for spoken replies and realtime dictation, and so is anyone whose organization does not list the model;
 * - `voice/dailyTranscribeSeconds`, charged before the call with the recording's stated seconds or, when more, the seconds its
 *   size implies at the app's bitrate (the phone's figure is not trusted alone). A call that brings no text gives them back, so
 *   the person can try the same recording again; after one that does, any seconds the provider measured beyond that are charged;
 * - the gateway reports the cost of the seconds the provider measured, which is deducted from the user's credits; on the user's
 *   own OpenAI key it is billed `byok`.
 */
import { VOICE_TRANSCRIPTION_MODEL } from "@neore/ai/models";
import { LunoraError } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { isPlatformAdmin } from "../../chat/lib/daily-limit";
import { assertOrganizationAllowsModel } from "../../chat/lib/organization-model-list";
import { sessionPolicySpace } from "../../chat/lib/session-space";
import { assertOk, fetchWithDeadline } from "../../lib/fetch-timeout";
import { logger } from "../../lib/logger";
import type { RateLimitKey } from "../../lib/rate-limiter";
import { getRateLimitKey, getUserTier } from "../../lib/rate-limiter";
import type { ServiceFetch } from "../../lib/services";
import { SERVICE_ORIGIN } from "../../lib/services";

const voiceLogger = logger.scope("voice");

/** The app records at 32 kbit/s: a recording's size sets a floor on the seconds charged before the call. */
const RECORDED_BYTES_PER_SECOND = 4000;

/** What the container and an encoder that runs a little over its bitrate add: without it, a recording would cost more seconds than it lasts. */
const SIZE_MARGIN = 1.1;

/** Above the gateway's own deadline for the provider (`transcriptionTimeoutMs` there), which grows with the recording. */
const transcriptionTimeoutMs = (seconds: number): number => 50_000 + seconds * 150;

export const TRANSCRIPTION_GUEST_MESSAGE = "Create an account to use voice input.";

export const TRANSCRIPTION_DAILY_LIMIT_MESSAGE = "You've used today's voice input allowance. Type your message, or try again tomorrow.";

export interface VoiceCaller {
    /** The active organization of the sign-in, whose member's credits pay. Never from the client. */
    organizationId: string | undefined;
    plan: "premium" | null;
    userId: string;
}

type VoiceCtx = Pick<ActionCtx, "auth" | "runMutation" | "runQuery">;

/** The seconds charged up front: the stated length, or what the size implies when that is more. */
export const chargedSeconds = (audioBytes: number, durationMs: number): number =>
    Math.max(Math.ceil(durationMs / 1000), Math.ceil(audioBytes / RECORDED_BYTES_PER_SECOND / SIZE_MARGIN));

export const dailyLimitError = (retryAfter?: number): LunoraError =>
    new LunoraError("TOO_MANY_REQUESTS", TRANSCRIPTION_DAILY_LIMIT_MESSAGE, {
        data: { code: "TOO_MANY_REQUESTS", message: TRANSCRIPTION_DAILY_LIMIT_MESSAGE, retryAfter },
    });

/** Refuses a caller who may not use voice input. Answers the daily limit their seconds count against, none for a platform admin. */
export const admitVoiceInput = async (ctx: Pick<VoiceCtx, "auth" | "runQuery">, { plan, userId }: VoiceCaller): Promise<RateLimitKey | undefined> => {
    // The identity does not carry `isAnonymous`; the user row does.
    const flags = await ctx.runQuery(internal.auth.functions.getUserAuthFlagsQuery, { userId });

    if (flags.isAnonymous) {
        throw new LunoraError("FORBIDDEN", TRANSCRIPTION_GUEST_MESSAGE);
    }

    // The transcription model reaches its provider without the gateway's chat filter: an organization's model list names it or
    // refuses it, before anything is charged.
    await assertOrganizationAllowsModel(ctx, {
        modelId: VOICE_TRANSCRIPTION_MODEL,
        space: await sessionPolicySpace(ctx, userId),
        userId,
    });

    if (isPlatformAdmin({ role: flags.role })) {
        return undefined;
    }

    return getRateLimitKey("voice/dailyTranscribeSeconds", getUserTier({ plan }) === "premium" ? "premium" : "free") as RateLimitKey;
};

interface Recording {
    /** Base64. The format is read from its bytes. */
    audio: string;
    /** What {@link chargedSeconds} answers for it. */
    seconds: number;
}

/** Charges the recording's seconds, and answers the call that turns it into text. Rejects before any audio is sent when it may not run. */
export const beginTranscription = async (
    ctx: VoiceCtx,
    { audio, caller, gateway, seconds }: Recording & { caller: VoiceCaller; gateway: ServiceFetch },
): Promise<() => Promise<string>> => {
    const { organizationId, userId } = caller;
    const dailyKey = await admitVoiceInput(ctx, caller);

    if (dailyKey !== undefined) {
        const charge = await ctx.runMutation(internal.lib.rate_limiter_mutations.applyRateLimit, { count: seconds, identifier: userId, key: dailyKey });

        if (!charge.ok) {
            throw dailyLimitError(charge.retryAfter);
        }
    }

    const callGateway = async (): Promise<{ seconds?: unknown; text?: unknown }> => {
        const providerKeys = await ctx.runQuery(internal.auth.functions.getDecryptedProviderKeysQuery, { userId });
        const response = await fetchWithDeadline(`${SERVICE_ORIGIN.llmGateway}/internal/transcription`, {
            body: JSON.stringify({
                audio,
                durationSeconds: seconds,
                orgId: organizationId,
                providerApiKey: providerKeys.openai || undefined,
                requestId: crypto.randomUUID(),
                userId,
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
            timeoutMs: transcriptionTimeoutMs(seconds),
            via: gateway,
        });

        await assertOk(response, "Transcription gateway error");

        return (await response.json()) as { seconds?: unknown; text?: unknown };
    };

    /** The person got no text for these seconds, and tries the same recording again. */
    const giveBack = async (): Promise<void> => {
        if (dailyKey === undefined) {
            return;
        }

        try {
            await ctx.runMutation(internal.lib.rate_limiter_mutations.refundRateLimit, { count: seconds, identifier: userId, key: dailyKey });
        } catch (error) {
            voiceLogger.error("Could not give back the seconds of a failed transcription", { error, seconds });
        }
    };

    return async () => {
        let answer: { seconds?: unknown; text?: unknown };

        try {
            answer = await callGateway();
        } catch (error) {
            await giveBack();

            throw error;
        }

        const extra = typeof answer.seconds === "number" ? Math.ceil(answer.seconds) - seconds : 0;

        // The provider heard more than was charged (a recording at a lower bitrate than the app's): book the rest as debt, so
        // this call still answers and the next ones are refused. It never fails the call: the provider is already paid.
        if (dailyKey !== undefined && extra > 0) {
            try {
                await ctx.runMutation(internal.lib.rate_limiter_mutations.applyRateLimit, { count: extra, identifier: userId, key: dailyKey, reserve: true });
            } catch (error) {
                // The rate limiter's error: no audio, text or user id in it.
                voiceLogger.error("Could not book the measured transcription seconds", { error, extra });
            }
        }

        return typeof answer.text === "string" ? answer.text.trim() : "";
    };
};
