/// <reference types="node" />

/**
 * Reserve, settle and sweep against a real SQLite database with the gateway's migrated schema and a
 * transactional `batch` (`sqlite-d1.ts`). The mock D1 never evaluates a predicate, and these statements are
 * nothing but predicates.
 */
import type { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it } from "vitest";

import { holds, insertKey, keyRow } from "../__tests__/helpers/scoped-token.js";
import { d1FromSqlite, migratedDatabase } from "../__tests__/helpers/sqlite-d1.js";
import { sqliteTime } from "../lib/sqlite-time.js";
import { BUDGETED_MAX_OUTPUT_TOKENS, clampMaxOutputTokens, estimateReservation, RESERVATION_TTL_MS, reserveBudget, sweepExpiredHolds } from "./key-budget.js";

const UNIQUE = /UNIQUE/u;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

describe("key budget", () => {
    let db: DatabaseSync;
    let database: D1Database;
    let keyHash: string;

    beforeEach(async () => {
        db = migratedDatabase();
        database = d1FromSqlite(db);
        keyHash = await insertKey(db, "gk_budget_unit", { budget: 1000, expiresAtMs: NOW + 3_600_000, scope: "host-agent", sessionId: "s1" });
    });

    const reserve = async (requestId: string, amount: number, now = NOW) => {
        const result = await reserveBudget(database, keyHash, requestId, amount, now);

        if (!result.ok) {
            throw new Error(`refused: ${result.reason}`);
        }

        return result.reservation;
    };

    describe("reserveBudget", () => {
        it("raises spent by the amount and writes one hold that expires after the lease", async () => {
            await reserve("r1", 600);

            expect(keyRow(db, keyHash).spent).toBe(600);
            expect(holds(db)).toEqual([{ amount: 600, key_hash: keyHash, request_id: "r1" }]);
            expect((db.prepare("SELECT expires_at FROM key_reservations").get() as { expires_at: string }).expires_at).toBe(
                sqliteTime(NOW + RESERVATION_TTL_MS),
            );
        });

        it("refuses a second reservation that does not fit, and changes nothing: no spend, no hold", async () => {
            await reserve("r1", 600);

            const second = await reserveBudget(database, keyHash, "r2", 600, NOW);

            expect(second).toEqual({ ok: false, reason: "budget" });
            expect(keyRow(db, keyHash).spent).toBe(600);
            expect(holds(db).map((hold) => hold.request_id)).toEqual(["r1"]);
        });

        it("admits a reservation that fits exactly", async () => {
            await reserve("r1", 600);
            await reserve("r2", 400);

            expect(keyRow(db, keyHash).spent).toBe(1000);
        });

        it("refuses a revoked token at once, as inactive", async () => {
            db.prepare("UPDATE api_key_cache SET is_active = 0 WHERE key_hash = ?").run(keyHash);

            expect(await reserveBudget(database, keyHash, "r1", 10, NOW)).toEqual({ ok: false, reason: "inactive" });
            expect(holds(db)).toEqual([]);
            expect(keyRow(db, keyHash).spent).toBe(0);
        });

        it("refuses an expired token as inactive, one that expired a minute ago included", async () => {
            db.prepare("UPDATE api_key_cache SET expires_at = ? WHERE key_hash = ?").run(sqliteTime(NOW - 60_000), keyHash);

            expect(await reserveBudget(database, keyHash, "r1", 10, NOW)).toEqual({ ok: false, reason: "inactive" });
            expect(holds(db)).toEqual([]);
        });

        it("refuses a row with no budget, and an unknown token", async () => {
            const unlimited = await insertKey(db, "gk_budget_none", { budget: null });

            expect(await reserveBudget(database, unlimited, "r1", 10, NOW)).toMatchObject({ ok: false });
            expect(await reserveBudget(database, "0".repeat(64), "r2", 10, NOW)).toEqual({ ok: false, reason: "inactive" });
            expect(holds(db)).toEqual([]);
        });

        it("rolls the whole batch back when the request id already holds a reservation", async () => {
            await reserve("r1", 100);

            await expect(reserveBudget(database, keyHash, "r1", 100, NOW)).rejects.toThrow(UNIQUE);
            expect(keyRow(db, keyHash).spent).toBe(100);
            expect(holds(db)).toHaveLength(1);
        });

        it("never lets parallel reservations pass the budget", async () => {
            const results = await Promise.all(Array.from({ length: 20 }, async (_, index) => reserveBudget(database, keyHash, `p${index}`, 130, NOW)));

            expect(results.filter((result) => result.ok)).toHaveLength(7);
            expect(keyRow(db, keyHash).spent).toBe(910);
            expect(holds(db)).toHaveLength(7);
        });
    });

    describe("settle", () => {
        it("replaces the hold with the actual cost and deletes the hold", async () => {
            const reservation = await reserve("r1", 600);

            await reservation.settle(250);

            expect(keyRow(db, keyHash).spent).toBe(250);
            expect(holds(db)).toEqual([]);
        });

        it("adjusts once, not twice: a second settle or release does nothing", async () => {
            const reservation = await reserve("r1", 600);

            await reservation.settle(250);
            await reservation.settle(250);
            await reservation.release();

            expect(keyRow(db, keyHash).spent).toBe(250);
        });

        it("rounds the actual cost up to a whole microdollar and never goes below zero", async () => {
            const reservation = await reserve("r1", 10);

            await reservation.settle(2.2);
            expect(keyRow(db, keyHash).spent).toBe(3);

            const other = await reserve("r2", 10);

            await other.settle(-5);
            expect(keyRow(db, keyHash).spent).toBe(3);
        });

        it("release gives the whole hold back", async () => {
            const reservation = await reserve("r1", 600);

            await reservation.release();

            expect(keyRow(db, keyHash).spent).toBe(0);
            expect(holds(db)).toEqual([]);
        });

        it("still settles on a token revoked while the call ran", async () => {
            const reservation = await reserve("r1", 600);

            db.prepare("UPDATE api_key_cache SET is_active = 0 WHERE key_hash = ?").run(keyHash);
            await reservation.settle(250);

            expect(keyRow(db, keyHash).spent).toBe(250);
        });
    });

    describe("sweep and settle, in either order", () => {
        const AFTER_LEASE = NOW + RESERVATION_TTL_MS + 1000;

        it("a sweep before the settle: the settle finds no hold and charges the actual cost", async () => {
            const reservation = await reserve("r1", 600);

            expect(await sweepExpiredHolds(database, AFTER_LEASE)).toBe(1);
            expect(keyRow(db, keyHash).spent).toBe(0);

            await reservation.settle(250);

            expect(keyRow(db, keyHash).spent).toBe(250);
            expect(holds(db)).toEqual([]);
        });

        it("a sweep after the settle finds none and changes nothing", async () => {
            const reservation = await reserve("r1", 600);

            await reservation.settle(250);

            expect(await sweepExpiredHolds(database, AFTER_LEASE)).toBe(0);
            expect(keyRow(db, keyHash).spent).toBe(250);
        });

        it("issued back to back in either order, they leave spent at the actual cost (the stand-in's batch is synchronous, so this is not a race)", async () => {
            const first = await reserve("r1", 600);

            await Promise.all([sweepExpiredHolds(database, AFTER_LEASE), first.settle(250)]);
            expect(keyRow(db, keyHash).spent).toBe(250);

            db.prepare("UPDATE api_key_cache SET spent = 0").run();

            const second = await reserve("r2", 600, NOW);

            await Promise.all([second.settle(250), sweepExpiredHolds(database, AFTER_LEASE)]);
            expect(keyRow(db, keyHash).spent).toBe(250);
            expect(holds(db)).toEqual([]);
        });

        it("releases only holds past their expiry, each key's own amount", async () => {
            const other = await insertKey(db, "gk_budget_other", { budget: 1000, scope: "host-agent", sessionId: "s2" });

            await reserve("old1", 100, NOW);
            await reserve("old2", 50, NOW);
            await reserveBudget(database, other, "old3", 70, NOW);
            await reserve("fresh", 200, NOW + RESERVATION_TTL_MS);

            expect(await sweepExpiredHolds(database, NOW + RESERVATION_TTL_MS + 1000)).toBe(3);
            expect(keyRow(db, keyHash).spent).toBe(200);
            expect(keyRow(db, other).spent).toBe(0);
            expect(holds(db).map((hold) => hold.request_id)).toEqual(["fresh"]);
        });

        it("a sweep with nothing to release leaves every row alone", async () => {
            await reserve("r1", 100);

            expect(await sweepExpiredHolds(database, NOW)).toBe(0);
            expect(keyRow(db, keyHash).spent).toBe(100);
        });
    });

    describe("the estimate", () => {
        it("prices the input and the forced output cap at the dearest rate, rounded up", () => {
            const amount = estimateReservation(
                { cachedInputPerMillion: 0.5, inputPerMillion: 3, outputPerMillion: 15, reasoningOutputPerMillion: 20 },
                1000,
                2000,
            );

            expect(amount).toBe(1000 * 3 + 2000 * 20);
            expect(estimateReservation({ inputPerMillion: 0.15, outputPerMillion: 0.6 }, 3, 1)).toBe(Math.ceil(3 * 0.15 + 0.6));
        });

        it("never reserves nothing", () => {
            expect(estimateReservation({ inputPerMillion: 0, outputPerMillion: 0 }, 0, 0)).toBe(1);
        });

        it("clamps max_tokens to the gateway's cap, and uses the cap when none is sent", () => {
            expect(clampMaxOutputTokens(undefined)).toBe(BUDGETED_MAX_OUTPUT_TOKENS);
            expect(clampMaxOutputTokens(10_000_000)).toBe(BUDGETED_MAX_OUTPUT_TOKENS);
            expect(clampMaxOutputTokens(Infinity)).toBe(BUDGETED_MAX_OUTPUT_TOKENS);
            expect(clampMaxOutputTokens(100)).toBe(100);
            expect(clampMaxOutputTokens(0)).toBe(1);
            expect(clampMaxOutputTokens(-4)).toBe(1);
        });
    });
});
