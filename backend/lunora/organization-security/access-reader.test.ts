import { beforeEach, describe, expect, it } from "vitest";

import { ACCESS_DDL, createSqliteD1 } from "../../test/sqlite-d1";
import type { AccessReader } from "./access-reader";
import { accessReaderFor, AccessUnavailableError, createAccessReader, FACTS_TTL_MS } from "./access-reader";

const SESSION = { address: "203.0.113.7", kind: "session", sessionId: "s1", userId: "u1" } as const;
const CREDENTIAL = { address: "203.0.113.7", kind: "credential", userId: "u1" } as const;

describe("the access reader", () => {
    let now: number;
    let database: ReturnType<typeof createSqliteD1>;
    let read: AccessReader;

    const joinWithRule = (rule: string | null = "strong") => {
        database.sqlite.exec(`INSERT INTO "member" VALUES ('m1', 'u1', 'org-1', 'member')`);
        database.sqlite.prepare(`INSERT INTO "organizationSecurity" ("_id", "organizationId", "signInRule") VALUES ('r1', 'org-1', ?)`).run(rule);
    };

    beforeEach(() => {
        now = 1_800_000_000_000;
        database = createSqliteD1(ACCESS_DDL);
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

    describe("the rules about where and when", () => {
        const limit = (fields: { ipRanges?: string; sessionMaxHours?: number }) => {
            joinWithRule(null);
            database.sqlite
                .prepare(`UPDATE "organizationSecurity" SET "ipRanges" = ?, "sessionMaxHours" = ?`)
                .run(fields.ipRanges ?? null, fields.sessionMaxHours ?? null);
        };

        it("judges the address of each request, also while the rows are remembered", async () => {
            limit({ ipRanges: `["203.0.113.0/24"]` });
            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });

            const reads = database.log.length;

            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
            expect(database.log).toHaveLength(reads);
            await expect(read({ ...SESSION, address: "198.51.100.1" })).resolves.toStrictEqual({
                refusals: [{ organizationId: "org-1", organizationName: "Acme", reason: "ip_address" }],
                status: "refused",
            });
            await expect(read({ ...CREDENTIAL, address: "198.51.100.1" })).resolves.toMatchObject({ status: "refused" });
        });

        it("lets an owner in from outside with the second factor the session holds", async () => {
            limit({ ipRanges: `["8.8.8.0/24"]` });
            database.sqlite.exec(`UPDATE "member" SET "role" = 'owner'; UPDATE "user" SET "twoFactorEnabled" = 1`);
            await expect(read(SESSION)).resolves.toMatchObject({ refusals: [{ acceptsSecondFactor: true, reason: "ip_address" }] });

            database.sqlite.prepare(`UPDATE "session" SET "secondFactorKind" = 'totp', "secondFactorAt" = ?`).run(now);
            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
        });

        it("tells how an owner with a fresh passkey sign-in would stand without any second factor", async () => {
            limit({ ipRanges: `["8.8.8.0/24"]` });
            database.sqlite.exec(`UPDATE "member" SET "role" = 'owner'`);
            database.sqlite.prepare(`UPDATE "session" SET "secondFactorKind" = 'passkey', "secondFactorAt" = ?`).run(now);

            await expect(read({ ...SESSION, address: null })).resolves.toStrictEqual({ status: "ok" });
            await expect(read({ ...SESSION, address: null, without: "two_factor" })).resolves.toStrictEqual({ status: "ok" });
            await expect(read({ ...SESSION, address: null, without: "second_factor" })).resolves.toMatchObject({
                refusals: [{ acceptsSecondFactor: true, reason: "ip_address" }],
            });
        });

        it.each(["nonsense", "{}", "null", "[1]"])("lets nobody in by a list it cannot read (%s)", async (ipRanges) => {
            limit({ ipRanges });

            await expect(read(SESSION)).resolves.toMatchObject({ status: "refused" });
        });

        it("ends a sign-in by its own time, else by its session's start, also while the rows are remembered", async () => {
            limit({ sessionMaxHours: 8 });
            database.sqlite.prepare(`UPDATE "session" SET "createdAt" = ?, "expiresAt" = ?`).run(now, now + 100 * 3_600_000);
            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });

            database.sqlite.prepare(`UPDATE "session" SET "authenticatedAt" = ?`).run(now - 8 * 3_600_000 + 5);
            now += FACTS_TTL_MS;
            await expect(read(SESSION)).resolves.toMatchObject({ refusals: [{ reason: "session_expired" }] });

            database.sqlite.prepare(`UPDATE "session" SET "authenticatedAt" = ?`).run(now - 8 * 3_600_000 + 5);
            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
            now += 6;
            await expect(read(SESSION)).resolves.toMatchObject({ status: "refused" });
        });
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

    describe("closed by an organization's directory", () => {
        const close = () => {
            database.sqlite.exec(`INSERT INTO "organizationDomains" VALUES ('d1', 'org-1', 'acme.com')`);
            database.sqlite.exec(`INSERT INTO "scimUsers" VALUES ('c1', 'org-1', 'u1', 'acme.com', 0)`);
        };
        const refusal = { refusals: [{ organizationId: "org-1", organizationName: "Acme", reason: "closed" }], status: "refused" };

        it("refuses every sign-in and credential of the account, a second factor or not, and no other account", async () => {
            close();
            database.sqlite.exec(`UPDATE "user" SET "twoFactorEnabled" = 1`);
            database.sqlite.exec(`UPDATE "session" SET "secondFactorKind" = 'totp'`);
            await expect(read(SESSION)).resolves.toStrictEqual(refusal);
            await expect(read(CREDENTIAL)).resolves.toStrictEqual(refusal);
            await expect(read({ ...CREDENTIAL, userId: "u2" })).resolves.toStrictEqual({ status: "ok" });
        });

        it.each([
            ["the directory lets the person back in", `UPDATE "scimUsers" SET "active" = 1`],
            ["the organization no longer proves the domain", `DELETE FROM "organizationDomains"`],
            ["the organization is gone", `DELETE FROM "organization"`],
            ["the account is an administrator's of the installation", `UPDATE "user" SET "role" = 'admin'`],
        ])("holds no longer when %s", async (_name, sql) => {
            close();
            database.sqlite.exec(sql);
            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
        });

        it("does not stop an administrator who acts as the person", async () => {
            close();
            database.sqlite.exec(`UPDATE "session" SET "impersonatedBy" = 'support'`);
            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
        });
    });

    describe("with the organization's own single sign-on", () => {
        const connect = (domains = "acme.com,acme.de") => {
            database.sqlite.prepare(`INSERT INTO "ssoProvider" VALUES ('p1', 'org-1', 'org-sso-1', ?, 1)`).run(domains);
        };

        it("asks a member with a covered address for it, and tells which provider", async () => {
            joinWithRule("sso");
            connect();
            database.sqlite.exec(`UPDATE "user" SET "twoFactorEnabled" = 1`);
            database.sqlite.exec(`UPDATE "session" SET "secondFactorKind" = 'totp'`);
            await expect(read(SESSION)).resolves.toStrictEqual({
                refusals: [{ organizationId: "org-1", organizationName: "Acme", providerId: "org-sso-1", reason: "sso" }],
                status: "refused",
            });

            database.sqlite.exec(`UPDATE "session" SET "ssoOrganizationId" = 'org-other'`);
            await expect(read(SESSION)).resolves.toMatchObject({ status: "refused" });

            database.sqlite.exec(`UPDATE "session" SET "ssoOrganizationId" = 'org-1'`);
            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
        });

        it("lets an owner in with a second factor", async () => {
            joinWithRule("sso");
            connect();
            database.sqlite.exec(`UPDATE "member" SET "role" = 'owner'`);
            await expect(read(SESSION)).resolves.toMatchObject({ refusals: [{ reason: "sso" }] });

            database.sqlite.exec(`UPDATE "session" SET "secondFactorKind" = 'passkey'`);
            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
        });

        it.each([
            ["its address is outside the domains", () => connect("acme.de")],
            ["no provider is connected", () => {}],
            [
                "the domain is not proved any more",
                () => {
                    connect();
                    database.sqlite.exec(`UPDATE "ssoProvider" SET "domainVerified" = 0`);
                },
            ],
        ])("asks a member for a second factor instead when %s", async (_name, arrange) => {
            joinWithRule("sso");
            arrange();
            await expect(read(SESSION)).resolves.toMatchObject({ refusals: [{ reason: "two_factor_setup" }], status: "refused" });

            database.sqlite.exec(`UPDATE "session" SET "secondFactorKind" = 'passkey'`);
            await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
        });

        it("judges a credential by a link to that provider, not to another organization's", async () => {
            joinWithRule("sso");
            connect();
            database.sqlite.exec(`INSERT INTO "account" VALUES ('a1', 'u1', 'org-sso-other'), ('a2', 'u1', 'google')`);
            await expect(read(CREDENTIAL)).resolves.toMatchObject({ refusals: [{ providerId: "org-sso-1", reason: "sso" }], status: "refused" });

            database.sqlite.exec(`INSERT INTO "account" VALUES ('a3', 'u1', 'org-sso-1')`);
            await expect(read(CREDENTIAL)).resolves.toStrictEqual({ status: "ok" });
        });
    });

    it("answers how a sign-in would stand with two-factor off, past what it remembers", async () => {
        joinWithRule();
        database.sqlite.exec(`UPDATE "user" SET "twoFactorEnabled" = 1`);
        database.sqlite.exec(`UPDATE "session" SET "secondFactorKind" = 'totp'`);
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
        await expect(read({ ...SESSION, without: "two_factor" })).resolves.toMatchObject({ status: "refused" });
        await expect(read(SESSION)).resolves.toStrictEqual({ status: "ok" });
    });

    it("throws rather than answers when the database cannot", async () => {
        database.sqlite.exec(`DROP TABLE "organizationSecurity"`);

        await expect(read(SESSION)).rejects.toBeInstanceOf(AccessUnavailableError);
    });

    it("shares one reader per binding", () => {
        expect(accessReaderFor(database)).toBe(accessReaderFor(database));
        expect(accessReaderFor(database)).not.toBe(accessReaderFor(createSqliteD1(ACCESS_DDL)));
    });
});
