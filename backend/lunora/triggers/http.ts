import type { HttpActionCtx } from "lunorash/server";

/**
 * Trigger Webhook HTTP Handler
 *
 * Handles incoming webhook requests for trigger execution.
 * Verifies HMAC-SHA256 signatures and schedules trigger execution.
 *
 * Endpoint pattern: POST /triggers/webhook/{triggerId}
 *
 * Signing scheme (documented in the trigger settings UI):
 *   X-Neore-Timestamp: <unix seconds>
 *   X-Signature-256:   sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
 * A timestamp more than `SIGNED_REQUEST_WINDOW_MS` (`lib/crypto.ts`) from now is
 * refused, and an accepted signature is claimed once for longer than that window
 * (`lib/claim-once.ts`), so a captured
 * request cannot be replayed. The old body-only `X-Signature-256` had neither and
 * is no longer accepted; nor is an unsigned request (legacy rows without a secret).
 *
 * Senders that cannot add a timestamp (they sign the raw body only) are served by
 * a trigger whose `webhookSignatureScheme` is "native" (unset means "timestamped"):
 *   X-Hub-Signature-256: sha256=<hex HMAC-SHA256(secret, "<raw body>")>
 * A trigger accepts ONLY its own scheme's headers and refuses a request carrying
 * the other's. Both schemes key the HMAC with the same secret, so a captured
 * timestamped signature over "<ts>.<body>" would otherwise verify as a native
 * signature of the body "<ts>.<body>". (The key is not derived per scheme because
 * a native sender signs with the raw secret.)
 *
 * A native signature carries no timestamp, so the ONLY replay defence is the
 * body-keyed claim, and a window would end it: once the run is admitted the claim
 * lasts `TRIGGER_DELIVERY_CLAIM_TTL_MS` (effectively the trigger's life), well past any
 * provider's redelivery period (GitHub offers "Redeliver" for three days). The gap this
 * closes: with a 15-minute claim a captured request was accepted again once it lapsed.
 * Until then the claim is only the 15-minute retry window, so a delivery that never ran
 * frees itself even if giving the claim back fails. The signature binds the exact body, and
 * the key is the body's digest, not the signature: during a rotation overlap one body signed
 * with the old and the new secret carries two signatures and must run once. The sender's delivery-id header
 * (`X-GitHub-Delivery`) is never trusted: it is not covered by the signature, so a claim
 * keyed on it would let anyone replay a captured body under a fresh id. The price of
 * keying on the body is that two byte-identical bodies are one delivery; a delivery
 * that does not run (filtered, refused at admission, failed before the agent started)
 * gives its claim back, as for `gitlab-token`, so a redelivery of that one still runs.
 *
 * One more sender, with its own scheme (`triggers/presets.ts`):
 *   gitlab-token: X-Gitlab-Token: <secret>, sent as plain text, plus
 *                 X-Gitlab-Event-UUID: <uuid>. GitLab does not sign the body and sends
 *                 no timestamp, so the token is a BEARER credential and the only thing
 *                 that can mark a delivery as seen is the UUID. A delivery without one
 *                 is refused (401, after the token check). The UUID is unsigned, so it
 *                 is no defence against a holder of the token, who can forge any body
 *                 under any id anyway; it closes the replay of a CAPTURED delivery,
 *                 which repeats the UUID. Each accepted delivery is claimed
 *                 (`lib/claim-once.ts`) for `TRIGGER_DELIVERY_CLAIM_TTL_MS`, effectively
 *                 for the trigger's life, keyed on the UUID AND the SHA-256 of the body:
 *                 GitLab documents that recursive webhooks share one event UUID, so the
 *                 UUID alone would refuse a distinct delivery. That claim replaces the
 *                 15-minute body claim, which it makes redundant. A delivery that does
 *                 not run (filtered, refused at admission, failed before the agent
 *                 started) gives the claim back so a redelivery runs. A claim keyed on
 *                 the token would swallow every delivery after the first.
 *
 * A missing or empty secret is refused for every scheme (fail closed). A rotation (`rotateWebhookSecret`)
 * replaces the secret at once; if the owner opted into an overlap, the previous secret is also accepted until its
 * `webhookPreviousSecretExpiresAt`, for every scheme. Replay claims are keyed on the signed bytes or the delivery, never the secret or the signature.
 */
