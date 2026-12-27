/**
 * What an organization's sign-in rule needs from better-auth (`organization-security/`):
 *
 * - every session records how it was made (`signInMethod`, `authenticatedAt`) and whether a second factor was proved in it
 *   (`secondFactorAt`, `secondFactorKind`). better-auth asks for the second factor on password sign-in only, so a magic
 *   link, an emailed code, a social account or a passkey starts a session that has not shown one;
 * - a session an organization refuses can use only the routes that let the person comply, leave or sign out
 *   ({@link OPEN_PATHS}, an allow-list: a route added later is closed to it);
 * - a code confirmed inside an existing session (the step-up) counts toward the same lockout as at sign-in, which
 *   better-auth itself applies only at sign-in;
 * - an account without a password can set two-factor up (`twoFactor({ allowPasswordless: true })`), and what its password
 *   would have protected asks for a recent sign-in or a proved second factor instead.
 */
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";

import type { AccessReader, AccessVerdict } from "../organization-security/access-reader";
import { FRESH_PROOF_WINDOW_MS } from "../organization-security/fresh-proof";
import { addressOfRequest } from "../organization-security/request-address";
import { accessRefusalMessage, INSTALLATION_SSO_METHOD, ORGANIZATION_ACCESS_REFUSED } from "../organization-security/rules";
import type { AccessRefusal, SecondFactorKind } from "../organization-security/rules";
import { organizationOfProvider, SSO_OIDC_CALLBACK_PATH, SSO_SAML_CALLBACK_PATH, ssoProviderOf } from "./organization-sso";

/** Setting up two-factor without a password asks for a sign-in this recent: a session left open somewhere cannot do it. */
export const PASSWORDLESS_SETUP_WINDOW_MS = 15 * 60 * 1000;

export const RECENT_SIGN_IN_REQUIRED = "RECENT_SIGN_IN_REQUIRED";
export const SECOND_FACTOR_REQUIRED = "SECOND_FACTOR_REQUIRED";
export const TWO_FACTOR_REQUIRED_BY_ORGANIZATION = "TWO_FACTOR_REQUIRED_BY_ORGANIZATION";
export const OWNER_NEEDS_SECOND_FACTOR = "OWNER_NEEDS_SECOND_FACTOR";

/** better-auth's own numbers for the sign-in lockout (`verify-two-factor`), so both paths lock alike. */
const MAX_FAILED_CODES = 10;
const LOCKOUT_MS = 15 * 60 * 1000;

/** The fields a session carries about how it was made. Written by the server only (`input: false`). */
export const SESSION_PROOF_FIELDS = {
    authenticatedAt: { input: false, required: false, type: "number" },
    secondFactorAt: { input: false, required: false, type: "number" },
    secondFactorKind: { input: false, required: false, type: "string" },
    signInMethod: { input: false, required: false, type: "string" },
    ssoOrganizationId: { input: false, required: false, type: "string" },
} as const;

export interface SessionProof {
    authenticatedAt?: number;
    secondFactorAt?: number;
    secondFactorKind?: SecondFactorKind;
    signInMethod?: string;
    /** The organization whose own identity provider made the sign-in. */
    ssoOrganizationId?: string;
}

const SECOND_FACTOR_PATHS: ReadonlySet<string> = new Set(["/two-factor/verify-backup-code", "/two-factor/verify-otp", "/two-factor/verify-totp"]);

const LEAVE_PATH = "/organization/leave";

const TWO_FACTOR_SETUP_PATH = "/two-factor/enable";

const PASSKEY_SIGN_IN_PATH = "/passkey/verify-authentication";

const METHOD_BY_PATH: Readonly<Record<string, string>> = {
    "/magic-link/verify": "magic_link",
    "/sign-in/anonymous": "guest",
    "/sign-in/email": "password",
    "/sign-in/email-otp": "email_otp",
    "/sign-in/social": "social",
    "/sign-up/email": "password",
    // Only reached with a password, which is what better-auth asks a code after.
    "/two-factor/verify-backup-code": "password",
    "/two-factor/verify-otp": "password",
    "/two-factor/verify-totp": "password",
    "/verify-email": "email_link",
    [PASSKEY_SIGN_IN_PATH]: "passkey",
    [SSO_OIDC_CALLBACK_PATH]: "sso",
    [SSO_SAML_CALLBACK_PATH]: "sso",
};

