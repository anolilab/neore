/**
 * Spend limits for a token whose `api_key_cache` row has a `budget` (microdollars).
 *
 * A call is RESERVED before a provider is called and SETTLED to its actual cost after, both keyed
 * by the request id, so a token can never spend more than its budget by running calls in parallel
 * and a client cannot under-report: the reserve is the gateway's own estimate, and the settle takes
 * its cost from the provider's usage, never from the request.
 *
 *   reserve  one D1 batch (a transaction): raise `spent` by the estimate when it still fits, then
 *            write the hold row only if that update changed a row (`changes() = 1`). A call that
 *            does not fit changes nothing and leaves no hold.
 *   settle   one batch: lower `spent` by the hold's amount if the hold is still there, add the
 *            actual cost, delete the hold. A hold the sweeper already released is simply not
 *            subtracted, so the actual cost is charged in full (late, never free).
 *   sweep    from the `*\/5` cron: delete every hold past its `expires_at` and give its amount back.
 *
 * Settle and sweep both delete the hold row inside a transaction, so whichever runs first makes the
 * adjustment and the other finds no row; the totals come out right in either order. What the SQL
 * cannot tell is a hold that was swept from one that was settled, so a settle is not idempotent: a
 * second one would charge twice. `Reservation` therefore settles at most once, and a failed settle is
 * not retried (the hold stays for the sweeper).
 *
 * The reserve and settle statements were run against workerd's local D1 batch (miniflare), not remote D1.
 */
import type { LanguageModelUsage } from "ai";

import type { AppEnv } from "../env.js";
import { countPromptTextChars, estimateCancelledUsage } from "../lib/cancelled-usage.js";
import { logger } from "../lib/logger.js";
import { sqliteTime } from "../lib/sqlite-time.js";
import type { TokenCounts } from "../lib/token-counter.js";
import { extractTokenCounts } from "../lib/token-counter.js";
import { estimateInputTokensUpperBound } from "../lib/token-estimator.js";
import type { ModelPricing } from "../providers/pricing.js";
import { priceCall } from "./call-cost.js";

/** How long a hold lives before the sweeper releases it (15 minutes). */
export const RESERVATION_TTL_MS = 15 * 60 * 1000;

/** The most output a budgeted token's call may produce: its `max_tokens` is clamped to this, and the reserve is priced at it. */
export const BUDGETED_MAX_OUTPUT_TOKENS = 16_384;

/** The largest request a token's budget could ever reserve, in microdollars; guards the arithmetic, not the policy. */
const MAX_RESERVATION = Number.MAX_SAFE_INTEGER / 2;

/** The `max_tokens` a budgeted call is sent with: the caller's value, clamped to the gateway's cap, or the cap itself when it sent none. */
export const clampMaxOutputTokens = (requested: number | undefined): number => {
    if (requested === undefined || !Number.isFinite(requested)) {
        return BUDGETED_MAX_OUTPUT_TOKENS;
    }

    return Math.min(BUDGETED_MAX_OUTPUT_TOKENS, Math.max(1, Math.floor(requested)));
};

/**
 * The most a call can cost, in microdollars (rounded up): its input tokens at the dearest input price,
 * plus the forced output cap at the dearest output price. A price is dollars per million tokens, which is
 * the same number as microdollars per token.
 */
export const estimateReservation = (pricing: ModelPricing, inputTokens: number, outputTokens: number): number => {
    const inputPrice = Math.max(pricing.inputPerMillion, pricing.cacheWritePerMillion ?? 0, pricing.cachedInputPerMillion ?? 0);
    const outputPrice = Math.max(pricing.outputPerMillion, pricing.reasoningOutputPerMillion ?? 0);
    const amount = Math.ceil(Math.max(0, inputTokens) * inputPrice + Math.max(0, outputTokens) * outputPrice);

    return Math.min(MAX_RESERVATION, Math.max(1, amount));
};

export type ReserveRefusal = "budget" | "inactive";

export type ReserveResult = { ok: true; reservation: Reservation } | { ok: false; reason: ReserveRefusal };

/** One call's hold on a token's budget. It settles at most once: see the header for why. */
export interface Reservation {
    /** Microdollars held. */
    readonly amount: number;
    readonly keyHash: string;
    /** Gives the whole hold back: the call produced nothing to charge. */
    release: () => Promise<void>;
    readonly requestId: string;
    /** Settles the hold to the call's actual cost. Only the first call to `settle` or `release` does anything. */
    settle: (actualMicrodollars: number) => Promise<void>;
}

