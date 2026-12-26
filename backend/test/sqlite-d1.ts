import { DatabaseSync } from "node:sqlite";

import type { D1PreparedStatementLike } from "@lunora/d1";

/** The slice of D1 that raw readers use (`prepare`, `bind`, `first`, `all`, `run`), over a real in-memory SQLite. */
export const createSqliteD1 = (ddl: string) => {
    const sqlite = new DatabaseSync(":memory:");
    const log: string[] = [];

    sqlite.exec(ddl);

    const statement = (sql: string, values: unknown[]): D1PreparedStatementLike => {
        const prepared = sqlite.prepare(sql);

        return {
            all: async <T>() => {
                log.push(sql);

                return { results: prepared.all(...(values as never[])) as T[], success: true };
            },
            bind: (...next: unknown[]) => statement(sql, next),
            first: async <T>() => {
                log.push(sql);

                return (prepared.get(...(values as never[])) ?? null) as T | null;
            },
            raw: async () => [],
            run: async () => {
                log.push(sql);
                prepared.run(...(values as never[]));

                return { success: true };
            },
        };
    };

    return { log, prepare: (sql: string): D1PreparedStatementLike => statement(sql, []), sqlite };
};

/** The columns the Worker's access reader asks for (`organization-security/access-reader.ts`), with one person, one organization and no rule. */
export const ACCESS_DDL = `
CREATE TABLE "user" ("id" TEXT PRIMARY KEY, "email" TEXT, "role" TEXT, "banned" INTEGER, "banExpires" REAL, "banReason" TEXT, "twoFactorEnabled" INTEGER);
CREATE TABLE "session" ("id" TEXT PRIMARY KEY, "userId" TEXT, "expiresAt" REAL, "impersonatedBy" TEXT, "signInMethod" TEXT, "secondFactorKind" TEXT, "ssoOrganizationId" TEXT, "createdAt" REAL DEFAULT 0, "authenticatedAt" REAL, "secondFactorAt" REAL);
CREATE TABLE "member" ("id" TEXT PRIMARY KEY, "userId" TEXT, "organizationId" TEXT, "role" TEXT);
CREATE TABLE "organization" ("id" TEXT PRIMARY KEY, "name" TEXT);
CREATE TABLE "organizationSecurity" ("_id" TEXT PRIMARY KEY, "organizationId" TEXT, "signInRule" TEXT, "ipRanges" TEXT, "sessionMaxHours" REAL);
CREATE TABLE "passkey" ("id" TEXT PRIMARY KEY, "userId" TEXT);
CREATE TABLE "account" ("id" TEXT PRIMARY KEY, "userId" TEXT, "providerId" TEXT);
CREATE TABLE "ssoProvider" ("id" TEXT PRIMARY KEY, "organizationId" TEXT, "providerId" TEXT, "domain" TEXT, "domainVerified" INTEGER);
CREATE TABLE "organizationDomains" ("id" TEXT PRIMARY KEY, "organizationId" TEXT, "verifiedDomain" TEXT);
CREATE TABLE "scimUsers" ("_id" TEXT PRIMARY KEY, "organizationId" TEXT, "userId" TEXT, "domain" TEXT, "active" INTEGER);
INSERT INTO "user" ("id", "email") VALUES ('u1', 'ada@acme.com'), ('u2', 'eve@acme.com');
INSERT INTO "organization" VALUES ('org-1', 'Acme');
`;
