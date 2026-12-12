/**
 * The shard a thread's work runs on: its OWNER's.
 *
 * For the owner that is their own shard; for a collaborator it is the owner who
 * granted them the thread, read from their `.global()` grant. No grant (or an
 * expired one) and no thread both answer the caller's own shard — where the
 * thread either is, or is not found, exactly as before.
 *
 * The grant is read ON THE CALLER'S OWN shard (a `.global()` table reads the
 * same from any), never on `__root__`: `/chat/chunks` asks this on every poll of
 * every stream, and routing all of them through the one root DO serialized
 * every user's streaming behind each other. Answers are cached per isolate for
 * a short while for the same reason.
 */
import { internal } from "../_generated/internal";

interface QueryRunner {
    runQuery: (reference: typeof internal.agent.sharing.getGrantOwner, args: { threadId: string; userId: string }) => Promise<string | null>;
}

interface ShardAwareContext extends QueryRunner {
    forShard?: (shardKey: string) => QueryRunner;
}

/** How long an answer is reused; a revoked grant is re-checked by the procedure itself. */
const CACHE_TTL_MS = 30_000;
/**
 * How long "no one else's shard" is reused. Short, so a chat shared with the caller a moment ago
 * (a grant, or an organization share) is routed to its owner within seconds, not after 30 s.
 */
const OWN_SHARD_TTL_MS = 5000;
const CACHE_MAX = 5000;
const cache = new Map<string, { expiresAt: number; shardKey: string }>();

export const threadShardFor = async (
    context: ShardAwareContext,
    userId: string,
    threadId: string | null | undefined,
    /** Reads the grant here instead of through `context.forShard`: a route that verified itself passes `systemRunners(userId)`. */
    runner?: QueryRunner,
): Promise<string> => {
    if (!threadId || threadId === "default") {
        return userId;
    }

    const key = `${userId}\n${threadId}`;
    const hit = cache.get(key);

    if (hit !== undefined && hit.expiresAt > Date.now()) {
        return hit.shardKey;
    }

    const reader = runner ?? context.forShard?.(userId) ?? context;
    const shardKey = (await reader.runQuery(internal.agent.sharing.getGrantOwner, { threadId, userId })) ?? userId;

    if (cache.size >= CACHE_MAX) {
        cache.clear();
    }

    cache.set(key, { expiresAt: Date.now() + (shardKey === userId ? OWN_SHARD_TTL_MS : CACHE_TTL_MS), shardKey });

    return shardKey;
};
