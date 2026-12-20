/**
 * Everything the gateway holds for one user, for account erasure (`POST /internal/keys/delete-user`).
 *
 * One call does a bounded amount of work and says whether it finished: it returns `{ complete, deleted }`, and the caller
 * repeats the call until `complete` is true. A call makes at most `ERASE_OPERATION_LIMIT` KV, R2 and D1 calls, so a user with
 * many render jobs or cached replies cannot push one invocation past the Workers limit on calls to other services: 10,000 on
 * the paid plan, which is what the 400 assumes, and 50 on the free plan, which no erase of a real account would fit (Cloudflare's
 * published limits; a D1 `batch` counts as one query). Every call is safe to repeat.
 *
 * In each call, in order:
 *  1. The rows that carry the user's id go in one D1 batch, tokens first, so the user's keys stop working at once and
 *     cannot start new jobs while the rest is erased. It is cheap when the rows are already gone.
 *  2. A page of the user's video jobs, then of their music jobs, oldest first: the rendered file in R2, the job state in
 *     `RATE_LIMIT_KV` and the stashed provider key in `CACHE_KV` (each only while its TTL could still be holding it), then the
 *     rows. A job's row goes last, after what its row names, so a call that fails midway leaves the job for the next one.
 *  3. With what is left of the budget, a page of the user's cached idempotent replies in `CACHE_KV`.
 *
 * Not reached, on purpose: `provider_health`, `canary_weights` and the prompt cache hold no user id, and the realtime
 * session markers and rate-limit counters in `RATE_LIMIT_KV` hold a timestamp or a count and expire within minutes.
 * A render queue message already in flight finds no job row and writes nothing; a render that had already stored its
 * file when the rows went leaves that one object behind. A KV list can lag a delete, so `complete` can stay false for one
 * more call than the data needs.
 */
import type { AppEnv } from "../env.js";
import { idempotencyKeyPrefix } from "../middleware/idempotency.js";
import {
    JOB_STATE_TTL_SECONDS,
    MUSIC_RENDER_SECRET_TTL_SECONDS,
    musicJobKvKey,
    musicRenderSecretKvKey,
    VIDEO_RENDER_SECRET_TTL_SECONDS,
    videoJobKvKey,
    videoRenderSecretKvKey,
} from "./job-kv-keys.js";

/**
 * The KV, R2 and D1 calls one erase call may make: far under the paid plan's per-invocation limit on calls to other
 * services, so the rest of the request (auth, the route's own work) never matters.
 */
export const ERASE_OPERATION_LIMIT = 400;

/** KV `list` returns at most this many keys. */
const KV_LIST_LIMIT = 1000;

/** R2 `delete` takes at most this many keys. */
const R2_DELETE_LIMIT = 1000;

/** Slack on a KV entry's TTL before it is taken to be gone: clocks, and a write just before the row's last timestamp. */
const TTL_MARGIN_MS = 60 * 60 * 1000;

/** The tables deleted by one batch, each by its own `user_id` or a key it holds, in the order they run. The name labels the count. */
const USER_TABLE_DELETES: ReadonlyArray<readonly [name: string, sql: string]> = [
    ["key_reservations", "DELETE FROM key_reservations WHERE key_hash IN (SELECT key_hash FROM api_key_cache WHERE user_id = ?1)"],
    ["api_key_cache", "DELETE FROM api_key_cache WHERE user_id = ?1"],
    ["api_keys", "DELETE FROM api_keys WHERE user_id = ?1"],
    ["usage_log", "DELETE FROM usage_log WHERE user_id = ?1"],
    ["usage_daily", "DELETE FROM usage_daily WHERE user_id = ?1"],
    // A deferred charge keeps its user in its JSON payload.
    ["usage_pending", "DELETE FROM usage_pending WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.userId') END = ?1"],
    ["webhooks", "DELETE FROM webhooks WHERE user_id = ?1"],
    ["notification_rules", "DELETE FROM notification_rules WHERE user_id = ?1"],
];

interface JobKind {
    bucket: (env: AppEnv) => R2Bucket;
    secretKey: (jobId: string) => string;
    secretTtlSeconds: number;
    stateKey: (jobId: string) => string;
    table: "music_jobs" | "video_jobs";
}

const JOB_KINDS: ReadonlyArray<JobKind> = [
    {
        bucket: (env) => env.VIDEO_BUCKET,
        secretKey: videoRenderSecretKvKey,
        secretTtlSeconds: VIDEO_RENDER_SECRET_TTL_SECONDS,
        stateKey: videoJobKvKey,
        table: "video_jobs",
    },
    {
        bucket: (env) => env.MUSIC_BUCKET,
        secretKey: musicRenderSecretKvKey,
        secretTtlSeconds: MUSIC_RENDER_SECRET_TTL_SECONDS,
        stateKey: musicJobKvKey,
        table: "music_jobs",
    },
];

/** Every table that holds a `user_id` and is erased: the ones the batch deletes, and the job tables paged separately. */
export const ERASED_USER_TABLES: ReadonlyArray<string> = [...USER_TABLE_DELETES.map(([name]) => name), ...JOB_KINDS.map((kind) => kind.table)];