/** The method of a sign-in route, by better-auth's own path for it; `undefined` for a route that signs nobody in. */
export const signInMethodOf = (path: string | undefined, providerId: unknown): string | undefined => {
    if (path === "/callback/:id") {
        return providerId === INSTALLATION_SSO_METHOD ? INSTALLATION_SSO_METHOD : "social";
    }

    return path === undefined ? undefined : METHOD_BY_PATH[path];
};

const proofOf = (session: Record<string, unknown> | undefined): SessionProof => {
    if (!session) {
        return {};
    }

    const { authenticatedAt, secondFactorAt, secondFactorKind, signInMethod, ssoOrganizationId } = session;

    return {
        ...(typeof authenticatedAt === "number" && { authenticatedAt }),
        ...(typeof secondFactorAt === "number" && { secondFactorAt }),
        ...((secondFactorKind === "passkey" || secondFactorKind === "totp") && { secondFactorKind }),
        ...(typeof signInMethod === "string" && { signInMethod }),
        ...(typeof ssoOrganizationId === "string" && { ssoOrganizationId }),
    };
};

/** A session from before the time of its sign-in was kept: the start of its row. */
const startOf = ({ createdAt }: Record<string, unknown>): number | undefined => {
    const start = createdAt instanceof Date || typeof createdAt === "number" || typeof createdAt === "string" ? new Date(createdAt).getTime() : NaN;

    return Number.isNaN(start) ? undefined : start;
};

/**
 * How a session about to be written was made. A session that already carries its proof (an app's grant, which inherits the
 * approving sign-in's; a session better-auth replaces) keeps it. One made by no sign-in route (a password change that ends the
 * others) continues the person's current session. Anything else proves nothing.
 */
export const proofForNewSession = (
    data: Record<string, unknown>,
    context: {
        currentSession?: Record<string, unknown>;
        now: number;
        passkeyCheckedPerson: boolean;
        path?: string;
        providerId?: unknown;
        ssoOrganizationId?: string;
    },
): SessionProof => {
    const { currentSession, now, passkeyCheckedPerson, path, providerId, ssoOrganizationId } = context;
    const carried = proofOf(data);
    const secondFactor: SessionProof = path !== undefined && SECOND_FACTOR_PATHS.has(path) ? { secondFactorAt: now, secondFactorKind: "totp" } : {};

    if (data.impersonatedBy) {
        return { authenticatedAt: now, signInMethod: "impersonation" };
    }

    if (carried.authenticatedAt !== undefined) {
        return { ...carried, ...secondFactor };
    }

    const signInMethod = signInMethodOf(path, providerId);
    const continued =
        currentSession !== undefined && currentSession.userId === data.userId
            ? { authenticatedAt: startOf(currentSession), ...proofOf(currentSession), ...secondFactor }
            : undefined;

    // A code entered in an open session (setting two-factor up replaces it) is no new sign-in: it does not make an old one young.
    if (signInMethod === undefined || (continued && secondFactor.secondFactorAt !== undefined)) {
        return continued ?? {};
    }

    return {
        authenticatedAt: now,
        signInMethod,
        ...secondFactor,
        ...(signInMethod === "sso" && ssoOrganizationId !== undefined && { ssoOrganizationId }),
        ...(path === PASSKEY_SIGN_IN_PATH && passkeyCheckedPerson && { secondFactorAt: now, secondFactorKind: "passkey" as const }),
    };
};

/**
 * What a session an organization refuses may still call: prove more, set two-factor up, leave the organization, sign out, or sign
 * in again as someone else. Prefixes end in `/`.
 */
