/**
 * `POST /hosts/ingest` — where a paired computer's main process posts a coding agent's turn output
 * (acp-agent-host.md §4.2). Body `{ payload, signature }`; the payload is a JSON string signed with the
 * device secret under the `turn` domain (`devices/lib/signing.ts`):
 *
 *   { v: 1, kind: "turn", deviceId, issuedAt, sessionId, threadId?, turnId?, firstSeq?, events: [...] }
 *
 * No `threadId` = a session-level post (`session_open`, which makes the host thread; `import_open`, which makes or finds the
 * thread of an agent's saved session; or `close: true` with no events, which ends the session). Otherwise a turn post: the
 * event at index `i` takes `seq = firstSeq + i`.
 *
 * The checks, in the order that keeps a forged post from costing anything:
 * 1. an in-isolate per-address counter and a body cap, before anything is parsed or any database is touched;
 * 2. the device's owner, from the `.global()` `shardRoutes` row `device:<id>` (cached per isolate: a revoke
 *    deletes the row, but the next step is what actually refuses a revoked device);
 * 3. on that owner's shard, the device is loaded and the signature and freshness are checked;
 * 4. only then the per-device rate limit (inside `applyHostEvents`, so a bad post never moves it), the owner
 *    comparisons and the claim by `(turnId, seq)`.
 *
 * Every authentication failure is the same 401. The action never touches `ctx.db`.
 */
import { unknownCapabilityReport } from "@neore/ai/capabilities";
import type { HttpActionCtx, Infer } from "lunorash/server";

import { internal } from "../_generated/internal";
import { isDeviceSignature } from "../devices/lib/signing";
import { omit } from "../lib/collections";
import { vCapabilityReport } from "../lib/capability-report";
import { accountRepoKey } from "../lib/encryption";
import { isUploadId } from "../lib/chat-upload-staging";
import { inSystemShard, systemRunners } from "../lib/http-shard";
import { threadShardFor } from "../lib/thread-shard";
import { MAX_LENGTH } from "../lib/validators";
import type { AccessVerdict } from "../organization-security/access-reader";
import { AccessUnavailableError } from "../organization-security/access-reader";
import { credentialAccess } from "../organization-security/access-worker";
import { addressOfRequest } from "../organization-security/request-address";
import { refusalOf } from "../organization-security/refused-caller";
import { readHandoffFlag } from "./lib/handoff-flag";
import { INGEST_FLOOD_LIMIT_PER_MINUTE, MAX_EVENTS_PER_POST, MAX_INGEST_BYTES, MAX_MEDIA_PER_TURN, WORKTREE_STATE_MAX_IDS } from "./lib/constants";
import { workPlaceOf } from "./lib/retire-result";
import type { CloseReason } from "./validators";
import { isTurnDuration, readStoppedBy, vHostEvent } from "./validators";

export const json = (body: unknown, status: number): Response => Response.json(body, { status });

const unauthorized = (): Response => json({ error: "unauthorized" }, 401);

// ─── 1. flood guard and body cap ───────────────────────────────────────────────

const MINUTE_MS = 60_000;
const MAX_TRACKED_ADDRESSES = 10_000;
const floodWindows = new Map<string, { count: number; startedAt: number }>();

/** An in-isolate counter, not a mutation: every unauthenticated post would otherwise serialise on `__root__`. */
export const floodAllowed = (address: string, now: number): boolean => {
    const window = floodWindows.get(address);

    if (window === undefined || now - window.startedAt >= MINUTE_MS) {
        if (floodWindows.size >= MAX_TRACKED_ADDRESSES) {
            floodWindows.clear();
        }

        floodWindows.set(address, { count: 1, startedAt: now });

        return true;
    }

    window.count += 1;

    return window.count <= INGEST_FLOOD_LIMIT_PER_MINUTE;
};

export const resetFloodGuard = (): void => floodWindows.clear();

