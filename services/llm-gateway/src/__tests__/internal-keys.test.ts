/// <reference types="node" />

/**
 * The token issuer, revoker and erasure routes (`routes/internal/keys.ts`) and the sweeper in the scheduled handler,
 * on a real SQLite database. The routes answer only a request that came through the `InternalApi` entrypoint.
 */
import type { DatabaseSync } from "node:sqlite";

import { MAX_SPEND_HASHES, parseGatewayErasePage } from "@neore/ai/gateway";
import { describe, expect, it } from "vitest";

import type { AppEnv } from "../env.js";
import gateway, { app } from "../index.js";
import { RESERVATION_TTL_MS, reserveBudget } from "../usage/key-budget.js";
import { bindingEnv } from "./helpers/internal.js";
import { computeKeyHash, createMockCtx } from "./helpers/mock-env.js";
import { chatRequest, holds, insertKey, jsonOf, keyRow, scopedEnv, statusOf } from "./helpers/scoped-token.js";
import { useTrackedAppFetch } from "./helpers/tracked-app-fetch.js";

const fetchApp = useTrackedAppFetch();

const post = (path: string, body: unknown): Request =>
    new Request(`http://localhost${path}`, { body: JSON.stringify(body), headers: { "Content-Type": "application/json" }, method: "POST" });

const issue = async (token: string, over: Record<string, unknown> = {}) => {
    return {
        budget: 500_000,
        expiresAtMs: Date.now() + 8 * 3_600_000,
        keyHash: await computeKeyHash(token),
        orgId: "org-1",
        scope: "host-agent",
        tier: "pro",
        tokenRef: "token-ref-1",
        userId: "user-1",
        ...over,
    };
};

const call = async (env: never, request: Request): Promise<Response> => fetchApp(request, bindingEnv(env));