import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { releaseRetryDelayMs, TRIGGER_CLAIM_TTL_MS, TRIGGER_DELIVERY_SCOPE } from "../lib/claim-once";
import { hmacSha256Hex, isWithinWindow, SIGNED_REQUEST_WINDOW_MS, secretsMatch, sha256Hex, timingSafeEqual } from "../lib/crypto";
import { decryptKey } from "../lib/encryption";
import { httpScheduler } from "../lib/http-scheduler";
import { checkRateLimit } from "../lib/rate-limiter";
import { decodeStrict, evaluateFilters, MAX_WEBHOOK_BODY_BYTES } from "./filters";
import { randomFrameId, renderWebhookPrompt } from "./webhook-template";
import type { WebhookSignatureScheme } from "./validators";

const DIGITS_ONLY = /^\d{1,12}$/u;

/** Longest `X-Gitlab-Event-UUID` accepted; GitLab sends 36 characters. */
const MAX_DELIVERY_ID_LENGTH = 128;

/** `X-Hub-Signature-256` is always `sha256=<64 hex>`; anything else is refused before any HMAC work. */
const NATIVE_SIGNATURE = /^sha256=[\da-f]{64}$/iu;

/**
 * Lunora refuses a scheduled dispatch over 1 MiB, after the delivery was acknowledged. The limit here keeps a reserve for the
 * dispatch envelope around the arguments, so a delivery that would fail there is refused now, with a 413. The envelope's
 * size is not measured here.
 */
const MAX_SCHEDULED_ARGS_BYTES = 1024 * 1024 - 64 * 1024;

/**
 * The trigger fields this handler reads.
 *
 * `internal.triggers.functions.getTriggerInternal` is declared `.output(v.any())`,
 * so `runQuery` hands back an untyped value. Naming the subset here narrows it once,
 * at the call site, instead of re-casting at every field access — and keeps the field
 * types (the `type` union, `enabled: boolean`) from the generated `Doc<"triggers">`.
 */
type WebhookTrigger = Pick<
    Doc<"triggers">,
    | "botId"
    | "enabled"
    | "filters"
    | "inputTemplate"
    | "type"
    | "userId"
    | "webhookPreviousSecret"
    | "webhookPreviousSecretExpiresAt"
    | "webhookSecret"
    | "webhookSignatureScheme"
>;

/** The request's query parameters, the first value of each name (a credential-looking name is filtered when it is read). */
const firstQueryValues = (url: string): Record<string, string> => {
    // No prototype, so a name such as `__proto__` is stored as a key instead of invoking the inherited setter.
    const query = Object.create(null) as Record<string, string>;
    const params = new URL(url).searchParams;

    for (const [name, value] of params) {
        if (!Object.hasOwn(query, name)) {
            query[name] = value;
        }
    }

    return query;
};

/**
 * Handle an incoming webhook request for a trigger.
 *
 * Verifies the HMAC-SHA256 signature (if configured), then schedules
 * the trigger execution as a background action.
 */
