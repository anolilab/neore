/**
 * Whether a caller may use the account they signed in to, for the Worker: every RPC, HTTP route, live-query socket, ticket
 * and API key asks here before anything runs (`src/server.ts`), and better-auth's own routes ask through
 * `auth/organization-access-guard.ts`. Read raw from D1, because neither place has a `ctx.db`.
 *
 * It also ends what a bearer token used to outlive: a JWT is good for 15 minutes, but the session it names is read here, so
 * a sign-out, a revoked session or a removed account stops it within {@link FACTS_TTL_MS}.
 */
import type { D1DatabaseLike } from "@lunora/d1";

import { isOwnerRole } from "../auth/lib/owner-role";
import { domainOfEmail } from "./domain-name";
import type { AccessRefusal, OrganizationRules, SignIn, Use } from "./rules";
import { INSTALLATION_SSO_METHOD, judgeSignIn, SIGN_IN_RULES } from "./rules";
import { SSO_PROVIDER_PREFIX } from "./sso-provider";

type AccessDatabase = Pick<D1DatabaseLike, "prepare">;

/** How long one isolate reuses what it read of a sign-in that passed. A refusal is always judged on a fresh read. */
export const FACTS_TTL_MS = 10_000;

const FACTS_MAX = 5000;

/** The rows could not be read: a 503, never an answer about the caller. */
export class AccessUnavailableError extends Error {
    public readonly code = "SERVICE_UNAVAILABLE";

    public readonly status = 503;

    public constructor(cause: unknown) {
        super("Try again shortly", { cause });
        this.name = "AccessUnavailableError";
    }
}

export type AccessVerdict =
    | { reason?: string; status: "banned" }
    | { refusals: AccessRefusal[]; status: "refused" }
    /** The session the caller's token names no longer exists or has expired. */
    | { status: "gone" }
    | { status: "ok" };

/**
 * Who asks: a session (a web sign-in, or an app's grant) by its row id, or a credential of the account that has none. And from where, by
 * `Use["address"]` (`rules.ts`): there is no default, so a new caller has to say.
 */
export type AccessSubject = Pick<Use, "address"> &
    (
        | { kind: "credential"; userId: string }
        /**
         * `without` asks how the sign-in would stand once the person turned two-factor off (`two_factor`), or had no second factor at all, whatever
         * this sign-in proved (`second_factor`).
         */
        | { kind: "session"; sessionId: string; userId: string; without?: "second_factor" | "two_factor" }
    );

interface AccountRow {
    banExpires: number | string | null;
    banned: boolean | number | null;
    banReason: string | null;
    /** The organization whose directory closed the account: `{ id, name }` as JSON. */
    closedBy: string | null;
    email: string;
    role: string | null;
    twoFactorEnabled: boolean | number | null;
}

interface SessionRow extends AccountRow {
    authenticatedAt: number | null;
    createdAt: number | string;
    expiresAt: number | string;
    impersonatedBy: string | null;
    secondFactorAt: number | null;
    secondFactorKind: string | null;
    signInMethod: string | null;
    ssoOrganizationId: string | null;
}

interface CredentialRow extends AccountRow {
    hasInstallationSso: number;
    hasPasskey: number;
    ssoProviderIds: string | null;
}

interface RulesRow {
    /** A JSON array. */
    ipRanges: string | null;
    organizationId: string;
    organizationName: string;
    role: string;
    sessionMaxHours: number | null;
    signInRule: string | null;
    ssoDomains: string | null;
    ssoProviderId: string | null;
}

export interface Facts {
    account: {
        banExpires?: number;
        banned: boolean;
        banReason?: string;
        closedBy?: { organizationId: string; organizationName: string };
        emailDomain?: string;
        isInstallationAdmin?: boolean;
        twoFactorEnabled: boolean;
    };
    /** Unset for a credential, whose own store checked its lifetime. */
    expiresAt?: number;
    rules: OrganizationRules[];
    signIn: SignIn;
}

/** A stored time: epoch milliseconds, or the ISO text older rows still hold (`auth/lib/convert-auth-dates.ts`). */
const timeOf = (value: number | string): number => (typeof value === "number" ? value : Date.parse(value));

/**
 * A directory's closed user with this account, while the organization is there and still proves the domain of the address. An administrator of
 * the installation is no organization's to close.
 */
const CLOSED_BY_SQL = `(SELECT json_object('id', o."id", 'name', o."name") FROM "scimUsers" c JOIN "organization" o ON o."id" = c."organizationId" JOIN "organizationDomains" d ON d."organizationId" = c."organizationId" AND d."verifiedDomain" = c."domain" WHERE c."userId" = u."id" AND c."active" = 0 AND u."role" IS NOT 'admin' LIMIT 1) AS "closedBy"`;