describe("POST /internal/keys", () => {
    it("is not served to the internet, however valid the body", async () => {
        const { db, env } = scopedEnv();
        const response = await app.fetch(
            post("/internal/keys", await issue("gk_pub")),
            env as unknown as AppEnv,
            createMockCtx() as unknown as ExecutionContext,
        );

        expect(response.status).toBe(404);
        expect(db.prepare("SELECT COUNT(*) AS n FROM api_key_cache").get()).toEqual({ n: 0 });
    });

    it("stores the hash with owner, scope, token reference, budget and a spent of zero, and the token then works", async () => {
        const { db, env } = scopedEnv();
        const token = "gk_issued_ok";
        const response = await call(env, post("/internal/keys", await issue(token)));

        expect(response.status).toBe(201);

        const row = db.prepare("SELECT * FROM api_key_cache WHERE key_hash = ?").get(await computeKeyHash(token)) as Record<string, unknown>;

        expect(row).toMatchObject({
            budget: 500_000,
            is_active: 1,
            org_id: "org-1",
            scope: "host-agent",
            session_id: "token-ref-1",
            spent: 0,
            tier: "pro",
            user_id: "user-1",
        });
        // The raw token is stored nowhere.
        expect(JSON.stringify(db.prepare("SELECT * FROM api_key_cache").all())).not.toContain(token);

        expect(await statusOf(() => fetchApp(chatRequest(token), env))).toBe(200);
    });

    it("admits the token whose digest the backend computes: the shared vector of the backend's `gateway-token.test.ts`", async () => {
        // The backend hashes `gk_` + 64 hex digits as UTF-8 text; a different digest would give every minted token a 401 and no backend test would show it.
        const token = `gk_${"0123456789abcdef".repeat(4)}`;
        const vectorHash = "8233707e6023df6e4917bb37a0cbbc520c388ab5b27fee24f0812c8a98d6e2f3";
        const { env } = scopedEnv();

        expect(await computeKeyHash(token)).toBe(vectorHash);
        const issued = await call(env, post("/internal/keys", await issue(token, { keyHash: vectorHash })));

        expect(issued.status).toBe(201);
        expect(await statusOf(() => fetchApp(chatRequest(token), env))).toBe(200);
    });

    it("answers 409 for a hash that is already stored, and leaves that row's budget and scope as they were", async () => {
        const { db, env } = scopedEnv();
        const first = await issue("gk_dup");

        await call(env, post("/internal/keys", first));

        const response = await call(env, post("/internal/keys", { ...first, budget: 9_000_000, tokenRef: "other" }));

        expect(response.status).toBe(409);
        expect(db.prepare("SELECT budget, session_id FROM api_key_cache").get()).toEqual({ budget: 500_000, session_id: "token-ref-1" });
    });

    it.each([
        ["an unknown scope", { scope: "admin" }],
        ["an empty scope", { scope: "" }],
        ["a missing scope", { scope: undefined }],
        ["a zero budget", { budget: 0 }],
        ["a negative budget", { budget: -5 }],
        ["a fractional budget", { budget: 1.5 }],
        ["a budget that is not a safe integer", { budget: 2 ** 60 }],
        ["no organization", { orgId: "" }],
        ["no token reference", { tokenRef: undefined }],
        ["a hash that is not a SHA-256 digest", { keyHash: "gk_raw_token" }],
        ["an unknown tier", { tier: "root" }],
        ["an expiry in the past", { expiresAtMs: Date.now() - 1000 }],
        ["an expiry beyond a day", { expiresAtMs: Date.now() + 25 * 3_600_000 }],
        ["a field it does not know", { isActive: 1 }],
    ])("refuses %s with a 400 and stores nothing", async (_name, over) => {
        const { db, env } = scopedEnv();
        const response = await call(env, post("/internal/keys", await issue("gk_bad", over)));

        expect(response.status).toBe(400);
        expect(db.prepare("SELECT COUNT(*) AS n FROM api_key_cache").get()).toEqual({ n: 0 });
    });

    it("stores an expiry the auth lookup compares correctly: a token that has expired gets a 401", async () => {
        const { db, env } = scopedEnv();
        const token = "gk_short";

        await call(env, post("/internal/keys", await issue(token, { expiresAtMs: Date.now() + 5000 })));
        db.prepare("UPDATE api_key_cache SET expires_at = datetime('now', '-1 minute')").run();

        expect(await statusOf(() => fetchApp(chatRequest(token), env))).toBe(401);
    });
});

describe("POST /internal/keys/revoke", () => {
    it("is not served to the internet", async () => {
        const { env } = scopedEnv();
        const response = await app.fetch(
            post("/internal/keys/revoke", { sessionId: "s" }),
            env as unknown as AppEnv,
            createMockCtx() as unknown as ExecutionContext,
        );

        expect(response.status).toBe(404);
    });

    it("sets is_active = 0 by hash, and the very next call gets a 401", async () => {
        const { db, env } = scopedEnv();
        const token = "gk_rev_hash";
        const keyHash = await insertKey(db, token, { budget: 100_000, scope: "host-agent", sessionId: "s1" });

        expect(await statusOf(() => fetchApp(chatRequest(token), env))).toBe(200);

        const response = await call(env, post("/internal/keys/revoke", { keyHash }));

        expect(await response.json()).toEqual({ revoked: 1 });
        expect(keyRow(db, keyHash).is_active).toBe(0);
        expect(await statusOf(() => fetchApp(chatRequest(token), env))).toBe(401);
        expect(holds(db)).toEqual([]);
    });

    it("revokes a user's tokens, and only scoped ones", async () => {
        const { db, env } = scopedEnv();
        const a = await insertKey(db, "gk_rev_a", { budget: 1000, scope: "host-agent", sessionId: "s1", userId: "u1" });
        const b = await insertKey(db, "gk_rev_b", { budget: 1000, scope: "host-agent", sessionId: "s1", userId: "u2" });
        const unscoped = await insertKey(db, "gk_rev_plain", { userId: "u1" });

        expect(await jsonOf(() => call(env, post("/internal/keys/revoke", { userId: "u1" })))).toEqual({ revoked: 1 });
        expect([keyRow(db, a).is_active, keyRow(db, b).is_active, keyRow(db, unscoped).is_active]).toEqual([0, 1, 1]);
    });

    it("no longer revokes by the token reference, which names one token and not a session", async () => {
        const { db, env } = scopedEnv();
        const keyHash = await insertKey(db, "gk_rev_ref", { budget: 1000, scope: "host-agent", sessionId: "ref-1" });

        expect(await statusOf(() => call(env, post("/internal/keys/revoke", { sessionId: "ref-1" })))).toBe(400);
        expect(keyRow(db, keyHash).is_active).toBe(1);
    });

    it("answers 400 unless exactly one of keyHash and userId is named", async () => {
        const { env } = scopedEnv();

        for (const body of [{}, { keyHash: "a", userId: "b" }, { userId: "" }, { other: "x" }]) {
            expect(await statusOf(() => call(env, post("/internal/keys/revoke", body))), JSON.stringify(body)).toBe(400);
        }
    });
});

