/// <reference types="node" />

/**
 * Scoped, budgeted tokens against a real SQLite database with the gateway's migrated schema: the app
 * runs on `d1FromSqlite`, so the reserve, settle and sweep statements and the auth lookup are evaluated,
 * not matched. The mock model (`MOCK_LLM`) answers, priced at `MOCK_PRICING` (1 and 2 microdollars a token).
 */
import type { DatabaseSync } from "node:sqlite";

import { sqliteTime } from "../../lib/sqlite-time.js";
import { computeKeyHash, createMockEnv } from "./mock-env.js";
import { MockKVNamespace } from "./mock-kv.js";
import { d1FromSqlite, migratedDatabase } from "./sqlite-d1.js";

export interface TestKey {
    budget?: number | null;
    /** Epoch ms; default an hour from now. */
    expiresAtMs?: number;
    isActive?: number;
    orgId?: string | null;
    scope?: string | null;
    sessionId?: string | null;
    spent?: number;
    tier?: string;
    userId?: string;
}

export const insertKey = async (db: DatabaseSync, token: string, key: TestKey = {}): Promise<string> => {
    const keyHash = await computeKeyHash(token);

    db.prepare(
        "INSERT INTO api_key_cache (key_hash, user_id, org_id, tier, is_active, uses_own_keys, expires_at, scope, session_id, budget, spent) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)",
    ).run(
        keyHash,
        key.userId ?? "user-scoped-1",
        key.orgId === undefined ? "org-1" : key.orgId,
        key.tier ?? "pro",
        key.isActive ?? 1,
        sqliteTime(key.expiresAtMs ?? Date.now() + 3_600_000),
        key.scope === undefined ? null : key.scope,
        key.sessionId === undefined ? null : key.sessionId,
        key.budget === undefined ? null : key.budget,
        key.spent ?? 0,
    );

    return keyHash;
};

export const keyRow = (db: DatabaseSync, keyHash: string): { is_active: number; spent: number } =>
    db.prepare("SELECT is_active, spent FROM api_key_cache WHERE key_hash = ?").get(keyHash) as { is_active: number; spent: number };

export const holds = (db: DatabaseSync): { amount: number; key_hash: string; request_id: string }[] =>
    db.prepare("SELECT request_id, key_hash, amount FROM key_reservations ORDER BY request_id").all() as {
        amount: number;
        key_hash: string;
        request_id: string;
    }[];

/** A gateway env on a migrated in-memory SQLite database, with the mock model on. */
/** An R2 bucket that remembers which keys it holds; `delete` takes one key or a list, as R2's does. */
export const fakeBucket = (): { bucket: R2Bucket; keys: Set<string> } => {
    const keys = new Set<string>();
    const bucket = {
        delete: async (names: string | string[]) => {
            for (const name of [names].flat()) {
                keys.delete(name);
            }
        },
    } as unknown as R2Bucket;

    return { bucket, keys };
};

export const scopedEnv = (): {
    buckets: { music: Set<string>; video: Set<string> };
    cache: MockKVNamespace;
    db: DatabaseSync;
    env: never;
    state: MockKVNamespace;
} => {
    const db = migratedDatabase();
    const cache = new MockKVNamespace();
    const state = new MockKVNamespace();
    const music = fakeBucket();
    const video = fakeBucket();
    const env = {
        ...createMockEnv({ cacheKv: cache, nodeEnv: "development", rateLimitKv: state }),
        MOCK_LLM: "1",
        MUSIC_BUCKET: music.bucket,
        USAGE_DB: d1FromSqlite(db),
        VIDEO_BUCKET: video.bucket,
    } as never;

    return { buckets: { music: music.keys, video: video.keys }, cache, db, env, state };
};

const PING = { messages: [{ content: "ping", role: "user" }], model: "mock/echo" };

export const chatRequest = (token: string, body: unknown = PING, init: { headers?: Record<string, string>; path?: string } = {}): Request =>
    new Request(`http://localhost${init.path ?? "/v1/chat/completions"}`, {
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
        method: "POST",
    });

/** What the one open hold on `db` holds right now: read from inside a provider call, which runs while its call's reserve is held. */
export const heldAmount = (db: DatabaseSync): number | undefined => holds(db)[0]?.amount;

/** The status of the response `send` makes. */
export const statusOf = async (send: () => Promise<Response>): Promise<number> => {
    const response = await send();

    return response.status;
};

/** The JSON body of the response `send` makes. */
export const jsonOf = async (send: () => Promise<Response>): Promise<unknown> => {
    const response = await send();

    return response.json();
};