const handleTriggerWebhook = async (context: HttpActionCtx, request: Request, triggerId: string): Promise<Response> => {
    try {
        // 0. Validate trigger ID format before casting
        if (!triggerId || typeof triggerId !== "string" || triggerId.length === 0) {
            return Response.json(
                { error: "Not found" },
                {
                    headers: { "Content-Type": "application/json" },
                    status: 404,
                },
            );
        }

        // 1. Fetch the trigger
        let trigger: WebhookTrigger | null;

        try {
            trigger = await context.runQuery(internal.triggers.functions.getTriggerInternal, {
                triggerId: triggerId as Id<"triggers">,
            });
        } catch {
            // Invalid ID format throws — treat as not found
            return Response.json(
                { error: "Not found" },
                {
                    headers: { "Content-Type": "application/json" },
                    status: 404,
                },
            );
        }

        if (!trigger) {
            // Use generic "Not found" to avoid leaking trigger existence info
            return Response.json(
                { error: "Not found" },
                {
                    headers: { "Content-Type": "application/json" },
                    status: 404,
                },
            );
        }

        if (trigger.enabled !== true) {
            // Use generic "Not found" to avoid leaking trigger state
            return Response.json(
                { error: "Not found" },
                {
                    headers: { "Content-Type": "application/json" },
                    status: 404,
                },
            );
        }

        if (trigger.type !== "webhook") {
            return Response.json(
                { error: "Not found" },
                {
                    headers: { "Content-Type": "application/json" },
                    status: 404,
                },
            );
        }

        // 2. Read the request body (enforce 1MB size limit to prevent DoS)
        // Content-Length is only checked up front: a chunked body is read in full before the cap below applies.
        const contentLength = request.headers.get("content-length");

        if (contentLength && Number.parseInt(contentLength, 10) > MAX_WEBHOOK_BODY_BYTES) {
            return Response.json(
                { error: "Payload too large" },
                {
                    headers: { "Content-Type": "application/json" },
                    status: 413,
                },
            );
        }

        // The signature covers the bytes the sender sent. Verify those, not a decoded
        // string: `text()` strips a BOM and replaces invalid UTF-8, so a body that is
        // not clean UTF-8 would never match the signature it was signed with.
        const rawBody = new Uint8Array(await request.arrayBuffer());

        if (rawBody.byteLength > MAX_WEBHOOK_BODY_BYTES) {
            return Response.json(
                { error: "Payload too large" },
                {
                    headers: { "Content-Type": "application/json" },
                    status: 413,
                },
            );
        }

        const body = new TextDecoder().decode(rawBody);

        // 3. Verify the delivery against the trigger's scheme. A trigger without a
        //    secret (legacy rows) is refused: unsigned delivery is no delivery.
        const encryptedSecret = trigger.webhookSecret;
        const schemeName = trigger.webhookSignatureScheme ?? "timestamped";
        const scheme = SCHEMES[schemeName];
        const delivery = readDelivery(request.headers, rawBody, schemeName);

        if (!encryptedSecret || "error" in delivery) {
            return Response.json(
                { error: "error" in delivery ? delivery.error : MISSING_SIGNATURE },
                { headers: { "Content-Type": "application/json" }, status: 401 },
            );
        }

        // The stored secret, and the one a rotation replaced while the owner's opt-in overlap lasts.
        const stored = [encryptedSecret];

        if (trigger.webhookPreviousSecret && (trigger.webhookPreviousSecretExpiresAt ?? 0) > Date.now()) {
            stored.push(trigger.webhookPreviousSecret);
        }

        if (!(await verifiesWithAny(scheme, delivery, stored))) {
            return Response.json({ error: "Invalid signature" }, { headers: { "Content-Type": "application/json" }, status: 401 });
        }

        // Only once the sender is proven, so an unauthenticated caller learns nothing about it.
        if (scheme.requiresDeliveryId && (!delivery.deliveryId || delivery.deliveryId.length > MAX_DELIVERY_ID_LENGTH)) {
            return Response.json({ error: MISSING_DELIVERY_ID }, { headers: { "Content-Type": "application/json" }, status: 401 });
        }

        // Capped per trigger only once the sender is proven. Charged before the
        // signature check, anyone who knew the trigger id could spend the quota
        // with junk and lock the owner's real deliveries out.
        const limited = await checkRateLimit(context, "triggers/webhook", { failMode: "open", key: triggerId, throws: false });

        if (!limited.ok) {
            return Response.json({ error: "Too many requests" }, { headers: { "Content-Type": "application/json" }, status: 429 });
        }

        // A delivery seen before is a replay: answer 200 (the sender did deliver it once) and run nothing.
        // Paused: refused before the delivery is taken, with a retriable status, so the sender's redelivery runs it later.
        const paused = await context.runQuery(internal.chat.pause_scope.pauseScopeForSend, {
            ...(trigger.botId && { botId: trigger.botId }),
            userId: trigger.userId,
        });

        if (paused?.scope !== undefined) {
            return Response.json({ error: "Paused" }, { headers: { "Content-Type": "application/json", "Retry-After": "900" }, status: 503 });
        }

        const taken = await takeReplayGuard(context, { delivery, rawBody, scheme, trigger, triggerId });

        if (taken === null) {
            return Response.json({ duplicate: true, ok: true }, { headers: { "Content-Type": "application/json" }, status: 200 });
        }

        // 4. Payload filters, on the body only now that its signature is proven. A
        //    filtered delivery RELEASES its claim once recorded: the owner may fix the
        //    filters and redeliver the same signed body within the claim's TTL, and that
        //    replay must be evaluated again. A replay that still misses writes only the
        //    one collapsed history row. It runs nothing, so it is not charged
        //    (`admitTriggerRun` lives in the execution) and does not count as a run.
        //    The claim (or delivery record) travels to the execution, which gives it back too if admission
        //    refuses the delivery against filters saved after this check.
        //    202, not 200: the delivery was accepted and deliberately not acted on.
        //    The body is decoded strictly for this: the lossy decode above turns invalid
        //    UTF-8 into U+FFFD, which could let bytes that are not JSON parse as JSON.
        //    A body that does not decode is evaluated as the empty (non-JSON) string.
        //        The run carries `invalidUtf8` so admission evaluates the same text.
        const strictBody = decodeStrict(rawBody);
        const verdict = evaluateFilters(trigger.filters, strictBody ?? "");

        if (!verdict.matched) {
            try {
                await context.runMutation(internal.triggers.functions.recordFilteredExecution, {
                    reason: verdict.reason.slice(0, 500),
                    triggerId: triggerId as Id<"triggers">,
                });
            } catch (error) {
                await taken.giveBack();

                throw error;
            }

            await taken.giveBack();

            return Response.json(
                {
                    filter: { op: verdict.filter.op, path: verdict.filter.path, value: verdict.filter.value ?? null },
                    ok: true,
                    outcome: "filtered",
                    reason: verdict.reason,
                },
                { headers: { "Content-Type": "application/json" }, status: 202 },
            );
        }

        // The prompt is rendered here, where the headers and the query are. Only the rendered text is scheduled, so a
        // credential-looking header or query value never leaves this request. An empty body with no template keeps the
        // trigger's own fallback text, so nothing is rendered for it.
        const webhookPrompt =
            body || trigger.inputTemplate
                ? renderWebhookPrompt(
                      trigger.inputTemplate,
                      {
                          body,
                          headers: Object.fromEntries(request.headers),
                          jsonText: strictBody ?? "",
                          query: firstQueryValues(request.url),
                      },
                      randomFrameId(),
                  )
                : undefined;

        // A delivery that cannot be rendered, or whose scheduled arguments would not fit Lunora's dispatch request, is
        // refused now and its claim given back: once it is acknowledged, the run could never start. The sender is told.
        // A refused delivery is told on the trigger as well as to the sender; failing to record it must not change the answer.
        // `refusedAt` is taken before the claim is given back, so a run that has already recorded a later start is not overwritten.
        const recordRefused = async (refusedAt: number, reason: string): Promise<void> => {
            await context
                .runMutation(internal.triggers.functions.recordRefusedDelivery, { reason, refusedAt, triggerId: triggerId as Id<"triggers"> })
                .catch((error: unknown) => {
                    console.error(`[Triggers] Webhook trigger ${triggerId}: the refusal could not be recorded on the trigger:`, error);
                });
        };

        if (webhookPrompt === undefined && (body || trigger.inputTemplate)) {
            const refusedAt = Date.now();

            await taken.giveBack();
            await recordRefused(
                refusedAt,
                "A delivery could not be rendered into the Input Template (too long with this delivery's values, or a field nested too deep). Shorten the template or read fewer fields.",
            );

            return Response.json({ error: "This delivery cannot be rendered into the trigger's Input Template." }, { status: 422 });
        }

        const scheduled = {
            ...taken.args,
            invalidUtf8: strictBody === null ? true : undefined,
            payload: body || undefined,
            triggerId: triggerId as Id<"triggers">,
            webhookPrompt,
        };

        if (new TextEncoder().encode(JSON.stringify(scheduled)).byteLength > MAX_SCHEDULED_ARGS_BYTES) {
            const refusedAt = Date.now();

            await taken.giveBack();
            await recordRefused(refusedAt, "A delivery was too large to run once its body was quoted for the run. Ask the sender for smaller deliveries.");

            return Response.json({ error: "This delivery is too large to run." }, { status: 413 });
        }

        // 5. Schedule trigger execution. The claim is already committed, so a
        //    failure here must give it back — otherwise the sender's retry of
        //    this same delivery reads as a replay, and it never runs at all.
        try {
            await httpScheduler(context).runAfter(0, internal.triggers.execute.executeTrigger, scheduled);
        } catch (error) {
            await taken.giveBack();

            throw error;
        }

        return Response.json(
            { message: "Trigger scheduled", ok: true },
            {
                headers: { "Content-Type": "application/json" },
                status: 200,
            },
        );
    } catch (error) {
        console.error(`[Triggers] Webhook handler error for ${triggerId}:`, error);

        return Response.json(
            { error: "Internal server error" },
            {
                headers: { "Content-Type": "application/json" },
                status: 500,
            },
        );
    }
};