describe("POST /internal/keys/spend", () => {
    type SpendAnswer = { tokens: Record<string, Record<string, unknown>> };

    const spend = async (env: never, keyHashes: unknown) => {
        const response = await call(env, post("/internal/keys/spend", { keyHashes }));
        const text = await response.text();

        return { body: (response.status === 200 ? JSON.parse(text) : undefined) as SpendAnswer | undefined, status: response.status, text };
    };

    it("is not served to the internet, nor to a request that only carries a token", async () => {
        const { db, env } = scopedEnv();
        const fakeToken = "gk_spend_net";
        const keyHash = await insertKey(db, fakeToken, { budget: 100_000, scope: "host-agent", sessionId: "s1" });
        const plain = (headers: Record<string, string> = {}) =>
            app.fetch(
                new Request("http://localhost/internal/keys/spend", {
                    body: JSON.stringify({ keyHashes: [keyHash] }),
                    headers: { "Content-Type": "application/json", ...headers },
                    method: "POST",
                }),
                env as unknown as AppEnv,
                createMockCtx() as unknown as ExecutionContext,
            );

        expect(await statusOf(async () => await plain())).toBe(404);
        expect(await statusOf(async () => await plain({ Authorization: `Bearer ${fakeToken}` }))).toBe(404);
    });

    it("answers each token's settled spend and open holds, which together are what it has spent", async () => {
        const { db, env } = scopedEnv();
        const keyHash = await insertKey(db, "gk_spend_ok", { budget: 100_000, scope: "host-agent", sessionId: "s1", spent: 30_000 });
        const database = (env as unknown as AppEnv).USAGE_DB;

        // A reserve adds its hold to `spent`, and a settle swaps the hold for the call's cost: two holds are open, one of them past its expiry and not yet swept.
        await reserveBudget(database, keyHash, "open-a", 5000);
        await reserveBudget(database, keyHash, "open-old", 2000, Date.now() - RESERVATION_TTL_MS - 60_000);

        const { body } = await spend(env as never, [keyHash]);
        const row = body?.tokens[keyHash];

        expect(row).toEqual({ isActive: true, openReservations: 7000, settledSpend: 30_000, status: "known" });
        expect((row?.settledSpend as number) + (row?.openReservations as number)).toBe(keyRow(db, keyHash).spent);
    });

    it("says a token is inactive once it is revoked, and answers 'unknown' for a hash it does not hold or an unscoped key", async () => {
        const { db, env } = scopedEnv();
        const revoked = await insertKey(db, "gk_spend_rev", { budget: 100_000, isActive: 0, scope: "host-agent", sessionId: "s1" });
        const unscoped = await insertKey(db, "gk_spend_plain", { budget: null, scope: null });
        const missing = await computeKeyHash("gk_spend_missing");

        const { body } = await spend(env as never, [revoked, unscoped, missing]);

        expect(body?.tokens[revoked]).toMatchObject({ isActive: false, status: "known" });
        expect(body?.tokens[unscoped]).toEqual({ status: "unknown" });
        expect(body?.tokens[missing]).toEqual({ status: "unknown" });
    });

    it("returns no token, user, organization or token reference, and nothing besides what a spend read needs", async () => {
        const { db, env } = scopedEnv();
        const keyHash = await insertKey(db, "gk_spend_secret", {
            budget: 1000,
            orgId: "org-secret",
            scope: "host-agent",
            sessionId: "ref-secret",
            userId: "user-secret",
        });

        const { body, text } = await spend(env as never, [keyHash]);

        for (const leaked of ["gk_spend_secret", "org-secret", "ref-secret", "user-secret"]) {
            expect(text).not.toContain(leaked);
        }

        expect(Object.keys(body?.tokens[keyHash] ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual([
            "isActive",
            "openReservations",
            "settledSpend",
            "status",
        ]);
    });

    it("refuses a body that names no hash, more than the shared limit, a hash that is not a SHA-256 digest, or anything besides the hashes", async () => {
        const { env } = scopedEnv();
        const hashes = (count: number) => Array.from({ length: count }, (_unused, index) => index.toString(16).padStart(64, "0"));

        const statusFor = async (keyHashes: unknown) => {
            const answer = await spend(env as never, keyHashes);

            return answer.status;
        };

        expect(await statusFor([])).toBe(400);
        expect(await statusFor(hashes(MAX_SPEND_HASHES + 1))).toBe(400);
        expect(await statusFor(["gk_not_a_hash"])).toBe(400);
        expect(await statusFor(["A".repeat(64)])).toBe(400);
        expect(await statusOf(() => call(env as never, post("/internal/keys/spend", { extra: 1, keyHashes: hashes(1) })))).toBe(400);
        expect(await statusFor(hashes(MAX_SPEND_HASHES))).toBe(200);
    });
});

describe("POST /internal/keys/delete-user", () => {
    it("answers the page the backend's erasure reads: `complete` and the rows deleted by table", async () => {
        const { env } = scopedEnv();
        const answer = await jsonOf(() => call(env, post("/internal/keys/delete-user", { userId: "user-nobody" })));

        expect(parseGatewayErasePage(answer)).toEqual({ complete: true, deleted: expect.any(Object) });
    });

    it("deletes the user's tokens, holds and usage rows and nobody else's", async () => {
        const { db, env } = scopedEnv();
        const mine = await insertKey(db, "gk_del_mine", { budget: 10_000, scope: "host-agent", sessionId: "s1", userId: "user-gone" });
        const theirs = await insertKey(db, "gk_del_theirs", { budget: 10_000, scope: "host-agent", sessionId: "s2", userId: "user-stays" });
        const database = (env as unknown as AppEnv).USAGE_DB;

        await reserveBudget(database, mine, "hold-mine", 100);
        await reserveBudget(database, theirs, "hold-theirs", 100);

        const usage = db.prepare("INSERT INTO usage_log (id, request_id, user_id, model_id, provider, model_api_id) VALUES (?, ?, ?, 'm', 'p', 'a')");

        usage.run("1", "r1", "user-gone");
        usage.run("2", "r2", "user-stays");
        db.prepare("INSERT INTO usage_daily (user_id, org_id, model_id, date) VALUES (?, '', 'm', '2026-12-20')").run("user-gone");
        db.prepare("INSERT INTO usage_daily (user_id, org_id, model_id, date) VALUES (?, '', 'm', '2026-12-20')").run("user-stays");
        db.prepare("INSERT INTO usage_pending (request_id, payload, next_attempt_at) VALUES (?, ?, 0)").run(
            "p1",
            JSON.stringify({ requestId: "p1", userId: "user-gone" }),
        );
        db.prepare("INSERT INTO usage_pending (request_id, payload, next_attempt_at) VALUES (?, ?, 0)").run(
            "p2",
            JSON.stringify({ requestId: "p2", userId: "user-stays" }),
        );
        db.prepare("INSERT INTO usage_pending (request_id, payload, next_attempt_at) VALUES (?, ?, 0)").run("p3", "not json");

        const response = await call(env, post("/internal/keys/delete-user", { userId: "user-gone" }));

        expect(await response.json()).toEqual({
            complete: true,
            deleted: {
                api_key_cache: 1,
                api_keys: 0,
                key_reservations: 1,
                music_jobs: 0,
                notification_rules: 0,
                usage_daily: 1,
                usage_log: 1,
                usage_pending: 1,
                video_jobs: 0,
                webhooks: 0,
            },
        });
        expect(db.prepare("SELECT key_hash FROM api_key_cache").all()).toEqual([{ key_hash: theirs }]);
        expect(holds(db).map((hold) => hold.request_id)).toEqual(["hold-theirs"]);
        expect(db.prepare("SELECT user_id FROM usage_log").all()).toEqual([{ user_id: "user-stays" }]);
        expect(db.prepare("SELECT user_id FROM usage_daily").all()).toEqual([{ user_id: "user-stays" }]);
        expect(db.prepare("SELECT request_id FROM usage_pending ORDER BY request_id").all()).toEqual([{ request_id: "p2" }, { request_id: "p3" }]);
    });

    it.each([
        [
            "api_keys",
            (db: DatabaseSync, userId: string, id: string) =>
                db.prepare("INSERT INTO api_keys (id, key_hash, prefix, user_id) VALUES (?, ?, 'gk_', ?)").run(id, `hash-${id}`, userId),
        ],
        [
            "music_jobs",
            (db: DatabaseSync, userId: string, id: string) =>
                db.prepare("INSERT INTO music_jobs (id, user_id, model_id, provider, model_api_id, prompt) VALUES (?, ?, 'm', 'p', 'a', 'x')").run(id, userId),
        ],
        [
            "notification_rules",
            (db: DatabaseSync, userId: string, id: string) =>
                db.prepare("INSERT INTO notification_rules (id, user_id, name, metric, threshold) VALUES (?, ?, 'n', 'cost', 1)").run(id, userId),
        ],
        [
            "video_jobs",
            (db: DatabaseSync, userId: string, id: string) =>
                db.prepare("INSERT INTO video_jobs (id, user_id, model_id, provider, model_api_id, prompt) VALUES (?, ?, 'm', 'p', 'a', 'x')").run(id, userId),
        ],
        [
            "webhooks",
            (db: DatabaseSync, userId: string, id: string) =>
                db
                    .prepare("INSERT INTO webhooks (id, user_id, url, secret, events, created_at) VALUES (?, ?, 'https://example.test', 's', '[]', 0)")
                    .run(id, userId),
        ],
    ])("deletes the user's rows in %s and leaves another user's", async (table, insert) => {
        const { db, env } = scopedEnv();

        insert(db, "user-gone", "row-gone");
        insert(db, "user-stays", "row-stays");

        const body = (await jsonOf(() => call(env, post("/internal/keys/delete-user", { userId: "user-gone" })))) as { deleted: Record<string, number> };

        expect(body.deleted[table]).toBe(1);
        expect(db.prepare(`SELECT user_id FROM ${table}`).all()).toEqual([{ user_id: "user-stays" }]);
    });

    it("deletes the rendered files, job state, stashed provider keys and cached replies that hang off the user, and no one else's", async () => {
        const { buckets, cache, db, env, state } = scopedEnv();
        const job = (table: string, userId: string, id: string, r2Key: string | null) =>
            db
                .prepare(`INSERT INTO ${table} (id, user_id, model_id, provider, model_api_id, prompt, r2_key) VALUES (?, ?, 'm', 'p', 'a', 'x', ?)`)
                .run(id, userId, r2Key);

        job("video_jobs", "user-gone", "v-gone", "videos/user-gone/v-gone.mp4");
        job("video_jobs", "user-gone", "v-pending", null);
        job("video_jobs", "user-stays", "v-stays", "videos/user-stays/v-stays.mp4");
        job("music_jobs", "user-gone", "m-gone", "music/user-gone/m-gone.mp3");
        job("music_jobs", "user-stays", "m-stays", "music/user-stays/m-stays.mp3");

        for (const key of ["videos/user-gone/v-gone.mp4", "videos/user-stays/v-stays.mp4"]) {
            buckets.video.add(key);
        }

        for (const key of ["music/user-gone/m-gone.mp3", "music/user-stays/m-stays.mp3"]) {
            buckets.music.add(key);
        }

        for (const id of ["v-gone", "v-pending", "v-stays"]) {
            state.setRaw(`video_job:${id}`, "{}");
            cache.setRaw(`video_render_secret:${id}`, "provider-key");
        }

        for (const id of ["m-gone", "m-stays"]) {
            state.setRaw(`music_job:${id}`, "{}");
            cache.setRaw(`music_render_secret:${id}`, "provider-key");
        }

        cache.setRaw("idempotency:user-gone:k1", "{}");
        cache.setRaw("idempotency:user-gone:k2", "{}");
        cache.setRaw("idempotency:user-stays:k1", "{}");

        expect(await statusOf(() => call(env, post("/internal/keys/delete-user", { userId: "user-gone" })))).toBe(200);

        expect([...buckets.video]).toEqual(["videos/user-stays/v-stays.mp4"]);
        expect([...buckets.music]).toEqual(["music/user-stays/m-stays.mp3"]);

        for (const key of ["video_job:v-gone", "video_job:v-pending", "music_job:m-gone"]) {
            expect(state.getRaw(key), key).toBeUndefined();
        }

        for (const key of [
            "video_render_secret:v-gone",
            "video_render_secret:v-pending",
            "music_render_secret:m-gone",
            "idempotency:user-gone:k1",
            "idempotency:user-gone:k2",
        ]) {
            expect(cache.getRaw(key), key).toBeUndefined();
        }

        for (const [kv, key] of [
            [state, "video_job:v-stays"],
            [state, "music_job:m-stays"],
            [cache, "video_render_secret:v-stays"],
            [cache, "music_render_secret:m-stays"],
            [cache, "idempotency:user-stays:k1"],
        ] as const) {
            expect(kv.getRaw(key), key).toBeDefined();
        }
    });

    it("is not served to the internet, and refuses a body with no user", async () => {
        const { env } = scopedEnv();
        const pub = await app.fetch(
            post("/internal/keys/delete-user", { userId: "u" }),
            env as unknown as AppEnv,
            createMockCtx() as unknown as ExecutionContext,
        );

        expect(pub.status).toBe(404);
        expect(await statusOf(() => call(env, post("/internal/keys/delete-user", {})))).toBe(400);
    });
});

describe("the scheduled handler's sweeper", () => {
    it("releases the holds past their expiry on the five-minute cron and leaves the others", async () => {
        const { db, env } = scopedEnv();
        const keyHash = await insertKey(db, "gk_sweep", { budget: 10_000, scope: "host-agent", sessionId: "s1" });
        const database = (env as unknown as AppEnv).USAGE_DB;

        await reserveBudget(database, keyHash, "old", 300, Date.now() - RESERVATION_TTL_MS - 60_000);
        await reserveBudget(database, keyHash, "fresh", 200);

        await gateway.scheduled({ cron: "*/5 * * * *" } as ScheduledEvent, env as unknown as AppEnv, createMockCtx() as unknown as ExecutionContext);

        expect(keyRow(db, keyHash).spent).toBe(200);
        expect(holds(db).map((hold) => hold.request_id)).toEqual(["fresh"]);
    });
});
