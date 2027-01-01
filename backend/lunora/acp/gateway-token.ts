/**
 * Gateway tokens for host sessions (the first-party host agent's gateway route): the mint, its confirmation, the revoke job, the revoke a
 * session end asks for, and the shard sweep that queues an unacknowledged revoke again. The signed routes that call them are in
 * `acp/gateway-token-http.ts`; the ledger rules are in `acp/lib/gateway-token.ts`; revoking when a member stops being eligible is
 * `acp/gateway-token-eligibility.ts`; the gateway's side of account erasure is `gdpr/gateway-erasure.ts`.
 *
 * The mint is four steps, because a gateway call cannot run inside a mutation and a token must never be given without a ledger row that holds
 * its budget: (1) `prepareHostGatewayMint` (a mutation) rate-limits, judges every deny check, claims the request's nonce, revokes the session's
 * earlier tokens in the ledger and names the member's held tokens; (2) the action has the gateway refuse those earlier tokens, so a re-mint is not
 * kept waiting for a token nobody holds, then reads what each held token has spent; (3) `recordHostGatewayMint` (a mutation) judges again, works
 * out what the balance leaves from those numbers and the ledger, and writes a `pending` row; (4) the gateway stores the token's hash and
 * `confirmHostGatewayMint` makes the row `active`, or finds it revoked meanwhile, gives nothing and queues the gateway's refusal of the hash it
 * now holds. The raw token never reaches any of these functions: the route makes it and passes the hash.
 *
 * **Racing mints** serialise in the recording mutation (one shard, one transaction at a time), which reads the held rows itself and uses the gateway's
 * numbers only for a row the action read: a row a rival wrote after that read has no numbers and holds its whole budget. A number read earlier
 * stays safe because the formula that treats a token as dead is used only when the read itself proved it dead (`holdOf`'s `readAt`): after that,
 * settled spend only grows and a live token's future cost is bounded by its budget.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { creditsLeftOf } from "../auth/lib/gateway-credits";
import { getUserEffectiveSettings } from "../auth/lib/settings-resolver";
import { DEVICE_SIGNATURE_WINDOW_MS } from "../devices/lib/constants";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { claimOnce } from "../lib/claim-once";
import { checkRateLimit } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { isAccountClosed } from "../organization-security/access-rows";
import {
    budgetFor,
    HOST_TOKEN_SCOPE,
    HOST_TOKEN_TTL_MS,
    heldTokensOf,
    holdOf,
    MAX_HELD_TOKENS_PER_USER,
    oweGatewayRevoke,
    PENDING_MINT_MS,
    pruneLedger,
    redriveOwedRevokes,
    revokeAll,
    revokeTokensOfSession,
    settleGatewayRevoke,
    SETTLE_WINDOW_MS,
    type SpendRead,
} from "./lib/gateway-token";
import { readGatewaySpend, refuseAtGateway, storeAtGateway } from "./lib/gateway-token-client";
import { hostOrganizationRefusalCode } from "./lib/organization-cap";

/** The scope of the mint nonces `claimOnce` remembers, and how long: past the window in which the signed request would still be fresh (either side of now), as the upload route's. */
const MINT_NONCE_SCOPE = "gateway-mint";
const MINT_NONCE_TTL_MS = 2 * DEVICE_SIGNATURE_WINDOW_MS + 60_000;

const vRefusal = v.union(
    v.literal("account_closed"),
    v.literal("ended"),
    v.literal("erasing"),
    v.literal("no_budget"),
    v.literal("no_credit"),
    v.literal("no_organization"),
    v.literal("organization_cap"),
    v.literal("replayed"),
    v.literal("too_many"),
    v.literal("unknown_session"),
);

const vRecorded = v.union(
    v.object({
        budget: v.number(),
        expiresAt: v.number(),
        organizationId: v.string(),
        outcome: v.literal("recorded"),
        tier: v.union(v.literal("free"), v.literal("pro"), v.literal("enterprise")),
        tokenId: v.id("acpGatewayTokens"),
        userId: v.string(),
    }),
    v.object({ outcome: v.literal("refused"), reason: vRefusal }),
    v.object({ outcome: v.literal("limited") }),
);