/** The body's bytes, or null past `maxBytes`. Counted while reading: `Content-Length` is only the sender's word. */
export const readCappedBytes = async (request: Request, maxBytes: number): Promise<Uint8Array | null> => {
    const declared = Number(request.headers.get("content-length"));

    if (Number.isFinite(declared) && declared > maxBytes) {
        await request.body?.cancel();

        return null;
    }

    const reader = request.body?.getReader();

    if (!reader) {
        return new Uint8Array();
    }

    const parts: Uint8Array[] = [];
    let total = 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        total += value.byteLength;

        if (total > maxBytes) {
            await reader.cancel();

            return null;
        }

        parts.push(value);
    }

    const bytes = new Uint8Array(total);
    let offset = 0;

    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
    }

    return bytes;
};

/** The body as text, or null past `maxBytes`. */
export const readCappedBody = async (request: Request, maxBytes: number): Promise<string | null> => {
    const bytes = await readCappedBytes(request, maxBytes);

    return bytes === null ? null : new TextDecoder().decode(bytes);
};

// ─── 2. the device's owner ─────────────────────────────────────────────────────

const OWNER_TTL_MS = 60_000;
const MAX_CACHED_DEVICES = 2000;
const ownerCache = new Map<string, { expiresAt: number; ownerId: string }>();

export const resetOwnerCache = (): void => ownerCache.clear();

export const deviceOwner = async (context: HttpActionCtx, deviceId: string, now: number): Promise<string | null> => {
    const hit = ownerCache.get(deviceId);

    if (hit !== undefined && hit.expiresAt > now) {
        return hit.ownerId;
    }

    const ownerId = await context.runQuery(internal.lib.shard_routes.getRouteOwner, { kind: "device", value: deviceId });

    if (ownerId === null) {
        return null;
    }

    if (ownerCache.size >= MAX_CACHED_DEVICES) {
        ownerCache.clear();
    }

    ownerCache.set(deviceId, { expiresAt: now + OWNER_TTL_MS, ownerId });

    return ownerId;
};

// ─── the post ──────────────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const parseJson = (text: string): unknown => {
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return null;
    }
};

/** The field as a string, `undefined` when absent, `null` when it is something else. */
const optionalString = (value: unknown): string | undefined | null => {
    if (value === undefined) {
        return undefined;
    }

    return typeof value === "string" ? value : null;
};

/** The events that carry a length the computer timed: a turn's, and one of the agent's own helpers'. */
const TIMED_KINDS: ReadonlySet<unknown> = new Set(["child_end", "turn_end"]);

/** A `turn_end` or `child_end` keeps the length its computer timed only when it is one: a bad value costs the time, never the post. */
const withValidDuration = (raw: unknown): unknown => {
    if (!isRecord(raw) || !TIMED_KINDS.has(raw.kind) || raw.durationMs === undefined || isTurnDuration(raw.durationMs)) {
        return raw;
    }

    return omit(raw, ["durationMs"]);
};

/**
 * A `session_open` whose capability report does not validate keeps the session: the report is stored as "all
 * unknown" (every control hidden) and the failure is logged, instead of the whole post being refused. Its
 * `reportedAt` is 0, so it never outranks a real report: the next valid one replaces it.
 */
const withValidReport = (raw: unknown, deviceId: string, logged: { done: boolean }): unknown => {
    if (!isRecord(raw) || raw.kind !== "session_open" || raw.capabilities === undefined) {
        return raw;
    }

    const parsed = vCapabilityReport.safeParse(raw.capabilities);

    if (parsed.ok) {
        return raw;
    }

    // One line per post: a post may carry hundreds of events, and this runs before the per-device limit does.
    if (!logged.done) {
        logged.done = true;
        console.warn(
            `[acp] device ${deviceId} sent a capability report that does not validate at ${parsed.error.path.join(".") || "<root>"}; stored as all unknown`,
        );
    }

    return { ...raw, capabilities: unknownCapabilityReport(0) };
};

type MediaEvent = Extract<Infer<typeof vHostEvent>, { kind: "media" }>;

const withoutStorage = ({ contentType, kind, name, reference, size, uploadId }: MediaEvent): MediaEvent => {
    return { kind, name, reference, size, ...(contentType !== undefined && { contentType }), ...(uploadId !== undefined && { uploadId }) };
};