const createReservation = (database: D1Database, keyHash: string, requestId: string, amount: number): Reservation => {
    let isDone = false;

    const settle = async (actualMicrodollars: number): Promise<void> => {
        if (isDone) {
            return;
        }

        isDone = true;

        const actual = Math.max(0, Math.ceil(Number.isFinite(actualMicrodollars) ? actualMicrodollars : amount));

        try {
            // The hold's amount is read in the statement that adjusts `spent`, and the hold is deleted by the next statement of
            // the same batch: a hold already gone (swept) means there is nothing to give back.
            const results = await database.batch([
                database
                    .prepare(
                        "UPDATE api_key_cache SET spent = spent + ?1 - COALESCE((SELECT amount FROM key_reservations WHERE request_id = ?2), 0) WHERE key_hash = ?3",
                    )
                    .bind(actual, requestId, keyHash),
                database.prepare("DELETE FROM key_reservations WHERE request_id = ?1").bind(requestId),
            ]);

            if (results[1]?.meta?.changes === 0) {
                logger.warn(`[KeyBudget] Late settle: the hold for ${requestId} was already released; ${actual} microdollars charged on top of the budget`);
            }
        } catch (error) {
            // Not retried: the batch is atomic, so the hold is still there and the sweeper releases it. The call goes uncharged.
            logger.error(`[KeyBudget] Settle failed for ${requestId}; the sweeper will release the hold`, error instanceof Error ? error : undefined);
        }
    };

    return { amount, keyHash, release: async () => settle(0), requestId, settle };
};

/** What the gateway would answer when a reserve changed no row: the key is no longer usable, or the call does not fit. */
const refusalFor = async (database: D1Database, keyHash: string, now: string): Promise<ReserveRefusal> => {
    const row = await database
        .prepare("SELECT 1 AS usable FROM api_key_cache WHERE key_hash = ?1 AND is_active = 1 AND expires_at > ?2")
        .bind(keyHash, now)
        .first<{ usable: number }>();

    return row ? "budget" : "inactive";
};

/**
 * Reserves `amount` microdollars of the token's budget for `requestId` before a provider is called. Revocation and
 * expiry are read in the same statement as the budget, so they take effect on the very next call with no cache between.
 * A refusal changes nothing and writes no hold. A request id that already holds a reservation throws (nothing is changed).
 */
export const reserveBudget = async (database: D1Database, keyHash: string, requestId: string, amount: number, now = Date.now()): Promise<ReserveResult> => {
    const nowText = sqliteTime(now);
    const [update] = await database.batch([
        database
            .prepare(
                "UPDATE api_key_cache SET spent = spent + ?1 WHERE key_hash = ?2 AND is_active = 1 AND expires_at > ?3 AND budget IS NOT NULL AND spent + ?1 <= budget",
            )
            .bind(amount, keyHash, nowText),
        database
            .prepare("INSERT INTO key_reservations (request_id, key_hash, amount, expires_at) SELECT ?1, ?2, ?3, ?4 WHERE changes() = 1")
            .bind(requestId, keyHash, amount, sqliteTime(now + RESERVATION_TTL_MS)),
    ]);

    if (update?.meta?.changes === 1) {
        return { ok: true, reservation: createReservation(database, keyHash, requestId, amount) };
    }

    return { ok: false, reason: await refusalFor(database, keyHash, nowText) };
};

/**
 * Releases every hold past its `expires_at`: the call never settled (an abandoned stream, a Worker that died). One cutoff is
 * bound to both statements, so a hold that expires between them is neither deleted without its refund nor refunded without
 * its delete. Returns the number of holds released.
 */
export const sweepExpiredHolds = async (database: D1Database, now = Date.now()): Promise<number> => {
    const cutoff = sqliteTime(now);
    const results = await database.batch([
        database
            .prepare(
                "UPDATE api_key_cache SET spent = spent - COALESCE((SELECT SUM(amount) FROM key_reservations WHERE key_hash = api_key_cache.key_hash AND expires_at < ?1), 0) WHERE key_hash IN (SELECT key_hash FROM key_reservations WHERE expires_at < ?1)",
            )
            .bind(cutoff),
        database.prepare("DELETE FROM key_reservations WHERE expires_at < ?1").bind(cutoff),
    ]);

    return results[1]?.meta?.changes ?? 0;
};

export type StartRefusal = ReserveRefusal | "unpriced";

/** What a call that ended is charged, and the promise that its settle has landed. */
export interface CallCharge {
    /** What the call cost, as the budget was charged and as usage is to be recorded: the one figure for both. */
    costMicrodollars: number;
    /** Resolves when the settle has been written (it is also registered with `waitUntil`). */
    settled: Promise<void>;
    /** The tokens to record: the provider's, or an estimate for a stream that ended without them. */
    tokens: TokenCounts;
}

export interface CallEnd {
    /** The stream ended in an error after the provider was called. */
    hasFailed?: boolean;
    /** The stream was cancelled by its caller. */
    isCancelled?: boolean;
    /** The provider's usage, when it reported any. */
    usage: Partial<LanguageModelUsage> | undefined;
}

/** A streamed part, as far as `noteOutput` reads it. */
export interface StreamedPart {
    input?: unknown;
    text?: string;
    type: string;
}

/** One metered call: the output cap to call the provider with, and the one place each way out of the call is charged. */
export interface BudgetedCall {
    /** Charges a call that ended: the provider's usage, else an estimate for a stream cancelled or failed, else the whole hold. */
    finish: (end: CallEnd) => CallCharge;
    /** The `max_tokens` the provider must be called with: the caller's, clamped. */
    readonly maxOutputTokens: number;
    /** Counts what a stream has sent, to price it if it ends without usage. Call it on every part. */
    noteOutput: (part: StreamedPart) => void;
    /** The call produced nothing to charge: gives the whole hold back. */
    release: () => Promise<void>;
}