const MISSING_SIGNATURE = "Missing or invalid signature headers";

const MISSING_DELIVERY_ID = "Missing or invalid delivery identifier";

/** What a delivery presented, and the bytes its credential covers. */
interface Delivery {
    /** The sender's own identifier for the delivery, when its scheme carries one (`requiresDeliveryId`). */
    deliveryId?: string;
    presented: string;
    signedPayload: Uint8Array;
}

/** What one signature scheme does with a request. The handler looks the trigger's scheme up here and checks none by name. */
interface SchemeHandler {
    /** The headers this scheme owns. A trigger refuses a request carrying any header of a scheme it does not use. */
    headers: ReadonlyArray<string>;
    /** The scheme has no timestamp window, so its signature is claimed for the trigger's life (see `requiresDeliveryId` for the release rule). */
    permanentClaim?: boolean;
    /** Read the credential and the bytes it covers, or say why the request is refused. Timestamps are checked here. */
    read: (headers: Headers, body: Uint8Array) => Delivery | { error: string };
    /**
     * The credential is the same on every delivery, so the sender's delivery id is the only replay defence:
     * a verified delivery without one is refused, and each accepted one is recorded for the trigger's life.
     */
    requiresDeliveryId?: boolean;
    /** Whether the delivery proves knowledge of the secret. */
    verify: (delivery: Delivery, secret: string) => Promise<boolean>;
}