interface Post {
    /** The turn's first prompt was typed on the computer and had the chat's pending handoff in front of it (`pendingHandoff` of the fork-hold answer). */
    carriesHandoff: boolean;
    /** Asks whether the session's agent has anything left to run for, instead of reporting anything. */
    check: boolean;
    close: boolean;
    events: Infer<typeof vHostEvent>[];
    firstSeq: number | undefined;
    /** The post starts a turn the agent began itself, between two prompts. */
    ownTurn: boolean;
    /** Why a session that opened was closed without a person's wish (a `close` post only); absent for any word not on the list. */
    reason: CloseReason | undefined;
    sessionId: string;
    threadId: string | undefined;
    turnId: string | undefined;
    /** The post starts a turn whose prompt was typed in the agent's window on the computer. */
    typed: boolean;
}

/** The signed payload's fields, or null when they are not the shape of a post. */
const readPost = (payload: Record<string, unknown>, deviceId: string): Post | null => {
    const threadId = optionalString(payload.threadId);
    const turnId = optionalString(payload.turnId);
    const { firstSeq } = payload;

    if (
        typeof payload.sessionId !== "string" ||
        payload.sessionId.length > MAX_LENGTH.id ||
        threadId === null ||
        turnId === null ||
        (threadId?.length ?? 0) > MAX_LENGTH.id ||
        (turnId?.length ?? 0) > MAX_LENGTH.id ||
        (firstSeq !== undefined && typeof firstSeq !== "number") ||
        (payload.close !== undefined && typeof payload.close !== "boolean") ||
        (payload.check !== undefined && typeof payload.check !== "boolean") ||
        (payload.carriesHandoff !== undefined && typeof payload.carriesHandoff !== "boolean") ||
        (payload.ownTurn !== undefined && typeof payload.ownTurn !== "boolean") ||
        (payload.typed !== undefined && typeof payload.typed !== "boolean") ||
        !Array.isArray(payload.events) ||
        payload.events.length > MAX_EVENTS_PER_POST
    ) {
        return null;
    }

    const events: Post["events"] = [];
    const logged = { done: false };

    for (const raw of payload.events) {
        // A desktop released before the options moved to `session_state` posts a `session_options` event after its
        // `session_open`. It is accepted and dropped here, before the schema: the post is not refused, and the options are
        // never stored from this event (the report that follows carries them).
        if (typeof raw === "object" && raw !== null && (raw as { kind?: unknown }).kind === "session_options") {
            continue;
        }

        const parsed = vHostEvent.safeParse(withValidDuration(withValidReport(raw, deviceId, logged)));

        if (!parsed.ok) {
            return null;
        }

        // `fileId` and `storageKey` name stored bytes: only the backend sets them (`resolveMedia`), never a device.
        events.push(parsed.value.kind === "media" ? withoutStorage(parsed.value) : parsed.value);
    }

    if (events.filter((event) => event.kind === "media").length > MAX_MEDIA_PER_TURN) {
        return null;
    }

    return {
        carriesHandoff: payload.carriesHandoff === true,
        check: payload.check === true,
        close: payload.close === true,
        events,
        firstSeq,
        ownTurn: payload.ownTurn === true,
        // An unknown word, or one of another type, is no reason: a desktop newer than this backend is closed as a plain close, never refused.
        reason: readStoppedBy(payload.reason),
        sessionId: payload.sessionId,
        threadId,
        turnId,
        typed: payload.typed === true,
    };
};

/**
 * Finalizes the uploads the post's `media` events name, for the device's owner, and returns the events as they are
 * stored: an upload that finalized is attached (`fileId`, `storageKey`); anything else stays a name and a size.
 * Only events the stream does not have yet are finalized: a redelivered post, or one the backend answers `gap` to,
 * must not spend an upload that is meant for the resend. A finalize that fails never fails the post (the desktop
 * would stop posting the whole turn): the file is shown as not attached.
 */