const ACCOUNT_COLUMNS = `${CLOSED_BY_SQL}, u."banned", u."banExpires", u."banReason", u."email", u."role", u."twoFactorEnabled"`;

const SESSION_SQL = `SELECT s."expiresAt", s."createdAt", s."authenticatedAt", s."impersonatedBy", s."signInMethod", s."secondFactorAt", s."secondFactorKind", s."ssoOrganizationId", ${ACCOUNT_COLUMNS} FROM "session" s JOIN "user" u ON u."id" = s."userId" WHERE s."id" = ? AND s."userId" = ? LIMIT 1`;

const CREDENTIAL_SQL = `SELECT ${ACCOUNT_COLUMNS}, EXISTS (SELECT 1 FROM "passkey" p WHERE p."userId" = u."id") AS "hasPasskey", EXISTS (SELECT 1 FROM "account" a WHERE a."userId" = u."id" AND a."providerId" = '${INSTALLATION_SSO_METHOD}') AS "hasInstallationSso", (SELECT group_concat(a."providerId") FROM "account" a WHERE a."userId" = u."id" AND a."providerId" LIKE '${SSO_PROVIDER_PREFIX}%') AS "ssoProviderIds" FROM "user" u WHERE u."id" = ? LIMIT 1`;

const RULES_SQL = `SELECT r."organizationId", r."signInRule", r."ipRanges", r."sessionMaxHours", o."name" AS "organizationName", m."role", p."providerId" AS "ssoProviderId", p."domain" AS "ssoDomains" FROM "member" m JOIN "organizationSecurity" r ON r."organizationId" = m."organizationId" JOIN "organization" o ON o."id" = m."organizationId" LEFT JOIN "ssoProvider" p ON p."organizationId" = m."organizationId" AND p."domainVerified" = 1 WHERE m."userId" = ?`;

const closedByOf = (stored: string): { organizationId: string; organizationName: string } => {
    const { id, name } = JSON.parse(stored) as { id: string; name: string };

    return { organizationId: id, organizationName: name };
};

const accountOf = (row: AccountRow): Facts["account"] => {
    return {
        banned: Boolean(row.banned),
        emailDomain: domainOfEmail(row.email),
        isInstallationAdmin: row.role === "admin",
        twoFactorEnabled: Boolean(row.twoFactorEnabled),
        ...(row.banExpires !== null && { banExpires: timeOf(row.banExpires) }),
        ...(row.banReason !== null && { banReason: row.banReason }),
        ...(row.closedBy !== null && { closedBy: closedByOf(row.closedBy) }),
    };
};

export const ruleOf = (stored: string | null): OrganizationRules["signInRule"] => {
    if (stored === null) {
        return undefined;
    }

    // A value this build does not know (a newer one wrote it) asks for the most this one can check.
    return SIGN_IN_RULES.find((rule) => rule === stored) ?? "strong";
};

/** A stored list this build cannot read lets nobody in. */
const rangesOf = (stored: string): string[] => {
    try {
        const ranges = JSON.parse(stored) as unknown;

        return Array.isArray(ranges) ? ranges.filter((range) => typeof range === "string") : [];
    } catch {
        return [];
    }
};

const readFacts = async (database: AccessDatabase, subject: AccessSubject): Promise<Facts | null> => {
    const rules = database.prepare(RULES_SQL).bind(subject.userId).all<RulesRow>();

    if (subject.kind === "session") {
        const [row, ruleRows] = await Promise.all([database.prepare(SESSION_SQL).bind(subject.sessionId, subject.userId).first<SessionRow>(), rules]);

        return row === null
            ? null
            : {
                  account: accountOf(row),
                  expiresAt: timeOf(row.expiresAt),
                  rules: ruleRows.results.map((ruleRow) => rulesOf(ruleRow)),
                  signIn: {
                      impersonated: Boolean(row.impersonatedBy),
                      kind: "session",
                      // An older session has no time of its own: its row's start is when it was made.
                      startedAt: row.authenticatedAt ?? timeOf(row.createdAt),
                      ...(row.secondFactorAt !== null && { secondFactorAt: row.secondFactorAt }),
                      ...((row.secondFactorKind === "passkey" || row.secondFactorKind === "totp") && { secondFactorKind: row.secondFactorKind }),
                      ...(row.signInMethod !== null && { signInMethod: row.signInMethod }),
                      ...(row.ssoOrganizationId !== null && { ssoOrganizationId: row.ssoOrganizationId }),
                  },
              };
    }

    const [row, ruleRows] = await Promise.all([database.prepare(CREDENTIAL_SQL).bind(subject.userId).first<CredentialRow>(), rules]);

    return row === null
        ? null
        : {
              account: accountOf(row),
              rules: ruleRows.results.map((ruleRow) => rulesOf(ruleRow)),
              signIn: {
                  hasInstallationSso: Boolean(row.hasInstallationSso),
                  hasPasskey: Boolean(row.hasPasskey),
                  kind: "credential",
                  ssoProviderIds: row.ssoProviderIds?.split(",") ?? [],
              },
          };
};

