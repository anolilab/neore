/**
 * `POST /hosts/service`: how a machine that paired itself by code (`neore-host run`) comes online, takes its calls and answers them. The
 * machine connects out and asks again every few seconds; nothing connects to it.
 *
 * Body `{ payload, signature, inner?: { payload, signature } }`. The payload is a JSON string signed with the device secret under the `service`
 * domain (`lib/signing.ts`), which no other route takes:
 *
 *   { v: 1, kind: "service", deviceId, issuedAt, nonce, inner?, op, ... }
 *
 *   op "sync"      running: [callId]               inner: a signed manifest, when it changed
 *                  -> { calls: [{ callId, envelope, signature, again }], ended: [callId], pollMs, manifestStored?, manifestIssuedAt? }
 *   op "progress"  callId                          inner: the signed progress report    -> { accepted }
 *   op "result"    callId                          inner: the signed result             -> { accepted }
 *   op "release"   callId, reason                  a call the machine will not run      -> { accepted }
 *
 * `inner` in the payload is the inner document's signature, so the two cannot be recombined. The checks run in the order of the other host
 * routes (`acp/http.ts#readDevicePost`), then the signature in a query and everything in one mutation on the owner's shard (`service.ts`). Every
 * authentication failure is the same 401, whether the device is unknown, revoked, of another kind or replayed; it carries the server's time,
 * which tells a machine whose clock is wrong apart from one that is no longer paired without telling a stranger anything.
 */
import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../_generated/internal";
import { deviceAccessRefusal, json, readDevicePost } from "../acp/http";
import { HEADLESS_HOST_SERVICE } from "../env";
import { inSystemShard, systemRunners } from "../lib/http-shard";
import { MAX_RESULT_PAYLOAD_CHARS } from "./functions";
import { isDeviceSignature } from "./lib/signing";

/** A result is the largest document; as a string inside the body its quotes and backslashes are escaped once more. */
const MAX_SERVICE_BYTES = MAX_RESULT_PAYLOAD_CHARS * 2 + 8192;

const unauthorized = (): Response => json({ error: "unauthorized", now: Date.now() }, 401);

/** The document sent beside the request: `undefined` when there is none, `null` when it is not one. */
const innerOf = (value: unknown): { payload: string; signature: string } | null | undefined => {
    if (value === undefined) {
        return undefined;
    }

    const { payload, signature } = (value ?? {}) as { payload?: unknown; signature?: unknown };

    return typeof payload === "string" && payload.length <= MAX_RESULT_PAYLOAD_CHARS && typeof signature === "string" && isDeviceSignature(signature)
        ? { payload, signature }
        : null;
};

export const hostServiceHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    if (!HEADLESS_HOST_SERVICE) {
        return json({ error: "not_available" }, 404);
    }

    const post = await readDevicePost(context, request, MAX_SERVICE_BYTES);

    if (post instanceof Response) {
        return post.status === 401 ? unauthorized() : post;
    }

    const { body, deviceId, ownerId, payload, signature } = post;
    const inner = innerOf(body.inner);

    // Not a signed document, so not one the payload can name: refused like a signature that does not verify.
    if (inner === null) {
        return unauthorized();
    }

    if (!(await systemRunners(ownerId).runQuery(internal.devices.service.verifyServiceRequest, { deviceId, now: Date.now(), payload, signature }))) {
        return unauthorized();
    }

    const refused = await deviceAccessRefusal(ownerId, request);

    if (refused) {
        return refused;
    }

    const result = await inSystemShard(
        context,
        ownerId,
        async (shardContext) =>
            await shardContext.runMutation(internal.devices.service.applyServiceRequest, { deviceId, payload, signature, ...(inner && { inner }) }),
    );

    switch (result.outcome) {
        case "limited": {
            return json({ error: "rate_limited" }, 429);
        }
        case "malformed": {
            return json({ error: "malformed" }, 400);
        }
        case "recorded": {
            return json({ accepted: result.accepted }, 200);
        }
        case "synced": {
            return json(result.answer, 200);
        }
        default: {
            return unauthorized();
        }
    }
};