const resolveMedia = async (context: HttpActionCtx, ownerId: string, post: Post): Promise<Post["events"]> => {
    const wanted = post.events.some((event) => event.kind === "media" && event.uploadId !== undefined);

    if (!wanted || post.turnId === undefined || post.firstSeq === undefined) {
        return post.events.map((event) => (event.kind === "media" ? withoutUpload(event) : event));
    }

    const next = await context.runQuery(internal.acp.upload.hostStreamNext, { turnId: post.turnId, userId: ownerId });
    const firstFresh = next === null ? 0 : next - post.firstSeq;
    const gap = next !== null && post.firstSeq > next;
    const resolved: Post["events"] = [];

    // One at a time: a finalize streams the file through a hash and a multipart copy (`lib/staged-copy.ts`), a heavy
    // request for a Worker, and the host posts one file per request for the same reason.
    for (const [index, event] of post.events.entries()) {
        if (event.kind !== "media") {
            resolved.push(event);
        } else if (event.uploadId === undefined || index < firstFresh || gap || !isUploadId(event.uploadId)) {
            resolved.push(withoutUpload(event));
        } else {
            resolved.push(await finalizeMedia(context, ownerId, event, event.uploadId));
        }
    }

    return resolved;
};

/** The event as it is stored once its upload is finalized, or without a file when that fails for any reason. */
const finalizeMedia = async (context: HttpActionCtx, ownerId: string, event: MediaEvent, uploadId: string): Promise<MediaEvent> => {
    try {
        const stored = await context.runAction(internal.acp.upload.finalizeHostUpload, {
            filename: event.name.slice(0, MAX_LENGTH.short),
            uploadId,
            userId: ownerId,
        });

        return stored === null
            ? withoutUpload(event)
            : { ...withoutUpload(event), contentType: stored.mediaType, fileId: stored.fileId, storageKey: stored.storageKey };
    } catch {
        // A thrown finalize must not become a 5xx: the host retries those for ever.
        return withoutUpload(event);
    }
};

const withoutUpload = ({ contentType, kind, name, reference, size }: MediaEvent): MediaEvent => {
    return { kind, name, reference, size, ...(contentType !== undefined && { contentType }) };
};

/** The post, applied on the owner's shard. The caller has verified the device's signature. */
const handleOnShard = async (context: HttpActionCtx, ownerId: string, deviceId: string, payload: string): Promise<Response> => {
    const post = readPost(parseJson(payload) as Record<string, unknown>, deviceId);

    if (!post) {
        return json({ error: "malformed" }, 400);
    }

    // A host-run thread is never shared, so it lives on its owner's shard: anything else is refused.
    if (post.threadId !== undefined && (await threadShardFor(context, ownerId, post.threadId, systemRunners(ownerId))) !== ownerId) {
        return json({ error: "refused" }, 403);
    }

    // Finalizing a file deletes its staged upload, so the device's budget is spent first: a post that would be
    // answered 429 must not have used the upload up.
    const hasUploads = post.events.some((event) => event.kind === "media" && event.uploadId !== undefined);

    if (hasUploads && !(await context.runMutation(internal.acp.ingest.spendHostBudget, { deviceId }))) {
        return json({ error: "rate_limited" }, 429);
    }

    const result = await context.runMutation(internal.acp.ingest.applyHostEvents, {
        ...(hasUploads && { budgetSpent: true }),
        ...(post.carriesHandoff && { carriesHandoff: true }),
        ...(post.ownTurn && { ownTurn: true }),
        ...(post.typed && { typed: true }),
        ...(post.reason !== undefined && { reason: post.reason }),
        deviceId,
        events: await resolveMedia(context, ownerId, post),
        sessionId: post.sessionId,
        ...(post.check && { check: true }),
        ...(post.close && { close: true }),
        ...(post.firstSeq !== undefined && { firstSeq: post.firstSeq }),
        ...(post.threadId !== undefined && { threadId: post.threadId }),
        ...(post.turnId !== undefined && { turnId: post.turnId }),
    });

    switch (result.outcome) {
        case "applied": {
            return json(
                {
                    ended: result.ended,
                    next: result.next,
                    ...(result.existing !== undefined && { existing: result.existing }),
                    ...(result.stopped !== undefined && { stopped: result.stopped }),
                    ...(result.threadId !== undefined && { threadId: result.threadId }),
                },
                200,
            );
        }
        case "busy": {
            // A conflict with no `next`: the host reads it as "try again", not as a gap to fill.
            return json({ error: "turn_in_progress" }, 409);
        }
        case "gap": {
            return json({ error: "gap", next: result.next }, 409);
        }
        case "limited": {
            return json({ error: "rate_limited" }, 429);
        }
        default: {
            return json({ error: "refused" }, 403);
        }
    }
};

