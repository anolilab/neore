/**
 * The mint's calls to the gateway's binding-only `/internal/keys*` routes (`services/llm-gateway/src/routes/internal/keys.ts`), for an action: the
 * refusal of a token by its hash, the read of what held tokens have spent, and the storing of a new token's hash. A gateway call cannot run in a
 * mutation, so the ledger's mutations (`acp/gateway-token.ts`) never make one. Every answer's body is read or cancelled.
 */
import { MAX_SPEND_HASHES, parseGatewayTokenSpend } from "@neore/ai/gateway";

import { discardBody, postToGateway } from "../../lib/gateway-internal";
import type { SpendRead } from "./gateway-token";
import { gatewayTokenLogger } from "./gateway-token";

type GatewayContext = Parameters<typeof postToGateway>[0];

/** What a token is issued with (the gateway's `issueSchema`). `tokenRef` is the gateway's name for the ledger row's id: its usage reports hand it back. */
interface IssuedToken {
    budget: number;
    expiresAtMs: number;
    keyHash: string;
    orgId: string;
    scope: string;
    tier: string;
    tokenRef: string;
    userId: string;
}

/** Whether the gateway answered 2xx to the refusal of the token with this hash; a gateway that cannot be reached throws. Running it again is harmless. */
export const refuseAtGateway = async (ctx: GatewayContext, keyHash: string): Promise<boolean> => {
    const response = await postToGateway(ctx, "/internal/keys/revoke", { keyHash });
    const { ok } = response;

    await discardBody(response);

    return ok;
};

/** Whether the gateway stored the token's hash (a 201). Any other answer, and a gateway that cannot be reached, is "no": the caller abandons the row. */
export const storeAtGateway = async (ctx: GatewayContext, token: IssuedToken): Promise<boolean> => {
    try {
        const response = await postToGateway(ctx, "/internal/keys", token);
        const stored = response.status === 201;

        await discardBody(response);

        return stored;
    } catch {
        return false;
    }
};

/**
 * What the gateway says of each named token, in batches of its limit (`POST /internal/keys/spend`), as one entry per token it knows. A batch that
 * fails, an answer that is not the shared shape, and a hash the gateway does not know give no entry, and a token with none holds its whole budget
 * (`holdOf`): never less for want of a number. A failed batch is logged (counts only: the hashes are not secrets, and no token exists here).
 */
export const readGatewaySpend = async (ctx: GatewayContext, hashes: string[]): Promise<SpendRead[]> => {
    const read: SpendRead[] = [];

    for (let start = 0; start < hashes.length; start += MAX_SPEND_HASHES) {
        const batch = hashes.slice(start, start + MAX_SPEND_HASHES);

        try {
            const response = await postToGateway(ctx, "/internal/keys/spend", { keyHashes: batch });

            if (!response.ok) {
                gatewayTokenLogger.warn("A gateway spend read failed; its tokens hold their whole budget", { status: response.status, tokens: batch.length });
                await discardBody(response);
                continue;
            }

            const body = (await response.json()) as { tokens?: Record<string, unknown> } | null;

            for (const keyHash of batch) {
                const spend = parseGatewayTokenSpend(body?.tokens?.[keyHash]);

                if (spend?.status === "known") {
                    read.push({ ...spend, keyHash });
                }
            }
        } catch (error) {
            gatewayTokenLogger.warn("A gateway spend read failed; its tokens hold their whole budget", { error, tokens: batch.length });
        }
    }

    return read;
};
