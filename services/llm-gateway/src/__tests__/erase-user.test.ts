/// <reference types="node" />

/**
 * Account erasure in bounded pages (`lib/erase-user.ts`), on a real SQLite database: a user with more rows than
 * one call may handle is erased over several calls, another user's data is never touched, a failure in the middle of a page
 * leaves a state the next call finishes, and no table that holds a `user_id` is forgotten.
 */
import type { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import type { AppEnv } from "../env.js";
import { ERASE_OPERATION_LIMIT, ERASED_USER_TABLES, eraseUser } from "../lib/erase-user.js";
import { sqliteTime } from "../lib/sqlite-time.js";
import { scopedEnv } from "./helpers/scoped-token.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CALLS = 20;

type Environment = ReturnType<typeof scopedEnv>;

interface JobOptions {
    /** How long ago the job was created and last touched. */
    ageMs?: number;
    count: number;
    kind: "music" | "video";
    userId: string;
}

/** Inserts jobs with a rendered file, job state and a stashed provider key each, as a user's render history leaves them. */
const addJobs = ({ buckets, cache, db, state }: Environment, { ageMs = 0, count, kind, userId }: JobOptions): string[] => {
    const table = `${kind}_jobs`;
    const insert = db.prepare(
        `INSERT INTO ${table} (id, user_id, model_id, provider, model_api_id, prompt, r2_key, status, created_at, completed_at) VALUES (?, ?, 'm', 'p', 'a', 'x', ?, 'completed', ?, ?)`,
    );
    const at = sqliteTime(Date.now() - ageMs);
    const ids: string[] = [];

    for (let index = 0; index < count; index += 1) {
        const id = `${kind}-${userId}-${index}`;
        const file = `${kind}/${userId}/${id}`;

        insert.run(id, userId, file, at, at);
        buckets[kind].add(file);
        state.setRaw(`${kind}_job:${id}`, "{}");
        cache.setRaw(`${kind}_render_secret:${id}`, "provider-key");
        ids.push(id);
    }

    return ids;
};

const addReplies = ({ cache }: Environment, userId: string, count: number): void => {
    for (let index = 0; index < count; index += 1) {
        cache.setRaw(`idempotency:${userId}:key-${index}`, "{}");
    }
};

const countRows = (db: DatabaseSync, table: string, userId: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(userId) as { n: number }).n;

/** Counts the KV and R2 calls the erase makes, which are what its limit is about. */
const countOperations = (environment: Environment): { calls: () => number; reset: () => void } => {
    let calls = 0;
    const app = environment.env as unknown as AppEnv;
    const count = <Target extends object>(target: Target, method: keyof Target): void => {
        const original = (target[method] as (...args: unknown[]) => unknown).bind(target);

        vi.spyOn(target, method as never).mockImplementation(((...args: unknown[]) => {
            calls += 1;

            return original(...args);
        }) as never);
    };

    count(environment.cache, "delete");
    count(environment.cache, "list");
    count(environment.state, "delete");
    count(app.VIDEO_BUCKET, "delete");
    count(app.MUSIC_BUCKET, "delete");

    return {
        calls: () => calls,
        reset: () => {
            calls = 0;
        },
    };
};

/** Calls the erase until it says it is complete, checking each call stays within its operation limit. */
const eraseFully = async (environment: Environment, userId: string, operations: ReturnType<typeof countOperations>): Promise<number> => {
    const app = environment.env as unknown as AppEnv;

    for (let calls = 1; calls <= MAX_CALLS; calls += 1) {
        operations.reset();

        const result = await eraseUser(app, userId);

        expect(operations.calls()).toBeLessThanOrEqual(ERASE_OPERATION_LIMIT);

        if (result.complete) {
            return calls;
        }
    }

    throw new Error(`the erase was not complete after ${MAX_CALLS} calls`);
};

const leftOf = (environment: Environment, userId: string) => {
    const files = [...environment.buckets.video, ...environment.buckets.music].filter((key) => key.includes(`/${userId}/`));
    const replyKeys = Array.from({ length: 2000 }, (_, index) => `idempotency:${userId}:key-${index}`);

    return {
        files: files.length,
        musicJobs: countRows(environment.db, "music_jobs", userId),
        replies: replyKeys.filter((key) => environment.cache.getRaw(key) !== undefined).length,
        videoJobs: countRows(environment.db, "video_jobs", userId),
    };
};

describe("eraseUser", () => {
    it("erases a user with more jobs and replies than one call may handle over several calls, and leaves no one else's data", async () => {
        const environment = scopedEnv();
        const operations = countOperations(environment);

        addJobs(environment, { count: 300, kind: "video", userId: "user-gone" });
        addJobs(environment, { count: 300, kind: "music", userId: "user-gone" });
        addReplies(environment, "user-gone", 700);
        addJobs(environment, { count: 5, kind: "video", userId: "user-stays" });
        addJobs(environment, { count: 5, kind: "music", userId: "user-stays" });
        addReplies(environment, "user-stays", 5);

        const calls = await eraseFully(environment, "user-gone", operations);

        // 600 jobs at two KV deletes each, and 700 replies, cannot fit in one call's 400 operations.
        expect(calls).toBeGreaterThanOrEqual(4);
        expect(leftOf(environment, "user-gone")).toEqual({ files: 0, musicJobs: 0, replies: 0, videoJobs: 0 });
        expect(leftOf(environment, "user-stays")).toEqual({ files: 10, musicJobs: 5, replies: 5, videoJobs: 5 });
        expect(environment.state.getRaw("video_job:video-user-stays-0")).toBeDefined();
        expect(environment.cache.getRaw("music_render_secret:music-user-stays-4")).toBeDefined();
        expect(environment.state.getRaw("video_job:video-user-gone-299")).toBeUndefined();
    });

    it("makes no KV call for a job older than its entries' TTLs, and still deletes its file and row", async () => {
        const environment = scopedEnv();
        const operations = countOperations(environment);

        addJobs(environment, { ageMs: 3 * DAY_MS, count: 600, kind: "video", userId: "user-gone" });
        operations.reset();

        const kvDeletes = vi.spyOn(environment.state, "delete");
        const secretDeletes = vi.spyOn(environment.cache, "delete");

        const calls = await eraseFully(environment, "user-gone", operations);

        // 600 rows at up to 400 a call, and nothing to do in KV but one list for replies.
        expect(calls).toBe(2);
        expect(kvDeletes).not.toHaveBeenCalled();
        expect(secretDeletes).not.toHaveBeenCalled();
        expect(leftOf(environment, "user-gone")).toMatchObject({ files: 0, videoJobs: 0 });
    });

    it("deletes the user's tokens first, in every call, even when job rows are left for the next one", async () => {
        const environment = scopedEnv();

        environment.db
            .prepare(
                "INSERT INTO api_key_cache (key_hash, user_id, org_id, tier, expires_at, scope, session_id, budget) VALUES ('h', 'user-gone', 'o', 'pro', '2999-01-01 00:00:00', 'host-agent', 's', 100)",
            )
            .run();
        addJobs(environment, { count: 300, kind: "video", userId: "user-gone" });

        const first = await eraseUser(environment.env as unknown as AppEnv, "user-gone");

        expect(first.complete).toBe(false);
        expect(first.deleted.api_key_cache).toBe(1);
        expect(countRows(environment.db, "api_key_cache", "user-gone")).toBe(0);
        expect(countRows(environment.db, "video_jobs", "user-gone")).toBeGreaterThan(0);
    });

    it("leaves a state the next call finishes when a KV delete fails in the middle of a page", async () => {
        const environment = scopedEnv();
        const operations = countOperations(environment);

        addJobs(environment, { count: 50, kind: "video", userId: "user-gone" });
        addReplies(environment, "user-gone", 20);
        vi.spyOn(environment.state, "delete").mockRejectedValueOnce(new Error("kv unavailable"));

        await expect(eraseUser(environment.env as unknown as AppEnv, "user-gone")).rejects.toThrow("kv unavailable");

        // The failed page deleted no job row: what it could not finish is still there to be found.
        expect(countRows(environment.db, "video_jobs", "user-gone")).toBe(50);

        await eraseFully(environment, "user-gone", operations);

        expect(leftOf(environment, "user-gone")).toEqual({ files: 0, musicJobs: 0, replies: 0, videoJobs: 0 });
    });

    it("finds nothing to do for a user with no data, and says it is complete", async () => {
        const environment = scopedEnv();

        expect(await eraseUser(environment.env as unknown as AppEnv, "nobody")).toMatchObject({ complete: true });
    });
});

describe("the tables erasure covers", () => {
    it("include every table in the migrations that holds a user_id", () => {
        const { db } = scopedEnv();
        const withUserId = (
            db
                .prepare(
                    "SELECT m.name AS name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND p.name = 'user_id' ORDER BY m.name",
                )
                .all() as {
                name: string;
            }[]
        ).map((row) => row.name);

        expect(withUserId.length).toBeGreaterThan(0);
        // A table added by a later migration with a user_id must be erased in lib/erase-user.ts.
        expect(withUserId.filter((name) => !ERASED_USER_TABLES.includes(name))).toEqual([]);
    });
});