const OPEN_PATHS: ReadonlyArray<string> = [
    "/admin/stop-impersonating",
    "/callback/",
    // The desktop app trades its code for a new sign-in here, whatever cookie it still holds.
    "/client-grant/cookie",
    "/email-otp/",
    "/error",
    "/get-session",
    "/jwks",
    "/magic-link/verify",
    "/oauth2/callback/",
    "/ok",
    LEAVE_PATH,
    "/passkey/generate-authenticate-options",
    "/passkey/verify-authentication",
    "/request-password-reset",
    "/reset-password",
    "/reset-password/",
    "/send-verification-email",
    "/sign-in-methods",
    "/sign-in/",
    "/sign-out",
    "/sign-up/",
    "/sso/callback/",
    "/sso/saml2/sp/acs/",
    // The token itself opens nothing: the Worker judges the session it names on every use (`src/server.ts`).
    "/token",
    TWO_FACTOR_SETUP_PATH,
    "/two-factor/verify-backup-code",
    "/two-factor/verify-totp",
    "/verify-email",
];

export const isOpenToRefusedSession = (path: string): boolean => OPEN_PATHS.some((open) => (open.endsWith("/") ? path.startsWith(open) : path === open));

/**
 * Open to a refused session, unless it is refused for where it is used or how old it is: a member who leaves is held to nothing, and an owner with
 * a second factor may come in from anywhere, so whoever holds a stolen sign-in would do the one or set up the other.
 */
const WAYS_AROUND: ReadonlySet<string> = new Set([LEAVE_PATH, TWO_FACTOR_SETUP_PATH]);

const refuse = (code: string, message: string): APIError => new APIError("FORBIDDEN", { code, message });

const isAboutUse = ({ reason }: AccessRefusal): boolean => reason === "ip_address" || reason === "session_expired";

const refuseWaysAround = (verdict: AccessVerdict): void => {
    const refusal = verdict.status === "refused" ? verdict.refusals.find((candidate) => isAboutUse(candidate)) : undefined;

    if (refusal) {
        throw refuse(ORGANIZATION_ACCESS_REFUSED, accessRefusalMessage(refusal));
    }
};

/**
 * A member is not the organization's to keep: whoever proves a second factor now is not a thief with a sign-in, and may go from wherever they are.
 * One who has none asks an owner, or support.
 */
const mayLeaveFromOutside = (verdict: AccessVerdict, { session, user }: SessionData): boolean => {
    if (verdict.status !== "refused" || verdict.refusals.some(({ reason }) => reason === "session_expired")) {
        return false;
    }

    const { secondFactorAt, secondFactorKind } = proofOf(session);
    const isProved = secondFactorKind === "passkey" || (secondFactorKind === "totp" && Boolean(user.twoFactorEnabled));

    if (isProved && Date.now() - (secondFactorAt ?? 0) <= FRESH_PROOF_WINDOW_MS) {
        return true;
    }

    if (user.twoFactorEnabled && verdict.refusals.some(({ reason }) => reason === "ip_address")) {
        throw refuse(SECOND_FACTOR_REQUIRED, "Confirm a two-factor code first.");
    }

    return false;
};

/** What a password protects on an account that has one. */
const TWO_FACTOR_SECRET_PATHS: ReadonlySet<string> = new Set([
    "/two-factor/disable",
    "/two-factor/generate-backup-codes",
    "/two-factor/get-totp-uri",
    "/two-factor/view-backup-codes",
]);

interface SessionData {
    session: Record<string, unknown> & { createdAt: Date | number | string; id: string; token: string; userId: string };
    user: Record<string, unknown> & { id: string; twoFactorEnabled?: boolean | null };
}

interface TwoFactorRow {
    id: string;
    lockedUntil?: Date | number | string | null;
    verified?: boolean | null;
}

interface Condition {
    field: string;
    operator?: "lte";
    value: unknown;
}

interface GuardAdapter {
    findMany: (input: { limit: number; model: string; where: Condition[] }) => Promise<unknown[]>;
    findOne: (input: { model: string; where: Condition[] }) => Promise<unknown>;
    incrementOne: (input: { increment: Record<string, number>; model: string; set?: Record<string, unknown>; where: Condition[] }) => Promise<unknown>;
}