interface JobRow {
    created_at: string;
    id: string;
    r2_key: string | null;
    touched_at: string;
}

export interface EraseResult {
    /** Whether nothing is left to erase. When false, call again. */
    complete: boolean;
    /** Rows deleted by this call, by table. */
    deleted: Record<string, number>;
}

/** The epoch ms of a `datetime('now')` text, or `undefined` when it is not one. */
const parseSqliteTime = (value: string): number | undefined => {
    const time = Date.parse(`${value.replace(" ", "T")}Z`);

    return Number.isNaN(time) ? undefined : time;
};

/** Whether a KV entry written at `writtenAt` with `ttlSeconds` could still exist at `now`. A time that cannot be read counts as still live. */
const isLive = (writtenAt: string, ttlSeconds: number, now: number): boolean => {
    const written = parseSqliteTime(writtenAt);

    return written === undefined || now - written < ttlSeconds * 1000 + TTL_MARGIN_MS;
};

const kvKeysOf = (kind: JobKind, job: JobRow, now: number): { cache: string[]; state: string[] } => {
    return {
        cache: isLive(job.created_at, kind.secretTtlSeconds, now) ? [kind.secretKey(job.id)] : [],
        state: isLive(job.touched_at, JOB_STATE_TTL_SECONDS, now) ? [kind.stateKey(job.id)] : [],
    };
};

export const eraseUser = async (env: AppEnv, userId: string, now = Date.now()): Promise<EraseResult> => {
    const { CACHE_KV: cache, RATE_LIMIT_KV: state, USAGE_DB: database } = env;
    let operations = 0;
    let isComplete = true;
    const deleted: Record<string, number> = {};
    const remaining = (): number => ERASE_OPERATION_LIMIT - operations;

    // 1. Tokens and everything keyed to the user's id, first and every time.
    const batch = await database.batch(USER_TABLE_DELETES.map(([, sql]) => database.prepare(sql).bind(userId)));

    operations += 1;

    for (const [index, [name]] of USER_TABLE_DELETES.entries()) {
        deleted[name] = batch[index]?.meta?.changes ?? 0;
    }

    // 2. A page of each kind of job: at most `ERASE_OPERATION_LIMIT` rows are read, and as many as the budget allows are taken.
    for (const kind of JOB_KINDS) {
        deleted[kind.table] = 0;

        // The page's own calls: the select, the R2 delete and the row delete.
        const reserved = 3;

        if (remaining() <= reserved) {
            isComplete = false;

            continue;
        }

        const { results } = await database
            .prepare(
                `SELECT id, r2_key, created_at, MAX(created_at, COALESCE(completed_at, created_at)) AS touched_at FROM ${kind.table} WHERE user_id = ?1 ORDER BY created_at, id LIMIT ?2`,
            )
            .bind(userId, ERASE_OPERATION_LIMIT)
            .all<JobRow>();

        operations += 1;

        const page: JobRow[] = [];
        const cacheKeys: string[] = [];
        const stateKeys: string[] = [];
        let spend = reserved - 1;

        for (const job of results) {
            const { cache: cacheOfJob, state: stateOfJob } = kvKeysOf(kind, job, now);
            const cost = cacheOfJob.length + stateOfJob.length;

            if (operations + spend + cost > ERASE_OPERATION_LIMIT) {
                break;
            }

            spend += cost;
            page.push(job);
            cacheKeys.push(...cacheOfJob);
            stateKeys.push(...stateOfJob);
        }

        // A full read may have left rows behind; so may a budget that ran out first.
        if (page.length < results.length || results.length === ERASE_OPERATION_LIMIT) {
            isComplete = false;
        }

        if (page.length === 0) {
            continue;
        }

        // What a job's row names goes before the row, so a call that fails here leaves the job to be found again.
        const objectKeys = page.flatMap((job) => (job.r2_key === null ? [] : [job.r2_key]));

        for (let start = 0; start < objectKeys.length; start += R2_DELETE_LIMIT) {
            await kind.bucket(env).delete(objectKeys.slice(start, start + R2_DELETE_LIMIT));
            operations += 1;
        }

        await Promise.all([...cacheKeys.map(async (key) => cache.delete(key)), ...stateKeys.map(async (key) => state.delete(key))]);
        operations += cacheKeys.length + stateKeys.length;

        const rows = await database
            .prepare(`DELETE FROM ${kind.table} WHERE user_id = ?1 AND id IN (SELECT value FROM json_each(?2))`)
            .bind(userId, JSON.stringify(page.map((job) => job.id)))
            .run();

        operations += 1;
        deleted[kind.table] = rows.meta?.changes ?? 0;
    }

    // 3. Cached replies, with what is left of the budget: one call to list, one per key to delete.
    if (remaining() < 2) {
        isComplete = false;
    } else {
        const page = await cache.list({ limit: Math.min(KV_LIST_LIMIT, remaining() - 1), prefix: idempotencyKeyPrefix(userId) });

        operations += 1;

        await Promise.all(page.keys.map(async (entry) => cache.delete(entry.name)));
        operations += page.keys.length;

        if (!page.list_complete) {
            isComplete = false;
        }
    }

    return { complete: isComplete, deleted };
};