const verifyHmac = async (delivery: Delivery, secret: string): Promise<boolean> =>
    await verifyHmacSignature(secret, delivery.signedPayload, delivery.presented);

/** One handler per scheme. The record type is exhaustive, so a scheme added to the validator fails to compile until it has one. */
const SCHEMES: Record<WebhookSignatureScheme, SchemeHandler> = {
    "gitlab-token": {
        // Not in `headers`: that list marks a request as another scheme's, and the UUID is only read here.
        headers: ["x-gitlab-token"],
        read: (headers, body) => {
            const token = headers.get("x-gitlab-token");
            const deliveryId = headers.get("x-gitlab-event-uuid")?.trim();

            // A token signs nothing; the body rides along only so the shape is shared.
            return token ? { deliveryId: deliveryId || undefined, presented: token, signedPayload: body } : { error: MISSING_SIGNATURE };
        },
        requiresDeliveryId: true,
        // Compared through hashes, so neither the content nor the length of the secret leaks.
        verify: async (delivery, secret) => await secretsMatch(delivery.presented, secret),
    },
    native: {
        headers: ["x-hub-signature-256"],
        permanentClaim: true,
        read: (headers, body) => {
            const native = headers.get("x-hub-signature-256");

            return native && NATIVE_SIGNATURE.test(native) ? { presented: native, signedPayload: body } : { error: MISSING_SIGNATURE };
        },
        verify: verifyHmac,
    },
    timestamped: {
        headers: ["x-signature-256", "x-neore-timestamp"],
        read: (headers, body) => {
            const signature = headers.get("x-signature-256");
            const timestamp = headers.get("x-neore-timestamp");

            if (!signature || !timestamp || !DIGITS_ONLY.test(timestamp)) {
                return { error: MISSING_SIGNATURE };
            }

            if (!isWithinWindow(Number(timestamp) * 1000, SIGNED_REQUEST_WINDOW_MS)) {
                return { error: "Stale or future timestamp" };
            }

            const prefix = new TextEncoder().encode(`${timestamp}.`);
            const signedPayload = new Uint8Array(prefix.byteLength + body.byteLength);

            signedPayload.set(prefix);
            signedPayload.set(body, prefix.byteLength);

            return { presented: signature, signedPayload };
        },
        verify: verifyHmac,
    },
};

