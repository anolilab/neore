/**
 * The two signed routes a paired computer uses for a host session's gateway token (the first-party host agent's gateway route):
 *
 * - `POST /hosts/gateway-token` asks for one: `{ payload, signature }`, the payload signed under the `turn` domain like a fork-hold
 *   question: `{ v: 1, kind: "turn", check: "gateway_mint", deviceId, issuedAt, sessionId, folderId, mintId }`. `mintId` is a nonce the
 *   backend claims once. Answered `{ token, budget, expiresAt }` with `Cache-Control: no-store`: the one place the token exists
 *   outside the computer's memory, and it is never in a mutation result, a queued job, a signed device call or a log.
 * - `POST /hosts/gateway-token/revoke` gives the session's tokens back when it ends: `check: "gateway_revoke"`, `sessionId`.
 *
 * The signed-request checks are `verifyDevicePost` (`acp/http.ts`), the ingest's; then the per-device limit and the owner comparisons inside
 * `acp/gateway-token.ts`. Neither route records the device's first signed use (`recordFirstSignedUse`): a session row exists only after an
 * `acp_start` call, which is made only for a device that is already online, so the device has signed in before it can ask.
 */
import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../_generated/internal";
import { inSystemShard } from "../lib/http-shard";
import { MAX_LENGTH } from "../lib/validators";
import { json, verifyDevicePost } from "./http";
import { newGatewayToken } from "./lib/gateway-token";

/** A request is a few ids and a timestamp. */
const MAX_GATEWAY_TOKEN_BYTES = 4096;

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** A non-empty string no longer than an id, or null. */
const idField = (value: unknown): string | null => (typeof value === "string" && value.length > 0 && value.length <= MAX_LENGTH.id ? value : null);

export const hostGatewayMintHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const verified = await verifyDevicePost(context, request, MAX_GATEWAY_TOKEN_BYTES);

    if (verified instanceof Response) {
        return verified;
    }

    const { claimed, deviceId, ownerId } = verified;
    const folderId = idField(claimed.folderId);
    const mintId = idField(claimed.mintId);
    const sessionId = idField(claimed.sessionId);

    if (claimed.check !== "gateway_mint" || folderId === null || mintId === null || sessionId === null) {
        return json({ error: "malformed" }, 400);
    }

    // Made here and only its hash goes further: no mutation result, queued job or log below ever holds it.
    const { keyHash, token } = await newGatewayToken();
    const result = await inSystemShard(
        context,
        ownerId,
        async (shardContext) =>
            await shardContext.runAction(internal.acp.gateway_token.mintHostGatewayToken, { deviceId, folderId, keyHash, mintId, sessionId }),
    );

    switch (result.outcome) {
        case "failed": {
            return json({ error: "gateway_unavailable" }, 502);
        }
        case "limited": {
            return json({ error: "rate_limited" }, 429);
        }
        case "minted": {
            return Response.json({ budget: result.budget, expiresAt: result.expiresAt, token }, { headers: NO_STORE, status: 200 });
        }
        default: {
            return json({ error: result.reason }, 403);
        }
    }
};

export const hostGatewayRevokeHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const verified = await verifyDevicePost(context, request, MAX_GATEWAY_TOKEN_BYTES);

    if (verified instanceof Response) {
        return verified;
    }

    const { claimed, deviceId, ownerId } = verified;
    const sessionId = idField(claimed.sessionId);

    if (claimed.check !== "gateway_revoke" || sessionId === null) {
        return json({ error: "malformed" }, 400);
    }

    const answer = await inSystemShard(
        context,
        ownerId,
        async (shardContext) => await shardContext.runMutation(internal.acp.gateway_token.revokeHostGatewaySession, { deviceId, sessionId }),
    );

    return json({ revoked: answer.revoked }, 200);
};