type Refusal = Infer<typeof vRefusal>;

const refused = (reason: Refusal): { outcome: "refused"; reason: Refusal } => {
    return { outcome: "refused", reason };
};

const vReady = v.object({
    // The keys of the member's held tokens in this organization: every row the member may hold, which the action reads a batch at a time.
    hashes: v.array(v.string()),
    outcome: v.literal("ready"),
    // The session's own earlier tokens, revoked in the ledger by the same transaction: the action has the gateway refuse them before it reads.
    sessionHashes: v.array(v.string()),
});

const vSpendRow = v.object({ isActive: v.boolean(), keyHash: v.string(), openReservations: v.number(), settledSpend: v.number() });

/**
 * Every deny check of the mint, from server data, on the owner's shard. The caller has verified the device's signature; the session is the row THIS
 * device reported (`by_deviceId_hostSessionId`), never a thread the request names, and the organization is the thread's OWN (`organizationId` only: a
 * temporary chat's `capOrganizationId` is not one, and a thread with none is personal), never one the request names. A session the backend does not
 * know (a prompt typed on the computer opens its row after the agent started), a personal thread, a member with no credit record, an account being
 * erased, a suspended or closed one, and an organization that does not allow agents on a computer get no token.
 */
const judgeMint = async (ctx: MutationCtx, args: { deviceId: string; folderId: string; sessionId: string }) => {
    const deviceId = ctx.db.normalizeId("devices", args.deviceId);
    const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId } }) : null;
    const session = device?.encryptedSecret ? await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId: args.sessionId } }) : null;

    if (!device || !session || session.userId !== device.userId || session.folderId !== args.folderId) {
        return refused("unknown_session");
    }

    if (session.status === "ended") {
        return refused("ended");
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId } });

    if (!thread || thread.userId !== device.userId || thread.runner !== "host") {
        return refused("unknown_session");
    }

    // `||`, not `??`: a project moved out of an organization keeps `organizationId: ""`.
    const organizationId = thread.organizationId || "";

    if (organizationId === "") {
        return refused("no_organization");
    }

    const { userId } = device;

    if (await isAccountDeletionUnderway(ctx, userId)) {
        return refused("erasing");
    }

    // The door's own answer about the account may be a few seconds old (`access-reader.ts`): a token given on it could follow a suspension's revoke.
    if (await isAccountClosed(ctx, userId)) {
        return refused("account_closed");
    }

    if ((await hostOrganizationRefusalCode(ctx, organizationId, userId)) !== null) {
        return refused("organization_cap");
    }

    const credits = await ctx.db.memberCredits.findFirst({ where: { organizationId, userId } });

    // No record is not charged (`applyGatewayDeduction`), so the gateway would meter a call it could never bill.
    if (!credits) {
        return refused("no_credit");
    }

    return { credits, device, organizationId, thread, userId };
};

/**
 * Step 1 of the mint: the per-device limit (once per mint), every deny check, and the request's nonce, claimed just before anything reaches the
 * gateway, so a replay of the signed request cannot have the gateway refuse a live token. A request that fails a deny check keeps its nonce; one that
 * passes them has used it, whatever the budget turns out to be. The session's earlier tokens are revoked here, with the claim: a mint the balance
 * then refuses has still had them refused at the gateway, and the ledger says so (and a queued job tells the gateway if the action could not).
 */