/** What a delivery took to be accepted once: how the execution gives it back, and how this handler does. */
interface ReplayGuard {
    /** Handed to `executeTrigger`, which gives the claim back if admission refuses the delivery. */
    args: { claim: { claimedAt: number; key: string; scope: string }; releaseUnlessRun?: true };
    giveBack: () => Promise<void>;
}

/**
 * Takes the once-only claim of a verified delivery, or answers `null` when it was taken before. A scheme that
 * requires a delivery id claims it with the body's digest and a `native` one claims the body's digest; both take the
 * claim for `TRIGGER_CLAIM_TTL_MS`, which `executeTrigger` stretches to `TRIGGER_DELIVERY_CLAIM_TTL_MS` (effectively
 * permanent) once the run is admitted, and both give the claim back whenever the delivery does not run. A
 * timestamped one claims its signed bytes for `TRIGGER_CLAIM_TTL_MS` and keeps nothing longer.
 */
const takeReplayGuard = async (
    context: HttpActionCtx,
    {
        delivery,
        rawBody,
        scheme,
        trigger,
        triggerId,
    }: { delivery: Delivery; rawBody: Uint8Array; scheme: SchemeHandler; trigger: WebhookTrigger; triggerId: string },
): Promise<ReplayGuard | null> => {
    let claimKey: { key: string; scope: string };
    let unlessHeld: { key: string; scope: string } | undefined;
    // A delivery that never runs must free itself even when its release is lost, so every claim is TAKEN for the retry
    // window; a permanent one is stretched to `TRIGGER_DELIVERY_CLAIM_TTL_MS` by the admission transaction once the run is admitted.
    const ttlMs = TRIGGER_CLAIM_TTL_MS;
    const permanent = scheme.requiresDeliveryId === true || scheme.permanentClaim === true;

    if (scheme.requiresDeliveryId) {
        // The handler refused a delivery without one before getting here.
        if (!delivery.deliveryId) {
            throw new Error("A delivery id is required");
        }

        // The body is in the key because GitLab documents that recursive webhooks share one event UUID.
        // The trigger id leads, so deleting the trigger can find its claims.
        claimKey = { key: `${triggerId}:${delivery.deliveryId}:${await sha256Hex(rawBody)}`, scope: TRIGGER_DELIVERY_SCOPE };
    } else if (permanent) {
        // Keyed on the body the signature covers, not the signature: during a rotation overlap the same delivery signed with the
        // old and the new secret carries two signatures but ONE body, and must run once.
        // The trigger id leads, so deleting the trigger can find its claims. "body" keeps the key apart from a `gitlab-token` one.
        const bodyDigest = await sha256Hex(delivery.signedPayload);

        claimKey = { key: `${triggerId}:body:${bodyDigest}`, scope: TRIGGER_DELIVERY_SCOPE };
        // Deliveries accepted before native claims moved here hold a 15-minute claim under the old key; until those lapse, a
        // redelivery of one is still a duplicate.
        unlessHeld = { key: `${triggerId}:${bodyDigest}`, scope: "trigger-webhook" };
    } else {
        // Keyed on the signed bytes, not the signature: during a rotation overlap the same delivery signed with the
        // old and the new secret carries two signatures but ONE payload, and must run once.
        claimKey = { key: `${triggerId}:${await sha256Hex(delivery.signedPayload)}`, scope: "trigger-webhook" };
    }

    const claimedAt = await context.runMutation(internal.lib.claim_once.claimKeyFenced, { ...claimKey, ttlMs, unlessHeld, userId: trigger.userId });

    if (claimedAt === null) {
        return null;
    }

    // Every release names the claim it took: a step that outlives the TTL must not clear a redelivery's replacement.
    const claim = { ...claimKey, claimedAt };

    return {
        args: permanent ? { claim, releaseUnlessRun: true } : { claim },
        giveBack: async () => {
            try {
                await context.runMutation(internal.lib.claim_once.releaseKey, claim);
            } catch (error) {
                if (!permanent) {
                    throw error;
                }

                // A permanent claim must not be left behind: schedule the release again (it is idempotent), and still fail
                // this request so the sender retries rather than being told 2xx for work that did not run. If even that
                // cannot be scheduled, the claim was only taken for the retry window and lapses on its own.
                await httpScheduler(context).runAfter(releaseRetryDelayMs(1), internal.lib.claim_once.retryReleaseKey, { ...claim, attempt: 1 });

                throw error;
            }
        },
    };
};