/** A post that claims to be a paired computer's: everything about it that is known before its signature is checked. */
export interface DevicePost {
    /** The parsed body, for what a route sends beside `payload` and `signature`. */
    body: Record<string, unknown>;
    /** The payload parsed: a record, naming its device. */
    claimed: Record<string, unknown>;
    deviceId: string;
    ownerId: string;
    /** The payload string the signature covers. */
    payload: string;
    signature: string;
}

/** The answer to a post whose device is unknown (`ownerId` null) or whose signature does not hold. */
type RefuseDevice = (deviceId: string, ownerId: string | null) => Promise<Response>;

const refuseAlike: RefuseDevice = async () => unauthorized();

interface SignedPost {
    deviceId: string;
    now: number;
    payload: string;
    signature: string;
}

const verifyTurnPost = async (ownerId: string, post: SignedPost): Promise<{ userId: string } | null> =>
    await systemRunners(ownerId).runQuery(internal.acp.ingest.verifyHostPost, post);

/**
 * What every signed post of a paired computer starts with, in this order: the per-address flood guard, the body cap, the `{ payload,
 * signature }` shape (a signature that is not 64 hex characters can belong to no device, so it is refused before any lookup and its answer cannot
 * tell whether a device exists), the device the payload names and its owner from the route table. The signature is NOT checked here: the route does
 * that next, on the owner's shard. The `Response` is the refusal to send; every authentication failure is the same 401, unless the route answers a device
 * that is not known with something of its own (`refuse`).
 */
export const readDevicePost = async (
    context: HttpActionCtx,
    request: Request,
    maxBytes: number,
    refuse: RefuseDevice = refuseAlike,
): Promise<DevicePost | Response> => {
    const now = Date.now();

    if (!floodAllowed(request.headers.get("cf-connecting-ip") ?? "unknown", now)) {
        return json({ error: "rate_limited" }, 429);
    }

    const text = await readCappedBody(request, maxBytes);

    if (text === null) {
        return json({ error: "too_large" }, 413);
    }

    const parsed = parseJson(text);
    const body = isRecord(parsed) ? parsed : {};
    const { payload, signature } = body;

    if (typeof payload !== "string" || typeof signature !== "string" || !isDeviceSignature(signature)) {
        return unauthorized();
    }

    const claimed = parseJson(payload);
    const deviceId = isRecord(claimed) ? claimed.deviceId : undefined;

    if (!isRecord(claimed) || typeof deviceId !== "string" || deviceId.length === 0 || deviceId.length > MAX_LENGTH.id) {
        return unauthorized();
    }

    const ownerId = await deviceOwner(context, deviceId, now);

    return ownerId === null ? await refuse(deviceId, null) : { body, claimed, deviceId, ownerId, payload, signature };
};

/**
 * The 403 for a computer whose owner may not use the account now (an organization's rule, a suspension), asked once the signature is known
 * good. A 403, never the 401 above: the computer reads that one as "unpaired" and forgets its secret, and this may be over in a minute.
 */
export const deviceAccessRefusal = async (ownerId: string, request: Request): Promise<Response | null> => {
    let verdict: AccessVerdict;

    try {
        verdict = await credentialAccess(ownerId, await addressOfRequest(request));
    } catch (error) {
        if (error instanceof AccessUnavailableError) {
            return json({ error: "unavailable" }, error.status);
        }

        throw error;
    }

    const refusal = refusalOf(verdict);

    return refusal && json({ error: "access_refused", message: refusal.message }, 403);
};

/** A signed post of a paired computer, as far as every route that takes one checks it. */
export type VerifiedDevicePost = Pick<DevicePost, "claimed" | "deviceId" | "ownerId" | "payload">;