export const prepareHostGatewayMint = internalMutation
    .input({
        deviceId: v.string().max(MAX_LENGTH.id),
        folderId: v.string().max(MAX_LENGTH.id),
        mintId: v.string().max(MAX_LENGTH.id),
        sessionId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.union(vReady, v.object({ outcome: v.literal("refused"), reason: vRefusal }), v.object({ outcome: v.literal("limited") })))
    .mutation(async ({ args, ctx }) => {
        // Keyed by the VERIFIED device, so a forged request cannot spend a victim's budget.
        const limited = await checkRateLimit(ctx, "hosts/gateway-token", { key: args.deviceId });

        if (!limited.ok) {
            return { outcome: "limited" as const };
        }

        const judged = await judgeMint(ctx, args);

        if ("outcome" in judged) {
            return judged;
        }

        if (!(await claimOnce(ctx, MINT_NONCE_SCOPE, `${judged.userId}:${args.mintId}`, MINT_NONCE_TTL_MS, judged.userId))) {
            return refused("replayed");
        }

        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        const held = await heldTokensOf(ctx, judged.userId, judged.organizationId, Date.now());

        if (held.length > MAX_HELD_TOKENS_PER_USER) {
            return refused("too_many");
        }

        const session = { deviceId: judged.device._id, hostSessionId: args.sessionId, userId: judged.userId };
        const earlier = held.filter((row) => row.state === "active" && row.deviceId === session.deviceId && row.hostSessionId === session.hostSessionId);

        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        await revokeTokensOfSession(ctx, session, Date.now());

        return { hashes: held.map((row) => row.keyHash), outcome: "ready" as const, sessionHashes: earlier.map((row) => row.keyHash) };
    });

/**
 * Step 3 of the mint: judges again (the world may have changed since step 1), works out the budget, and records a `pending` row. Each held row of
 * the member in this organization holds what `holdOf` says from the gateway's numbers the action read for it (`readAt` is when its reading began), or
 * its whole budget without them; the balance minus those holds, up to the per-session ceiling, is the budget. Live rows of the session that a rival
 * wrote since step 1 are revoked in this transaction. Everything the nonce and the rate limit guarded was settled in step 1.
 */
export const recordHostGatewayMint = internalMutation
    .input({
        deviceId: v.string().max(MAX_LENGTH.id),
        folderId: v.string().max(MAX_LENGTH.id),
        keyHash: v.string().max(64),
        readAt: v.number(),
        sessionId: v.string().max(MAX_LENGTH.id),
        spend: v.array(vSpendRow).check((rows) => rows.length <= MAX_HELD_TOKENS_PER_USER, { message: "Too many rows" }),
    })
    .output(vRecorded)
    .mutation(async ({ args, ctx }) => {
        const judged = await judgeMint(ctx, args);

        if ("outcome" in judged) {
            return judged;
        }

        const { credits, device, organizationId, thread, userId } = judged;
        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        const now = Date.now();
        const settings = await getUserEffectiveSettings(ctx, userId, organizationId);
        const held = await heldTokensOf(ctx, userId, organizationId, now);

        if (held.length > MAX_HELD_TOKENS_PER_USER) {
            return refused("too_many");
        }

        const read = new Map<string, SpendRead>(args.spend.map((spend) => [spend.keyHash, { status: "known" as const, ...spend }]));
        // Every budget still held in THIS organization counts, the session's own earlier tokens too: what each holds is `holdOf`. A reading that began
        // after this moment is not believed.
        const readAt = Math.min(args.readAt, now);
        const budget = budgetFor(
            creditsLeftOf(settings.credits, credits.usedCredits),
            held.reduce((sum, row) => sum + holdOf(row, read.get(row.keyHash), now, readAt), 0),
        );

        if (budget <= 0) {
            return refused("no_budget");
        }

        // Before the insert: the new row is this session's too, and must not be revoked with the earlier ones.
        await revokeTokensOfSession(ctx, { deviceId: device._id, hostSessionId: args.sessionId, userId }, now);

        const expiresAt = now + HOST_TOKEN_TTL_MS;
        const tokenId = await ctx.db.insert("acpGatewayTokens", {
            budget,
            createdAt: now,
            deviceId: device._id,
            expiresAt,
            heldUntil: now + PENDING_MINT_MS,
            hostSessionId: args.sessionId,
            keyHash: args.keyHash,
            organizationId,
            state: "pending",
            threadId: thread._id,
            userId,
        });

        await pruneLedger(ctx, userId, now);

        return { budget, expiresAt, organizationId, outcome: "recorded" as const, tier: settings.tier, tokenId, userId };
    });

/**
 * Step 4: the gateway stored the hash. A row revoked in between (the session ended while the issuer ran) stays revoked and the caller gives
 * nothing; the revoke that did it may have reached the gateway before the row existed there and been marked told, so the gateway is owed the
 * refusal again now that the token is stored, and it is queued by the hash.
 */
export const confirmHostGatewayMint = internalMutation
    .input({ tokenId: v.id("acpGatewayTokens") })
    .output(v.object({ outcome: v.union(v.literal("active"), v.literal("revoked")) }))
    .mutation(async ({ args, ctx }) => {
        const row = await ctx.db.acpGatewayTokens.findFirst({ where: { _id: args.tokenId } });

        if (row?.state !== "pending") {
            if (row) {
                // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
                await oweGatewayRevoke(ctx, [row], Date.now());
            }

            return { outcome: "revoked" as const };
        }

        // The settle window starts when the token can no longer be used: its expiry.
        await ctx.db.patch("acpGatewayTokens", row._id, { heldUntil: row.expiresAt + SETTLE_WINDOW_MS, state: "active" });

        return { outcome: "active" as const };
    });

/** The issuer failed or its answer was lost: nobody was given the token, so the row stops holding budget at once, and the gateway is told to refuse the hash in case it did store it. */
export const abandonHostGatewayMint = internalMutation
    .input({ tokenId: v.id("acpGatewayTokens") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await ctx.db.acpGatewayTokens.findFirst({ where: { _id: args.tokenId } });

        if (row) {
            // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
            await revokeAll(ctx, [row], Date.now());
        }

        return null;
    });

const vMinted = v.union(
    v.object({ budget: v.number(), expiresAt: v.number(), outcome: v.literal("minted") }),
    v.object({ outcome: v.literal("refused"), reason: vRefusal }),
    v.object({ outcome: v.literal("limited") }),
    v.object({ outcome: v.literal("failed") }),
);

/**
 * The mint. Takes the token's HASH (the route holds the token and hands it to the device only when this answers `minted`), so no
 * mutation result, queued job or log of this function can carry a credential.
 */
export const mintHostGatewayToken = internalAction
    .input({
        deviceId: v.string().max(MAX_LENGTH.id),
        folderId: v.string().max(MAX_LENGTH.id),
        keyHash: v.string().max(64),
        mintId: v.string().max(MAX_LENGTH.id),
        sessionId: v.string().max(MAX_LENGTH.id),
    })
    .output(vMinted)
    .action(async ({ args, ctx }) => {
        const prepared = await ctx.runMutation(internal.acp.gateway_token.prepareHostGatewayMint, {
            deviceId: args.deviceId,
            folderId: args.folderId,
            mintId: args.mintId,
            sessionId: args.sessionId,
        });

        if (prepared.outcome !== "ready") {
            return prepared;
        }

        // Stamped before the gateway is asked anything: a token the reading finds dead was dead from here on, and one it finds alive may have started calls since.
        const readAt = Date.now();

        // The session's earlier tokens, revoked in the ledger by step 1: the desktop that held them is gone, so the gateway refuses them before their numbers are read.
        for (const keyHash of prepared.sessionHashes) {
            try {
                await refuseAtGateway(ctx, keyHash);
            } catch {
                // Not acknowledged: the queued revoke job tells the gateway, and until then the read says the token can still be spent.
            }
        }

        const recorded = await ctx.runMutation(internal.acp.gateway_token.recordHostGatewayMint, {
            deviceId: args.deviceId,
            folderId: args.folderId,
            keyHash: args.keyHash,
            readAt,
            sessionId: args.sessionId,
            spend: await readGatewaySpend(ctx, prepared.hashes),
        });

        if (recorded.outcome !== "recorded") {
            return recorded;
        }

        const stored = await storeAtGateway(ctx, {
            budget: recorded.budget,
            expiresAtMs: recorded.expiresAt,
            keyHash: args.keyHash,
            orgId: recorded.organizationId,
            scope: HOST_TOKEN_SCOPE,
            tier: recorded.tier,
            // The token's id in the ledger: the gateway's usage report hands it back, so the backend tallies what each token has spent.
            tokenRef: recorded.tokenId,
            userId: recorded.userId,
        });

        if (!stored) {
            await ctx.runMutation(internal.acp.gateway_token.abandonHostGatewayMint, { tokenId: recorded.tokenId });

            return { outcome: "failed" as const };
        }

        const confirmed = await ctx.runMutation(internal.acp.gateway_token.confirmHostGatewayMint, { tokenId: recorded.tokenId });

        // Revoked while the issuer ran: nothing is given, and the confirmation queued the refusal of the hash.
        if (confirmed.outcome === "revoked") {
            return refused("ended");
        }

        return { budget: recorded.budget, expiresAt: recorded.expiresAt, outcome: "minted" as const };
    });

/** The revoke job's read: the hash the gateway is still owed a revoke for, or null when nothing is owed (the row is gone, live, or already told). */
export const gatewayRevokeOwed = internalQuery
    .input({ tokenId: v.id("acpGatewayTokens") })
    .output(v.union(v.null(), v.object({ keyHash: v.string() })))
    .query(async ({ args, ctx }) => {
        const row = await ctx.db.acpGatewayTokens.findFirst({ where: { _id: args.tokenId } });

        return row?.state === "revoked" && row.revokePendingSince !== undefined ? { keyHash: row.keyHash } : null;
    });

/** The gateway acknowledged the refusal: the row is no longer owed one, and its budget counts for the settle window more. */
export const markGatewayRevoked = internalMutation
    .input({ tokenId: v.id("acpGatewayTokens") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await ctx.db.acpGatewayTokens.findFirst({ where: { _id: args.tokenId } });

        if (row) {
            // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
            await settleGatewayRevoke(ctx, row, Date.now());
        }

        return null;
    });

/**
 * A queue job: tells the gateway to refuse one token, by its hash (a token's hash names that token alone: a later token of the same session is
 * not touched). It throws when the gateway does not answer 2xx, so the queue retries it; running it again is harmless. The queue gives up after
 * three deliveries; `sweepGatewayRevokes` queues the job again for a row still owed.
 */
export const revokeGatewayToken = internalAction
    .input({ tokenId: v.id("acpGatewayTokens") })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const owed = await ctx.runQuery(internal.acp.gateway_token.gatewayRevokeOwed, args);

        if (owed === null) {
            return null;
        }

        if (!(await refuseAtGateway(ctx, owed.keyHash))) {
            throw new Error("The gateway refused a token revoke");
        }

        await ctx.runMutation(internal.acp.gateway_token.markGatewayRevoked, args);

        return null;
    });

/**
 * The session ended on the computer (the desktop's revoke route): every token of this device's session is revoked. Resolved from the
 * verified device, so a computer revokes only what it could have been given; a session with none answers 0.
 */
export const revokeHostGatewaySession = internalMutation
    .input({ deviceId: v.string().max(MAX_LENGTH.id), sessionId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ revoked: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const deviceId = ctx.db.normalizeId("devices", args.deviceId);
        const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId } }) : null;

        if (!device?.encryptedSecret) {
            return { revoked: 0 };
        }

        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        return { revoked: await revokeTokensOfSession(ctx, { deviceId: device._id, hostSessionId: args.sessionId, userId: device.userId }, Date.now()) };
    });

/**
 * The shard sweep (`lib/shard-housekeeping.ts`): queues the gateway's refusal again for each revoked token the gateway has not acknowledged
 * and that has not expired. Runs on the shard's tick, which each revoke arms, an idle shard's too, and with the housekeeping.
 */
export const sweepGatewayRevokes = internalMutation
    .input({})
    .output(v.object({ nextWakeAt: v.optional(v.number()), queued: v.number() }))
    .mutation(async ({ ctx }) => await redriveOwedRevokes(ctx, ctx.now));