/** A call our own code makes in process has no request: the door it came through has asked already. */
const addressOf = async (request: Request | undefined): Promise<string | null | undefined> => request && (await addressOfRequest(request));

/** The sign-ins whose passkey checked the person (PIN, face or finger), not only that it was present. */
const checkedByPasskey = new WeakSet<Request>();

/** `authentication.afterVerification` of `passkey()`: remembers, for this request only, that the authenticator verified the person. */
export const rememberPasskeyVerification = ({
    ctx,
    verification,
}: {
    ctx: { request?: Request };
    verification: { authenticationInfo?: { userVerified?: boolean } };
}): void => {
    if (ctx.request && verification.authenticationInfo?.userVerified === true) {
        checkedByPasskey.add(ctx.request);
    }
};

/** Whether a password guards the account, by the test better-auth applies (`shouldRequirePassword`): a credential row without a password asks for none, so it counts as none here too. */
const hasPassword = async (adapter: GuardAdapter, userId: string): Promise<boolean> => {
    const account = (await adapter.findOne({
        model: "account",
        where: [
            { field: "userId", value: userId },
            { field: "providerId", value: "credential" },
        ],
    })) as { password?: string | null } | null;

    return Boolean(account?.password);
};

/** How many passkeys the account has, as far as one or more matters. */
const passkeysOf = async (adapter: GuardAdapter, userId: string): Promise<number> => {
    const passkeys = await adapter.findMany({ limit: 2, model: "passkey", where: [{ field: "userId", value: userId }] });

    return passkeys.length;
};

const twoFactorOf = async (adapter: GuardAdapter, userId: string): Promise<TwoFactorRow | null> =>
    (await adapter.findOne({ model: "twoFactor", where: [{ field: "userId", value: userId }] })) as TwoFactorRow | null;

/**
 * Counts a code before it is checked, so guesses sent at once cannot all pass the test of a count none of them has raised yet.
 * The success handler puts the count back to zero.
 */
const countStepUpAttempt = async (adapter: GuardAdapter, row: TwoFactorRow, now: number): Promise<void> => {
    const tooMany = new APIError("TOO_MANY_REQUESTS", { code: "ACCOUNT_TEMPORARILY_LOCKED", message: "Too many wrong codes. Try again in 15 minutes." });
    const lockedUntil = row.lockedUntil ? new Date(row.lockedUntil).getTime() : 0;

    if (lockedUntil > now) {
        throw tooMany;
    }

    const where = [{ field: "id", value: row.id }];

    // A lock that ran out starts a new count, once: the condition is on the lock itself, so of several attempts that all read the old
    // one only the first clears it, and every one of them is counted by the increment below.
    if (lockedUntil > 0) {
        await adapter.incrementOne({
            increment: {},
            model: "twoFactor",
            set: { failedVerificationCount: 0, lockedUntil: null },
            where: [...where, { field: "lockedUntil", operator: "lte", value: new Date(now) }],
        });
    }

    const counted = (await adapter.incrementOne({ increment: { failedVerificationCount: 1 }, model: "twoFactor", where })) as {
        failedVerificationCount?: number | null;
    } | null;

    if ((counted?.failedVerificationCount ?? 0) > MAX_FAILED_CODES) {
        await adapter.incrementOne({ increment: {}, model: "twoFactor", set: { lockedUntil: new Date(now + LOCKOUT_MS) }, where });

        throw tooMany;
    }
};

export interface AccessGuardOptions {
    /** Tells the account's address that two-factor was turned on or off. Whoever did it may not be the person it belongs to. */
    onTwoFactorChanged?: (change: { email: string; enabled: boolean; headers?: Headers; userId: string }) => Promise<void>;
    /** The Worker's reader (`organization-security/access-reader.ts`). Without it (options built with no database, in tests) sessions still record their proof and nothing is refused. */
    read?: AccessReader;
}