/**
 * The checks of {@link readDevicePost}, then the signature under the `turn` domain on the owner's shard. A route with a signing domain of its own passes the
 * query that checks it as `verify`.
 */
export const verifyDevicePost = async (
    context: HttpActionCtx,
    request: Request,
    maxBytes: number,
    verify: (ownerId: string, post: SignedPost) => Promise<{ userId: string } | null> = verifyTurnPost,
    refuse: RefuseDevice = refuseAlike,
): Promise<Response | VerifiedDevicePost> => {
    const post = await readDevicePost(context, request, maxBytes, refuse);

    if (post instanceof Response) {
        return post;
    }

    const { claimed, deviceId, ownerId, payload, signature } = post;

    // The route said whose device this is; the shard's own device row must agree. This is the only call made
    // before the signature is known good: a fixed query that returns the owner or null, never data.
    const verified = await verify(ownerId, { deviceId, now: Date.now(), payload, signature });

    if (verified?.userId !== ownerId) {
        return await refuse(deviceId, ownerId);
    }

    return (await deviceAccessRefusal(ownerId, request)) ?? { claimed, deviceId, ownerId, payload };
};

/**
 * The refusal of a post to the ingest. A computer that was removed is told so with the notice signed at its removal (`devices/lib/removal-notice.ts`), which
 * makes it stop its coding agents: `{ error: "device_removed", payload, signature }`. The status stays 401, which is all an older app reads. Anything else is
 * the bare 401, a post of a computer that is still paired and whose signature or clock is wrong included.
 */
const refuseIngest: (context: HttpActionCtx) => RefuseDevice = (context) => async (deviceId, knownOwner) => {
    const ownerId = knownOwner ?? (await context.runQuery(internal.lib.shard_routes.getRouteOwner, { kind: "device-removed", value: deviceId }));
    const notice = ownerId === null ? null : await systemRunners(ownerId).runQuery(internal.devices.internal.removalNoticeOf, { deviceId });

    return notice === null ? unauthorized() : json({ error: "device_removed", ...notice }, 401);
};

export const hostIngestHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const verified = await verifyDevicePost(context, request, MAX_INGEST_BYTES, verifyTurnPost, refuseIngest(context));

    if (verified instanceof Response) {
        return verified;
    }

    // Verified: the host has no session, so the crossing is as the system.
    return await inSystemShard(
        context,
        verified.ownerId,
        async (shardContext) => await handleOnShard(shardContext, verified.ownerId, verified.deviceId, verified.payload),
    );
};

/** A question is two ids and a timestamp. */
const MAX_FORK_HOLD_BYTES = 4096;

/**
 * `POST /hosts/fork-hold` — a paired computer asks whether the chat of one of its sessions has a fork still waiting for its
 * agent's report, before it hands the agent a prompt typed in its own window. Body `{ payload, signature }`, the payload signed
 * under the `turn` domain like an ingest post: `{ v: 1, kind: "turn", check: "fork_hold", deviceId, issuedAt, sessionId }`.
 * It has no `events`, so the ingest refuses it as a post. The checks run in the ingest's order (flood guard, route owner,
 * signature, then the per-device limit and the owner comparisons inside `checkForkHold`); the answer is `{ pending: boolean, reservationId?, pendingHandoff? }`:
 * a clear answer reserves the chat against a fork (`lib/fork-reservation.ts`) and, for a chat whose agent has not been sent its handoff yet, carries it
 * as `pendingHandoff: { text, keyWords? }` for the computer to put in front of its prompt (the post that starts that prompt's turn says `carriesHandoff: true`, which delivers it, `ingest.ts`), and the same route releases it with
 * `check: "fork_release"` and the `reservationId` (answered `{ released }`), and extends a live one with `check: "fork_renew"` (answered `{ renewed }`).
 */
