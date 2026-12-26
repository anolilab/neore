import { beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1 } from "../../test/sqlite-d1";
import type { AccessReader } from "./access-reader";
import { accessReaderFor, AccessUnavailableError, createAccessReader, FACTS_TTL_MS } from "./access-reader";

const DDL = `
CREATE TABLE "user" ("id" TEXT PRIMARY KEY, "banned" INTEGER, "banExpires" REAL, "banReason" TEXT, "twoFactorEnabled" INTEGER);
CREATE TABLE "session" ("id" TEXT PRIMARY KEY, "userId" TEXT, "expiresAt" REAL, "impersonatedBy" TEXT, "signInMethod" TEXT, "secondFactorKind" TEXT);
CREATE TABLE "member" ("id" TEXT PRIMARY KEY, "userId" TEXT, "organizationId" TEXT, "role" TEXT);
CREATE TABLE "organization" ("id" TEXT PRIMARY KEY, "name" TEXT);
CREATE TABLE "organizationSecurity" ("_id" TEXT PRIMARY KEY, "organizationId" TEXT, "signInRule" TEXT);
CREATE TABLE "passkey" ("id" TEXT PRIMARY KEY, "userId" TEXT);
CREATE TABLE "account" ("id" TEXT PRIMARY KEY, "userId" TEXT, "providerId" TEXT);
INSERT INTO "user" ("id") VALUES ('u1'), ('u2');
INSERT INTO "organization" VALUES ('org-1', 'Acme');
`;

const SESSION = { kind: "session", sessionId: "s1", userId: "u1" } as const;
const CREDENTIAL = { kind: "credential", userId: "u1" } as const;

describe("the access reader", () => {
    let now: number;
    let database: ReturnType<typeof createSqliteD1>;
    let read: AccessReader;

    const joinWithRule = (rule: string | null = "strong") => {
        database.sqlite.exec(`INSERT INTO "member" VALUES ('m1', 'u1', 'org-1', 'member')`);
        database.sqlite.prepare(`INSERT INTO "organizationSecurity" VALUES ('r1', 'org-1', ?)`).run(rule);
    };

    beforeEach(() => {
        now = 1_800_000_000_000;
        database = createSqliteD1(DDL);
        database.sqlite.prepare(`INSERT INTO "session" ("id", "userId", "expiresAt") VALUES ('s1', 'u1', ?)`).run(now + 3_600_000);
        read = createAccessReader(database, () => now);
    });

    it("lets a live session of a person with no rules through", async () => {
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
    });

    it.each([
        ["missing", `DELETE FROM "session"`],
        ["another person's", `UPDATE "session" SET "userId" = 'u2'`],
        ["expired", `UPDATE "session" SET "expiresAt" = 1`],
        ["expired in the older text form", `UPDATE "session" SET "expiresAt" = '2020-01-01T00:00:00.000Z'`],
        ["without a readable end", `UPDATE "session" SET "expiresAt" = 'nonsense'`],
    ])("answers gone for a session that is %s", async (_name, sql) => {
        database.sqlite.exec(sql);

        await expect(read(SESSION)).resolves.toStrictEqual({ status: "gone" });
    });

    it("refuses a suspended account until the suspension ends", async () => {
        database.sqlite.exec(`UPDATE "user" SET "banned" = 1, "banReason" = 'Spam' WHERE "id" = 'u1'`);
        await expect(read(SESSION)).resolves.toStrictEqual({ reason: "Spam", status: "banned" });
        await expect(read(CREDENTIAL)).resolves.toMatchObject({ status: "banned" });

        database.sqlite.prepare(`UPDATE "user" SET "banExpires" = ? WHERE "id" = 'u1'`).run(now - 1);
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
    });

    it("holds a member's session to the organization's rule, and not an outsider's", async () => {
        joinWithRule();
        database.sqlite.exec(`UPDATE "user" SET "twoFactorEnabled" = 1`);

        await expect(read(SESSION)).resolves.toStrictEqual({
            refusals: [{ organizationId: "org-1", organizationName: "Acme", reason: "two_factor" }],
            status: "refused",
        });

        database.sqlite.exec(`DELETE FROM "member"`);
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
    });

    it("passes at once after the code is confirmed: a refusal is never remembered", async () => {
        joinWithRule();
        database.sqlite.exec(`UPDATE "user" SET "twoFactorEnabled" = 1`);
        await expect(read(SESSION)).resolves.toMatchObject({ status: "refused" });

        database.sqlite.exec(`UPDATE "session" SET "secondFactorKind" = 'totp'`);
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
    });

    it("stops a session within the memory's lifetime once it is ended, and reads once meanwhile", async () => {
        await read(SESSION);

        const reads = database.log.length;

        database.sqlite.exec(`DELETE FROM "session"`);
        now += FACTS_TTL_MS - 1;
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
        expect(database.log).toHaveLength(reads);

        now += 1;
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "gone" });
    });

    it("does not serve a remembered session past its own end", async () => {
        database.sqlite.prepare(`UPDATE "session" SET "expiresAt" = ?`).run(now + 5);
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });

        now += 6;
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "gone" });
    });

    it("asks for the most it can check when a newer build stored a rule it does not know", async () => {
        joinWithRule("retina_scan");

        await expect(read(SESSION)).resolves.toMatchObject({ status: "refused" });
    });

    it("judges a credential by its account: two-factor, a passkey or the installation's sign-on", async () => {
        joinWithRule();
        await expect(read(CREDENTIAL)).resolves.toMatchObject({ refusals: [{ reason: "two_factor_setup" }], status: "refused" });

        database.sqlite.exec(`INSERT INTO "account" VALUES ('a1', 'u1', 'google')`);
        await expect(read(CREDENTIAL)).resolves.toMatchObject({ status: "refused" });

        database.sqlite.exec(`INSERT INTO "account" VALUES ('a2', 'u1', 'oidc')`);
        await expect(read(CREDENTIAL)).resolves.toStrictEqual({ status: "ok" });
    });

    it("answers how a sign-in would stand with two-factor off, past what it remembers", async () => {
        joinWithRule();
        database.sqlite.exec(`UPDATE "user" SET "twoFactorEnabled" = 1`);
        database.sqlite.exec(`UPDATE "session" SET "secondFactorKind" = 'totp'`);
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
        await expect(read({ ...SESSION, twoFactorEnabled: false })).resolves.toMatchObject({ status: "refused" });
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
    });

    it("throws rather than answers when the database cannot", async () => {
        database.sqlite.exec(`DROP TABLE "organizationSecurity"`);

        await expect(read(SESSION)).rejects.toBeInstanceOf(AccessUnavailableError);
    });

    it("shares one reader per binding", () => {
        expect(accessReaderFor(database)).toBe(accessReaderFor(database));
        expect(accessReaderFor(database)).not.toBe(accessReaderFor(createSqliteD1(DDL)));
    });
});
