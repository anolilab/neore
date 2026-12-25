/**
 * `POST /hosts/preview`, the signed route of a computer that shares a dev server with its owner's other devices. Body `{ payload, signature }`, the
 * payload signed under the `preview` domain, never `turn`:
 *
 *   { v: 1, kind: "preview", op: "share" | "beat" | "connect" | "stop", deviceId, issuedAt, sessionId, previewId, port?, connectId?,
 *     places?: { address, port }[] }
 *
 * - `share` (with `port`) begins one, after the person confirmed it at the computer. Answered `{ origin, tunnel, ticket, until, direct }`: the last is the key for direct
 *   connections of the owner's other computers.
 * - `beat`, every 15 seconds, asks whether it may go on: `{ continue, until? }`. No ticket: a recorded beat would bring one for ten minutes.
 * - `connect` (with `connectId`) is a beat of a computer that lost its connection: `{ continue, ticket?, until? }`, once per `connectId`.
 *   Either can say, in `places`, where the computer listens for those: private addresses only.
 * - `stop` ends it.
 *
 * `previewId` is the computer's own random name for the share, claimed once: every attempt to begin one, a refused one too, needs a new one. The checks are the ingest's (`acp/http.ts#verifyDevicePost`), then the
 * per-device limit and the comparisons inside `acp/preview.ts`. A session exists only on a device that has signed in before, so none is recorded here.
 */
import { mintTicket } from "@neore/preview-wire/tickets";
import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../_generated/internal";
import { inSystemShard, systemRunners } from "../lib/http-shard";
import { MAX_LENGTH } from "../lib/validators";
import { json, verifyDevicePost } from "./http";
import { previewConfig, readPlaces } from "./lib/preview";

/** A few ids, a port, a time and a few addresses. */
const MAX_PREVIEW_BYTES = 4096;

const PREVIEW_ID = /^[\da-f]{32}$/u;
const MIN_PORT = 1024;
const MAX_PORT = 65_535;

const NO_STORE = { headers: { "Cache-Control": "no-store" }, status: 200 } as const;

const isPort = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_PORT && value <= MAX_PORT;

export const hostPreviewHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const verified = await verifyDevicePost(
        context,
        request,
        MAX_PREVIEW_BYTES,
        async (ownerId, post) => await systemRunners(ownerId).runQuery(internal.acp.preview.verifyPreviewPost, post),
    );

    if (verified instanceof Response) {
        return verified;
    }

    const { claimed, deviceId, ownerId } = verified;
    const { connectId, op, places: said, port, previewId, sessionId } = claimed;

    if (typeof sessionId !== "string" || sessionId === "" || sessionId.length > MAX_LENGTH.id || typeof previewId !== "string" || !PREVIEW_ID.test(previewId)) {
        return json({ error: "malformed" }, 400);
    }

    const named = { deviceId, previewId, sessionId };

    switch (op) {
        case "beat":
        case "connect": {
            const isConnect = op === "connect";

            if (isConnect !== (typeof connectId === "string" && PREVIEW_ID.test(connectId))) {
                return json({ error: "malformed" }, 400);
            }

            const places = said === undefined ? undefined : readPlaces(said);

            if (said !== undefined && places === undefined) {
                return json({ error: "malformed" }, 400);
            }

            const config = previewConfig();
            const beat = await inSystemShard(
                context,
                ownerId,
                async (shardContext) =>
                    await shardContext.runMutation(internal.acp.preview.beatShare, {
                        ...named,
                        ...(isConnect && { connectId: connectId as string }),
                        ...(places !== undefined && { places }),
                    }),
            );

            if (beat.outcome === "limited") {
                return json({ error: "rate_limited" }, 429);
            }

            if (beat.outcome === "replayed") {
                return json({ error: "replayed" }, 403);
            }

            if (beat.outcome !== "goes_on" || config === undefined) {
                return Response.json({ continue: false }, NO_STORE);
            }

            return Response.json(
                {
                    continue: true,
                    until: beat.until,
                    ...(isConnect && { ticket: await mintTicket(config.ticketKey, { kind: "tunnel", share: beat.share, subject: deviceId }, Date.now()) }),
                },
                NO_STORE,
            );
        }
        case "share": {
            if (!isPort(port)) {
                return json({ error: "malformed" }, 400);
            }

            const opened = await inSystemShard(
                context,
                ownerId,
                async (shardContext) => await shardContext.runAction(internal.acp.preview.openShare, { ...named, port }),
            );

            switch (opened.outcome) {
                case "limited": {
                    return json({ error: "rate_limited" }, 429);
                }
                case "shared": {
                    const { direct, origin, ticket, tunnel, until } = opened;

                    return Response.json({ direct, origin, ticket, tunnel, until }, NO_STORE);
                }
                default: {
                    return json({ error: opened.reason }, opened.reason === "unavailable" ? 503 : 403);
                }
            }
        }
        case "stop": {
            await inSystemShard(context, ownerId, async (shardContext) => await shardContext.runMutation(internal.acp.preview.closeShare, named));

            return json({ stopped: true }, 200);
        }
        default: {
            return json({ error: "malformed" }, 400);
        }
    }
};