export const organizationAccessGuard = ({ onTwoFactorChanged, read }: AccessGuardOptions = {}) => {
    /** The session a step-up was asked in, by request: after the handler ran, a replaced session is no longer the one asked. */
    const stepUps = new WeakMap<Request, { isSetup: boolean; session: SessionData }>();

    const verdictOn = async (session: SessionData, request: Request | undefined): Promise<AccessVerdict> =>
        read ? await read({ address: await addressOf(request), kind: "session", sessionId: session.session.id, userId: session.user.id }) : { status: "ok" };

    /** Refuses to take the last second factor of an owner whose organization lists addresses: it is their only way in once they are at another one. */
    const keepOwnersWayIn = async ({ session, user }: SessionData): Promise<void> => {
        const verdict = read && (await read({ address: null, kind: "session", sessionId: session.id, userId: user.id, without: "second_factor" }));
        const listed =
            verdict?.status === "refused" ? verdict.refusals.find((refusal) => refusal.reason === "ip_address" && refusal.acceptsSecondFactor) : undefined;

        if (listed) {
            throw refuse(
                OWNER_NEEDS_SECOND_FACTOR,
                `${listed.organizationName} allows access only from its own addresses. As its owner you need two-factor or a passkey to get in from elsewhere.`,
            );
        }
    };

    const sessionOf = async (ctx: Parameters<typeof getSessionFromCtx>[0]): Promise<SessionData | null> =>
        (await getSessionFromCtx(ctx, { disableCookieCache: true })) as unknown as SessionData | null;

    return {
        hooks: {
            after: [
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const stepUp = ctx.request ? stepUps.get(ctx.request) : undefined;

                        if (!stepUp || ctx.context.returned instanceof APIError) {
                            return;
                        }

                        const adapter = ctx.context.adapter as unknown as GuardAdapter;
                        const { isSetup, session } = stepUp;
                        const row = await twoFactorOf(adapter, session.user.id);

                        if (row) {
                            await adapter.incrementOne({
                                increment: {},
                                model: "twoFactor",
                                set: { failedVerificationCount: 0, lockedUntil: null },
                                where: [{ field: "id", value: row.id }],
                            });
                        }

                        // First-time setup replaces the session, whose create hook recorded the factor: this row is then gone.
                        await ctx.context.internalAdapter.updateSession(session.session.token, { secondFactorAt: Date.now(), secondFactorKind: "totp" });

                        if (isSetup) {
                            await onTwoFactorChanged?.({
                                email: String(session.user.email),
                                enabled: true,
                                headers: ctx.request?.headers,
                                userId: session.user.id,
                            });
                        }
                    }),
                    matcher: (ctx) => SECOND_FACTOR_PATHS.has(ctx.path ?? ""),
                },
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const user = ctx.context.session?.user;

                        if (user && !(ctx.context.returned instanceof APIError)) {
                            await onTwoFactorChanged?.({ email: user.email, enabled: false, headers: ctx.request?.headers, userId: user.id });
                        }
                    }),
                    matcher: (ctx) => ctx.path === "/two-factor/disable",
                },
            ],
            before: [
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const session = await sessionOf(ctx);

                        if (!session || !ctx.request) {
                            return;
                        }

                        const adapter = ctx.context.adapter as unknown as GuardAdapter;
                        const row = await twoFactorOf(adapter, session.user.id);

                        // The last step of setting it up is held to what the first one is: only a second factor that is on may be used from anywhere.
                        if (row && row.verified !== true && !session.user.twoFactorEnabled) {
                            refuseWaysAround(await verdictOn(session, ctx.request));
                        }

                        if (row && row.verified !== false) {
                            await countStepUpAttempt(adapter, row, Date.now());
                        }

                        stepUps.set(ctx.request, { isSetup: row?.verified === false, session });
                    }),
                    matcher: (ctx) => SECOND_FACTOR_PATHS.has(ctx.path ?? ""),
                },
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const session = await sessionOf(ctx);

                        if (!session || (await hasPassword(ctx.context.adapter as unknown as GuardAdapter, session.user.id))) {
                            return;
                        }

                        const { authenticatedAt } = proofOf(session.session);

                        if (Date.now() - (authenticatedAt ?? new Date(session.session.createdAt).getTime()) > PASSWORDLESS_SETUP_WINDOW_MS) {
                            throw refuse(RECENT_SIGN_IN_REQUIRED, "Sign in again to set up two-factor authentication.");
                        }
                    }),
                    matcher: (ctx) => ctx.path === TWO_FACTOR_SETUP_PATH,
                },
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const session = await sessionOf(ctx);

                        if (!session?.user.twoFactorEnabled) {
                            return;
                        }

                        if (
                            proofOf(session.session).secondFactorAt === undefined &&
                            !(await hasPassword(ctx.context.adapter as unknown as GuardAdapter, session.user.id))
                        ) {
                            throw refuse(SECOND_FACTOR_REQUIRED, "Confirm a two-factor code first.");
                        }

                        // Turning it off would shut the person out of the organization on their next request.
                        if (ctx.path === "/two-factor/disable" && read) {
                            const verdict = await read({
                                address: await addressOf(ctx.request),
                                kind: "session",
                                sessionId: session.session.id,
                                userId: session.user.id,
                                without: "two_factor",
                            });

                            if (verdict.status === "refused") {
                                throw refuse(
                                    TWO_FACTOR_REQUIRED_BY_ORGANIZATION,
                                    `${verdict.refusals[0]?.organizationName ?? "Your organization"} requires two-factor sign-in, so it cannot be turned off.`,
                                );
                            }

                            if ((await passkeysOf(ctx.context.adapter as unknown as GuardAdapter, session.user.id)) === 0) {
                                await keepOwnersWayIn(session);
                            }
                        }
                    }),
                    matcher: (ctx) => TWO_FACTOR_SECRET_PATHS.has(ctx.path ?? ""),
                },
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const session = await sessionOf(ctx);

                        if (
                            session &&
                            !session.user.twoFactorEnabled &&
                            (await passkeysOf(ctx.context.adapter as unknown as GuardAdapter, session.user.id)) <= 1
                        ) {
                            await keepOwnersWayIn(session);
                        }
                    }),
                    matcher: (ctx) => ctx.path === "/passkey/delete-passkey",
                },
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const session = read && (await sessionOf(ctx));

                        if (!session) {
                            return;
                        }

                        const verdict = await verdictOn(session, ctx.request);

                        if (WAYS_AROUND.has(ctx.path ?? "")) {
                            if (ctx.path !== LEAVE_PATH || !mayLeaveFromOutside(verdict, session)) {
                                refuseWaysAround(verdict);
                            }

                            return;
                        }

                        if (verdict.status === "refused" && verdict.refusals[0]) {
                            throw refuse(ORGANIZATION_ACCESS_REFUSED, accessRefusalMessage(verdict.refusals[0]));
                        }

                        if (verdict.status === "banned") {
                            throw refuse("BANNED_USER", verdict.reason ?? "Your account has been suspended");
                        }
                    }),
                    matcher: (ctx) => ctx.path !== undefined && (WAYS_AROUND.has(ctx.path) || !isOpenToRefusedSession(ctx.path)),
                },
            ],
        },
        id: "neore-organization-access-guard",
        init: () => {
            return {
                options: {
                    databaseHooks: {
                        session: {
                            create: {
                                before: async (session, ctx) => {
                                    const ssoProviderId = ssoProviderOf(ctx);
                                    const proof = proofForNewSession(session as Record<string, unknown>, {
                                        currentSession: ctx?.context.session?.session as Record<string, unknown> | undefined,
                                        now: Date.now(),
                                        passkeyCheckedPerson: ctx?.request !== undefined && checkedByPasskey.has(ctx.request),
                                        path: ctx?.path,
                                        providerId: (ctx?.params as { id?: unknown } | undefined)?.id,
                                        ...(ctx && ssoProviderId && { ssoOrganizationId: await organizationOfProvider(ctx.context.adapter, ssoProviderId) }),
                                    });

                                    return { data: { ...session, ...proof } };
                                },
                            },
                        },
                    },
                },
            };
        },
    } satisfies BetterAuthPlugin;
};