export const hostForkHoldHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const verified = await verifyDevicePost(context, request, MAX_FORK_HOLD_BYTES);

    if (verified instanceof Response) {
        return verified;
    }

    const { claimed, deviceId, ownerId } = verified;

    // Signed, so the question is the computer's own; but only a hold question: any other signed turn payload is not one.
    const { check, reservationId, sessionId } = claimed;

    if (
        (check !== "fork_hold" && check !== "fork_release" && check !== "fork_renew") ||
        typeof sessionId !== "string" ||
        sessionId.length === 0 ||
        sessionId.length > MAX_LENGTH.id
    ) {
        return json({ error: "malformed" }, 400);
    }

    // A release (the computer's prompt is in the agent) or a renewal (its turn-start post is still being retried, so the reservation is extended,
    // only while it is still live) names the reservation its question took.
    if (check === "fork_release" || check === "fork_renew") {
        if (typeof reservationId !== "string" || reservationId.length === 0 || reservationId.length > MAX_LENGTH.id) {
            return json({ error: "malformed" }, 400);
        }

        const answer = await inSystemShard(context, ownerId, async (shardContext) =>
            check === "fork_renew"
                ? await shardContext.runMutation(internal.acp.fork_hold.renewForkHold, { deviceId, reservationId, sessionId })
                : await shardContext.runMutation(internal.acp.fork_hold.releaseForkHold, { deviceId, reservationId, sessionId }),
        );

        return json(answer, 200);
    }

    const result = await inSystemShard(
        context,
        ownerId,
        async (shardContext) => await shardContext.runMutation(internal.acp.fork_hold.checkForkHold, { deviceId, sessionId }),
    );

    switch (result.outcome) {
        case "answered": {
            return json(
                {
                    pending: result.pending,
                    ...(result.pendingHandoff !== undefined && { pendingHandoff: result.pendingHandoff }),
                    ...(result.reservationId !== undefined && { reservationId: result.reservationId }),
                },
                200,
            );
        }
        case "limited": {
            return json({ error: "rate_limited" }, 429);
        }
        default: {
            return json({ error: "refused" }, 403);
        }
    }
};

/** The question names the computer and a time. */
const MAX_REPO_KEY_BYTES = 1024;

/**
 * `POST /hosts/repo-key` — a paired computer asks for its account's key for the hashes that stand for a repository and a pushed commit in what it reports
 * (`apps/desktop/src/acp/handoff/repo-key.ts`). Body `{ payload, signature }`, the payload signed under the `turn` domain like a fork-hold question: `{ v: 1,
 * kind: "turn", check: "repo_key", deviceId, issuedAt }`. The key goes to the computer's main process alone: no procedure returns it, so it is in no stored
 * result and no page ever sees it. Never to a server or a machine paired by code: neither carries work.
 */
export const hostRepoKeyHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const verified = await verifyDevicePost(context, request, MAX_REPO_KEY_BYTES);

    if (verified instanceof Response) {
        return verified;
    }

    if (verified.claimed.check !== "repo_key") {
        return json({ error: "malformed" }, 400);
    }

    const outcome = await inSystemShard(
        context,
        verified.ownerId,
        async (shardContext) => await shardContext.runMutation(internal.acp.handoff.admitRepoKeyRequest, { deviceId: verified.deviceId }),
    );

    if (outcome !== "admitted") {
        return outcome === "limited" ? json({ error: "rate_limited" }, 429) : json({ error: "refused" }, 403);
    }

    // The key also deletes a branch of an account whose flag is off by now. `offers` says whether the folders' repositories are to be named at all,
    // and is left out when nobody knows: the computer then keeps to what it was told last.
    return json({ key: await accountRepoKey(verified.ownerId), offers: await readHandoffFlag(verified.ownerId) }, 200);
};

/** A question names at most fifty eight-digit ids: a few kilobytes. */
const MAX_WORKTREE_STATE_BYTES = 8192;

const WORKTREE_ID = /^[\da-f]{8}$/u;

/** One to fifty distinct worktree ids, as the computer's core signs them. */
const worktreeIds = (value: unknown): string[] | null =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= WORKTREE_STATE_MAX_IDS &&
    value.every((id) => typeof id === "string" && WORKTREE_ID.test(id)) &&
    new Set(value).size === value.length
        ? (value as string[])
        : null;

/** What a computer reports of one worktree. `branch` and `commit`, both or neither: where the work of a removed one is. */
interface WorktreeOutcome {
    branch?: string;
    commit?: string;
    id: string;
    state: "kept" | "removed";
}