/** Whether a header of a scheme OTHER than `scheme` is on the request. */
const carriesForeignHeader = (headers: Headers, scheme: WebhookSignatureScheme): boolean =>
    (Object.keys(SCHEMES) as WebhookSignatureScheme[]).some((other) => other !== scheme && SCHEMES[other].headers.some((name) => headers.has(name)));

/**
 * Read what the trigger's scheme expects. A request carrying another scheme's
 * headers is refused outright, so one scheme's credential is never tried as
 * another's. Every HMAC and token comparison is left to the scheme's `verify`.
 */
const readDelivery = (headers: Headers, body: Uint8Array, scheme: WebhookSignatureScheme): Delivery | { error: string } =>
    carriesForeignHeader(headers, scheme) ? { error: MISSING_SIGNATURE } : SCHEMES[scheme].read(headers, body);

/** Whether the delivery proves knowledge of any of the stored secrets (encrypted `v1:` or legacy plaintext). Every candidate is tried, so timing does not tell which one matched. */
const verifiesWithAny = async (scheme: SchemeHandler, delivery: Delivery, stored: string[]): Promise<boolean> => {
    let matched = false;

    for (const secret of stored) {
        const plaintext = secret.startsWith("v1:") ? await decryptKey(secret, "tool-keys") : secret;

        matched = (await scheme.verify(delivery, plaintext)) || matched;
    }

    return matched;
};

/** `sha256=<hex>` or bare hex, lower-cased — also the dedupe key. */
const normalizeSignature = (signature: string): string => (signature.startsWith("sha256=") ? signature.slice(7) : signature).toLowerCase();

/**
 * Verify HMAC-SHA256 signature.
 * Supports both raw hex and "sha256=hex" format (GitHub-style).
 */
export const verifyHmacSignature = async (secret: string, payload: string | Uint8Array, signature: string): Promise<boolean> =>
    timingSafeEqual(await hmacSha256Hex(secret, payload), normalizeSignature(signature));

export default handleTriggerWebhook;