export type StartedCall = { call: BudgetedCall; ok: true } | { ok: false; reason: StartRefusal };

export interface StartOptions {
    apiKeyId: string;
    /** The caller's `max_tokens`; clamped to `BUDGETED_MAX_OUTPUT_TOKENS`. */
    maxTokens: number | undefined;
    /** The messages the provider will be sent. */
    messages: ReadonlyArray<{ content: unknown; role: string }>;
    /** The model's price; `null` refuses the call. */
    pricing: ModelPricing | null;
    /** The provider the call goes to: what it reports as its cost may replace the list price (`priceCall`). */
    provider: string;
    requestId: string;
    /** The tool definitions the provider will be sent. */
    tools?: unknown;
    /** Keeps the settle alive if the request is cancelled (the client dropped the connection). */
    waitUntil: (promise: Promise<unknown>) => void;
}

/** Whether the provider reported token counts at all (zero counts reported are usage; none reported is not). */
export const hasReportedUsage = (usage: Partial<LanguageModelUsage> | undefined): boolean =>
    usage !== undefined && (usage.inputTokens !== undefined || usage.outputTokens !== undefined);

/**
 * Starts a metered call: reserves the most it can cost before any provider is called, or says why it cannot. The
 * reserve prices the input conservatively (`estimateInputTokensUpperBound`, which can still fall short on prompts that
 * tokenize unusually) and the output at the forced cap, both at the list price, so a budget can be passed only by what
 * calls in flight cost above their reserves: at most the sum, over those calls, of (actual cost - reserved cost). A call
 * through OpenRouter is charged what OpenRouter charged, so a host dearer than the list price can pass its reserve too.
 *
 * Every way out of the call ends in `finish` or `release`, which settle once; the first one wins, and the settle is
 * registered with `waitUntil` so it lands even when the client has gone. A stream that outlives its 15-minute hold is
 * swept, and its late settle then charges in full: the budget is never refunded for a slow call.
 */
export const startBudgetedCall = async (database: D1Database, options: StartOptions): Promise<StartedCall> => {
    const { pricing, provider } = options;

    if (pricing === null) {
        return { ok: false, reason: "unpriced" };
    }

    const maxOutputTokens = clampMaxOutputTokens(options.maxTokens);
    const amount = estimateReservation(pricing, estimateInputTokensUpperBound([...options.messages], options.tools), maxOutputTokens);
    const reserved = await reserveBudget(database, options.apiKeyId, options.requestId, amount);

    if (!reserved.ok) {
        return reserved;
    }

    const { reservation } = reserved;
    const toolsText = options.tools === undefined ? undefined : JSON.stringify(options.tools);
    const promptChars = countPromptTextChars(options.messages, toolsText);
    const { promise: done, resolve } = Promise.withResolvers<undefined>();
    let emittedChars = 0;
    let reasoningChars = 0;

    options.waitUntil(done);

    const settle = async (owed: number): Promise<void> => {
        await reservation.settle(owed);
        resolve(undefined);
    };

    return {
        call: {
            finish: ({ hasFailed = false, isCancelled = false, usage }) => {
                const isReported = hasReportedUsage(usage);
                const isEstimated = !isReported && (isCancelled || hasFailed);
                const tokens = isEstimated ? estimateCancelledUsage({ emittedChars, promptChars, reasoningChars }) : extractTokenCounts(usage);
                let { costMicrodollars } = priceCall({ pricing, provider, tokens, usage: isEstimated ? undefined : usage });

                if (isEstimated) {
                    costMicrodollars = Math.min(costMicrodollars, reservation.amount);
                } else if (!isReported) {
                    // A finished reply that reported nothing is held at the reserved amount.
                    costMicrodollars = reservation.amount;
                }

                return { costMicrodollars, settled: settle(costMicrodollars), tokens };
            },
            maxOutputTokens,
            noteOutput: (part) => {
                switch (part.type) {
                    case "reasoning-delta": {
                        reasoningChars += part.text?.length ?? 0;
                        break;
                    }

                    case "text-delta": {
                        emittedChars += part.text?.length ?? 0;
                        break;
                    }

                    case "tool-call": {
                        emittedChars += JSON.stringify(part.input ?? {}).length;
                        break;
                    }

                    default: {
                        break;
                    }
                }
            },
            release: async () => settle(0),
        },
        ok: true,
    };
};

/** The scheduled handler's sweep: errors are logged, never thrown, so one failed sweep does not stop the cron's other work. */
export const sweepKeyReservations = async (env: Pick<AppEnv, "USAGE_DB">, now = Date.now()): Promise<void> => {
    try {
        const released = await sweepExpiredHolds(env.USAGE_DB, now);

        if (released > 0) {
            logger.info(`[Cron] Released ${released} expired key reservation(s)`);
        }
    } catch (error) {
        logger.error("[Cron] Key reservation sweep failed", error instanceof Error ? error : undefined);
    }
};