const worktreeOutcomes = (value: unknown): WorktreeOutcome[] | null => {
    if (!Array.isArray(value) || value.length === 0 || value.length > WORKTREE_STATE_MAX_IDS) {
        return null;
    }

    const outcomes: WorktreeOutcome[] = [];

    for (const entry of value) {
        const { branch, commit, id, state } = isRecord(entry) ? entry : {};

        if (typeof id !== "string" || !WORKTREE_ID.test(id) || (state !== "kept" && state !== "removed")) {
            return null;
        }

        outcomes.push({ id, state, ...(state === "removed" && workPlaceOf(branch, commit)) });
    }

    return new Set(outcomes.map((outcome) => outcome.id)).size === outcomes.length ? outcomes : null;
};

/** A question (`ids`) or a report (`outcomes`), exactly one of them, in the shape the core signs; anything else is `null`. */
const worktreeRequest = (claimed: Record<string, unknown>): { ids: string[] } | { outcomes: WorktreeOutcome[] } | null => {
    const { ids, outcomes } = claimed;

    if ((ids === undefined) === (outcomes === undefined)) {
        return null;
    }

    if (ids !== undefined) {
        const asked = worktreeIds(ids);

        return asked === null ? null : { ids: asked };
    }

    const reported = worktreeOutcomes(outcomes);

    return reported === null ? null : { outcomes: reported };
};

/**
 * `POST /hosts/worktree-state` — a paired computer asks where the chats of its worktrees stand (archived, deleted, live), or reports what it did
 * with a worktree (kept for unsaved work, removed). Body `{ payload, signature }`, the payload signed under the `worktree_state` domain, never
 * `turn`: `{ v: 1, kind: "worktree_state", deviceId, issuedAt, ids }` or `{ …, outcomes: [{ id, state, branch?, commit? }] }`. The checks run in the ingest's order
 * (flood guard, route owner, signature, then the per-device limit and the owner comparisons inside `acp/worktree-state.ts`). The answer is
 * `{ answers: [{ id, state, since? }] }` for a question, `{ recorded: true }` for a report; an id that resolves to no single chat of the device's
 * owner is `unknown`, which the computer never removes on.
 */
export const hostWorktreeStateHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const post = await readDevicePost(context, request, MAX_WORKTREE_STATE_BYTES);

    if (post instanceof Response) {
        return post;
    }

    const { claimed, deviceId, ownerId, payload, signature } = post;

    const verified = await systemRunners(ownerId).runQuery(internal.acp.worktree_state.verifyWorktreeStatePost, {
        deviceId,
        now: Date.now(),
        payload,
        signature,
    });

    if (verified?.userId !== ownerId) {
        return unauthorized();
    }

    const refused = await deviceAccessRefusal(ownerId, request);

    if (refused) {
        return refused;
    }

    // A signed question is a sign-in too: the desktop asks at launch, before any heartbeat, so the first one a device without a heartbeat makes sets `lastSeenAt`.
    if (!verified.seen) {
        await systemRunners(ownerId).runMutation(internal.devices.internal.recordDeviceSignedUse, { deviceId, userId: ownerId });
    }

    // Signed, so the question is the computer's own; the shape is checked all the same, as the core signs only these two.
    const wanted = worktreeRequest(claimed);

    if (wanted === null) {
        return json({ error: "malformed" }, 400);
    }

    const result = await inSystemShard(context, ownerId, async (shardContext) =>
        "ids" in wanted
            ? await shardContext.runMutation(internal.acp.worktree_state.answerWorktreeState, { deviceId, ids: wanted.ids })
            : await shardContext.runMutation(internal.acp.worktree_state.recordWorktreeOutcomes, { deviceId, outcomes: wanted.outcomes }),
    );

    switch (result.outcome) {
        case "answered": {
            return json({ answers: result.answers }, 200);
        }
        case "limited": {
            return json({ error: "rate_limited" }, 429);
        }
        case "recorded": {
            return json({ recorded: true }, 200);
        }
        default: {
            return json({ error: "refused" }, 403);
        }
    }
};