const rulesOf = (row: RulesRow): OrganizationRules => {
    const signInRule = ruleOf(row.signInRule);

    return {
        isOwner: isOwnerRole(row.role),
        organizationId: row.organizationId,
        organizationName: row.organizationName,
        ...(row.ipRanges !== null && { ipRanges: rangesOf(row.ipRanges) }),
        ...(row.sessionMaxHours !== null && { sessionMaxHours: row.sessionMaxHours }),
        ...(signInRule !== undefined && { signInRule }),
        ...(row.ssoProviderId !== null && row.ssoDomains !== null && { sso: { domains: row.ssoDomains.split(","), providerId: row.ssoProviderId } }),
    };
};

/** A credential has no end here. An end that could not be read is over. */
const isLive = (expiresAt: number | undefined, now: number): boolean => expiresAt === undefined || expiresAt > now;

/** A suspension without an end, or with one that cannot be read, holds. */
const hasEnded = (end: number | undefined, now: number): boolean => end !== undefined && end < now;

export const judgeFacts = (facts: Facts | null, use: Use): AccessVerdict => {
    const { now } = use;

    if (facts === null || !isLive(facts.expiresAt, now)) {
        return { status: "gone" };
    }

    const { account } = facts;

    if (account.banned && !hasEnded(account.banExpires, now)) {
        return { status: "banned", ...(account.banReason !== undefined && { reason: account.banReason }) };
    }

    const refusals = judgeSignIn(facts.rules, facts.signIn, account, use);

    return refusals.length > 0 ? { refusals, status: "refused" } : { status: "ok" };
};

export type AccessReader = (subject: AccessSubject) => Promise<AccessVerdict>;

/** The reader over one D1 binding, with its per-isolate memory. Throws {@link AccessUnavailableError} when D1 cannot answer. */
export const createAccessReader = (database: AccessDatabase, now: () => number = Date.now): AccessReader => {
    const cache = new Map<string, { facts: Facts; readAt: number }>();

    return async (subject) => {
        // The rows are remembered, the address is not: it is another question with every request.
        const useNow = (): Use => {
            return { address: subject.address, now: now() };
        };
        const key = subject.kind === "session" ? `s\n${subject.sessionId}\n${subject.userId}` : `c\n${subject.userId}`;
        const without = subject.kind === "session" ? subject.without : undefined;
        const hit = without ? undefined : cache.get(key);

        if (hit !== undefined && hit.readAt + FACTS_TTL_MS > now()) {
            const verdict = judgeFacts(hit.facts, useNow());

            if (verdict.status === "ok") {
                return verdict;
            }
        }

        let facts: Facts | null;

        try {
            facts = await readFacts(database, subject);
        } catch (error) {
            throw new AccessUnavailableError(error);
        }

        if (without) {
            const signIn: SignIn | undefined =
                without === "second_factor" && facts?.signIn.kind === "session"
                    ? { ...facts.signIn, secondFactorAt: undefined, secondFactorKind: undefined }
                    : facts?.signIn;

            return judgeFacts(facts && signIn ? { ...facts, account: { ...facts.account, twoFactorEnabled: false }, signIn } : null, useNow());
        }

        const verdict = judgeFacts(facts, useNow());

        cache.delete(key);

        if (facts !== null && verdict.status === "ok") {
            if (cache.size >= FACTS_MAX) {
                cache.clear();
            }

            cache.set(key, { facts, readAt: now() });
        }

        return verdict;
    };
};

const readers = new WeakMap<object, AccessReader>();

/** The one reader of a binding, so every caller in an isolate shares its memory. */
export const accessReaderFor = (database: AccessDatabase): AccessReader => {
    const known = readers.get(database);

    if (known) {
        return known;
    }

    const reader = createAccessReader(database);

    readers.set(database, reader);

    return reader;
};
