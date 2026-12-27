/**
 * Better Auth integration.
 *
 * Built on Lunora's `createAuth`:
 *
 * - The auth tables live in D1 (`.global()` in `schema.ts`), reached through
 *   `lunoraD1Adapter`. Passing the raw `env.DB` also works, but better-auth then
 *   resolves its Kysely adapter with a runtime `await import(...)` that never
 *   settles under the Cloudflare vite plugin's worker runner — every auth request
 *   hangs in `pnpm dev`. The explicit adapter skips that path.
 * - The lifecycle triggers are better-auth `databaseHooks`. The bodies are verbatim
 *   but now live in `auth/hooks.ts` as internal mutations, because a databaseHook
 *   has no `ctx.db`. They are invoked over a shard client
 *   pinned to `__root__` — where every other read of those rows runs (see the
 *   header of `auth/hooks.ts`).
 * - `buildAuthConfig` takes `env` rather than a request context and is the `options` of
 *   `defineApp().auth(...)` in `src/server.ts`, which adds the D1 adapter and builds the
 *   instance once per isolate. `buildAuth` builds one by hand (tests).
 */
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { createAuth, lunoraD1Adapter } from "@lunora/auth";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { admin, anonymous, captcha, emailOTP, genericOAuth, jwt, magicLink, organization, twoFactor } from "better-auth/plugins";
import type { ShardNamespaceLike } from "lunorash/runtime";

import { internal } from "./_generated/internal";
import type { Id } from "./_generated/dataModel";
import { clientGrantCookie } from "./auth/client-grant-cookie";
import type { HostPairingOptions } from "./auth/cli-device-auth";
import { cliDeviceAuth } from "./auth/cli-device-auth";
import { guestConversion } from "./auth/guest-conversion";
import type { AuditSink } from "./auth/organization-audit";
import { createAuditSink, organizationAudit } from "./auth/organization-audit";
import type { DomainJoinReader } from "./auth/domain-join";
import { createDomainJoinReader, domainJoin } from "./auth/domain-join";
import { organizationSso } from "./auth/organization-sso";
import { teamPlanGuard, teamPlanOrganizationHooks } from "./auth/team-plan-guard";
import type { TeamPlanReader } from "./billing/team-plan";
import { createTeamPlanReader } from "./billing/team-plan";
import { organizationAccessGuard, rememberPasskeyVerification, SESSION_PROOF_FIELDS } from "./auth/organization-access-guard";
import type { AccessReader } from "./organization-security/access-reader";
import { accessReaderFor } from "./organization-security/access-reader";
import { INSTALLATION_SSO_METHOD } from "./organization-security/rules";
import { impersonationCredentialGuard } from "./auth/impersonation-credential-guard";
import { refuseSessionWhileDeleting } from "./auth/deletion-sign-in-guard";
import { allowGuestDelete, refuseUserDelete } from "./auth/user-delete-guard";
import { withoutBearerDestinations } from "./auth/bearer-destination";
import { RETURN_TO_HEADER, withVerificationReturn } from "./auth/verification-return";
import { deletedOrganizationOf, queueOrganizationBillingCancel } from "./billing/gdpr";
import { memberOfChange, queueMemberHostTokenCheck, queueOrganizationHostTokenCheck } from "./acp/gateway-token-eligibility";
import { queueOrganizationShareErase, queueOrganizationSharePrune } from "./agent/org-share-jobs";
import { queueOrganizationSharingEventsErase } from "./sharing-history/gdpr";
import { queueNotePrune } from "./project-notes/sweep";
import { queueOrganizationProposalsErase } from "./content-proposals/jobs";
import { queueOrganizationPolicyErase } from "./auth/organization-policy-erase";
import { queueOrganizationTeamsErase } from "./auth/organization-teams-erase";
import { queueOrganizationAuditErase } from "./organization-security/audit-gdpr";
import { queueOrganizationSecurityErase } from "./organization-security/erase";
import { isSecurityFeatureOn } from "./organization-security/features";
import { queueOrganizationRepoErase } from "./projects/gdpr";
import { organizationOfMemberChange, queueSeatSync } from "./billing/seats";
import { adminEmails } from "./auth/hooks";
import { inviteOnly } from "@lunora/auth/plugins";
import { ac, roles } from "./auth/permissions";
import type { SignInMethods } from "./auth/sign-in-methods";
import { signInMethods } from "./auth/sign-in-methods";
import { sendEmailVerification, sendMagicLink, sendOrganizationInvite, sendOTPVerification, sendResetPassword, sendTwoFactorChanged } from "./email/functions";
import { requestEmailLocale, requestLocaleOf } from "./email/locale";
import { deliversMail } from "./email/mailer";
import { storedLanguageOf } from "./email/stored-language";
import {
    AUTH_GITHUB_CLIENT_ID,
    AUTH_GITHUB_CLIENT_SECRET,
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    MICROSOFT_CLIENT_ID,
    MICROSOFT_CLIENT_SECRET,
    MICROSOFT_TENANT_ID,
    OIDC_BUTTON_LABEL,
    OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET,
    OIDC_ISSUER,
    PUBLIC_ORIGIN,
    SITE_URL,
    SIGNUP_INVITE_ONLY,
    TURNSTILE_SECRET_KEY,
    TURNSTILE_SITE_KEY,
} from "./env";
import { appShardClient } from "./lib/app-shard-client";
import { parseOidcIssuer } from "./lib/env-validation";
import { handOverGuestMerge, UnrecoverableHandOverError, withRetryRecord } from "./lib/guest-merge-hand-over";
import { enqueueJob } from "./lib/job-queue";
import { authLogger } from "./lib/logger";
import type { ApiKeyAuthApi } from "./public-api/identity";
import { API_KEY_PREFIX } from "./public-api/identity";
import { CLI_DEVICE_SCOPES, DEFAULT_API_SCOPES } from "./public-api/scopes";
import { INVITATION_EXPIRATION_SECONDS, MEMBERSHIP_LIMIT, ORGANIZATION_LIMIT } from "./lib/constants";

/** The enterprise OIDC provider's id — its callback is `/api/auth/callback/oidc`. */
export const OIDC_PROVIDER_ID = INSTALLATION_SSO_METHOD;

/** How long the OIDC discovery fetch may hold auth initialisation. */
const OIDC_DISCOVERY_DEADLINE_MS = 5000;

/**
 * The better-auth social providers, each present only when BOTH halves of its
 * client credentials are set — a provider with an id and no secret would put a
 * button on the page that fails at the token exchange.
 */
const buildSocialProviders = (): NonNullable<BetterAuthOptions["socialProviders"]> => {
    return {
        ...(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && { google: { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET } }),
        ...(AUTH_GITHUB_CLIENT_ID && AUTH_GITHUB_CLIENT_SECRET && { github: { clientId: AUTH_GITHUB_CLIENT_ID, clientSecret: AUTH_GITHUB_CLIENT_SECRET } }),
        ...(MICROSOFT_CLIENT_ID &&
            MICROSOFT_CLIENT_SECRET && {
                microsoft: {
                    clientId: MICROSOFT_CLIENT_ID,
                    clientSecret: MICROSOFT_CLIENT_SECRET,
                    // The profile photo is a Graph fetch on every sign-in with no
                    // deadline we can set; the avatar is not worth a hung callback.
                    disableProfilePhoto: true,
                    tenantId: MICROSOFT_TENANT_ID || "common",
                },
            }),
    };
};

/** `{issuer}/.well-known/openid-configuration`, keeping any path the issuer has (`/realms/acme`). */
const oidcDiscoveryUrl = (issuer: URL): string => new URL(".well-known/openid-configuration", issuer.href.endsWith("/") ? issuer.href : `${issuer.href}/`).href;

let loggedIssuerError: string | undefined;

/**
 * The OIDC discovery URL when the provider is fully configured with a usable
 * issuer, else null. A bad issuer (not a URL, not https) switches off OIDC
 * alone, with one logged error per isolate — never the rest of sign-in.
 */
const resolveOidcDiscoveryUrl = (): string | null => {
    if (!OIDC_ISSUER || !OIDC_CLIENT_ID || !OIDC_CLIENT_SECRET) {
        return null;
    }

    const parsed = parseOidcIssuer(OIDC_ISSUER);

    if (parsed.issuer === null) {
        if (loggedIssuerError !== parsed.error) {
            loggedIssuerError = parsed.error;
            authLogger.error(`[auth] ${parsed.error} — OIDC sign-in is disabled`);
        }

        return null;
    }

    return oidcDiscoveryUrl(parsed.issuer);
};

const isOidcConfigured = (): boolean => resolveOidcDiscoveryUrl() !== null;

/**
 * A plugin whose `init` may not take longer than `ms`.
 *
 * `genericOAuth` fetches the issuer's discovery document inside `init`, with no
 * timeout — and `init` gates every auth request of the isolate. An issuer that
 * hangs would hang sign-in for everyone, email included. Past the deadline the
 * provider is skipped for this isolate (its button then errors) and auth
 * carries on; `genericOAuth` already treats a failed discovery the same way.
 */
const withInitDeadline = <P extends BetterAuthPlugin>(plugin: P, ms: number): P => {
    const { init } = plugin;

    if (!init) {
        return plugin;
    }

    return {
        ...plugin,
        init: async (ctx) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const deadline = new Promise<undefined>((resolve) => {
                timer = setTimeout(() => {
                    authLogger.error(`[auth] ${plugin.id} init exceeded ${ms}ms — OIDC sign-in is unavailable in this isolate`);
                    resolve(undefined);
                }, ms);
            });

            try {
                return await Promise.race([init(ctx), deadline]);
            } finally {
                clearTimeout(timer);
            }
        },
    };
};

/** What `GET /api/auth/sign-in-methods` reports — derived from the same env the providers are. */
export const resolveSignInMethods = (): SignInMethods => {
    return {
        oidc: isOidcConfigured() ? { label: OIDC_BUTTON_LABEL || "Single sign-on", providerId: OIDC_PROVIDER_ID } : null,
        passkey: true,
        social: Object.keys(buildSocialProviders()),
    };
};

/** The WebAuthn relying party is the APP origin — the browser runs the ceremony there, behind the `/api/auth` proxy. */
const passkeyRelyingParty = (): { origin: string | null; rpID: string } => {
    try {
        const site = new URL(SITE_URL);

        return { origin: site.origin, rpID: site.hostname };
    } catch {
        return { origin: null, rpID: "localhost" };
    }
};

// =============================================================================
// Better Auth Options Factory
// =============================================================================

/**
 * Build the better-auth options. Called once per isolate by `buildAuth` below.
 *
 * Exported for `auth.plugins.test.ts`: which plugins are installed is a security
 * property (invite-only registration lives in this list), and nothing else can
 * observe it without a live worker — `buildAuth` needs real D1 and shard bindings.
 */
/** Callbacks `buildAuthOptions` wires into plugins; `buildAuth` supplies them from the Worker env. */
interface AuthOptionHooks {
    /** Whether a session may use its account, by the rules of the organizations the person is in (`organization-security/`). */
    accessReader?: AccessReader;
    /** Where the audit log of a person's organizations hears of better-auth's own routes (`auth/organization-audit.ts`). */
    auditSink?: AuditSink;
    /** Which organization people with an address of a domain may join (`auth/domain-join.ts`). Unset: none. */
    domainJoinReader?: DomainJoinReader;
    /** A headless machine pairing itself by code (`auth/cli-device-auth.ts`); both run on the account's shard. */
    hostPairing?: HostPairingOptions;
    /** An anonymous user converted to a real account (a NEW user). See `lib/account-merge.ts`. */
    onGuestConverted?: (guestId: string, userId: string) => Promise<void>;
    /** An organization's plan and people, for the Team checks of better-auth's routes (`auth/team-plan-guard.ts`). Unset: nothing is limited. */
    teamPlanReader?: TeamPlanReader;
}

/**
 * Keys for the public v1 API (`public-api/`). Four settings matter:
 *
 * - `rateLimit` OFF: the plugin's default is 10 requests per DAY, and
 *   its counter is a read-modify-write on a D1 row. Per-key limits are
 *   enforced by the router through `rateLimits` instead, which is
 *   atomic under the DO input gate like every other limit here.
 * - `defaultPermissions` read-only: a key created without scopes (the
 *   plain better-auth client call) can never write.
 * - `nk_` prefix: identifiable in logs and by secret scanners.
 * - No `storage` / `fallbackToDatabase`: keys live in D1 only, so every
 *   `verifyApiKey` reads the row and a revoked key is refused on its next
 *   request. A secondary-storage cache would open a window in which it still
 *   verifies (`public-api/key-revocation.test.ts`). The same call stamps
 *   `lastRequest` (one indexed `UPDATE`), which the key list shows as "last used".
 *
 * Scoped keys are minted server-side by `auth_api_keys.createScopedApiKey`,
 * because `permissions` is a server-only field of `/api-key/create`.
 */
export const API_KEY_OPTIONS = {
    defaultPrefix: API_KEY_PREFIX,
    permissions: { defaultPermissions: DEFAULT_API_SCOPES },
    rateLimit: { enabled: false },
} satisfies Parameters<typeof apiKey>[0];

/**
 * Per-path overrides for better-auth's `/api/auth/*` rate limiter.
 *
 * The limiter is ON (`@lunora/auth` enables it with `storage: "database"`, a D1
 * row per client IP + path) at better-auth's defaults: 100 requests per 10 s
 * window for any path, 3 per 10 s for `/sign-in*`, `/sign-up*`,
 * `/change-password`, `/change-email`, 3 per 60 s for password-reset and
 * verification mail, and the plugins' own rules (magic link 5 / 60 s, two-factor
 * 3 / 10 s, email OTP send 3 / 60 s). Anonymous sign-in is `/sign-in/anonymous`,
 * so it stays at 3 / 10 s.
 *
 * The window is not a fixed 10 s bucket: every allowed request moves the row's
 * `lastRequest`, and the count only resets after a 10 s QUIET gap. So "100 per
 * 10 s" is really "100 in a row without a 10 s pause" — then 429 until one.
 * `get-session` is the one read every tab issues on its own (Lunora's identity
 * probe and better-auth's session atom, per tab and page load), so a
 * handful of people behind one office NAT or VPN keep that bucket from ever
 * pausing, reach 100, and get 429 on the read that decides whether they are
 * signed in at all. The web app now treats that as "unknown", not "signed
 * out" (`apps/web/src/lib/auth/session-read.ts`), but the read should not
 * fail in the first place.
 *
 * `get-session` is exempt (`false` = no limit):
 * - it cannot be used to guess anything — a session cookie is an HMAC-signed
 *   random token, verified before any lookup, and a bad one costs no DB read;
 * - a valid one is answered from the 60 s signed cookie cache
 *   (`@lunora/auth` default) without touching D1, so an authenticated caller
 *   spamming it costs no more than any RPC, which is not per-request limited
 *   either;
 * - the limiter itself is the expensive part: one D1 read + write per request.
 *
 * `sign-in-methods` is exempt too: it answers the same static JSON to everyone.
 *
 * Everything a brute-force or mail-bomb would use keeps its strict rule; this
 * map names only the paths it relaxes or adds (the CLI's device-code sign-in
 * has its own rules below). `auth.rate-limit.test.ts` drives better-auth's real
 * limiter to pin them. Per address means per client address only where the app
 * names a trusted address header; without one better-auth keys every request of
 * a path on one shared bucket.
 */
// Key order is meaningful, not alphabetical: `/get-session` must stay first so it matches before the catch-all.
/* eslint-disable perfectionist/sort-objects */
export const AUTH_RATE_LIMIT_CUSTOM_RULES: Record<string, false | { max: number; window: number }> = {
    "/get-session": false,
    // CLI device-code sign-in (`auth/cli-device-auth.ts`). The limiter counts per ADDRESS and its window is
    // a QUIET gap, so a ceiling with a long window would lock out people polling behind one office address.
    // The poll route therefore gets a BURST ceiling (120 requests, every gap under 100 ms): a CLI polling
    // every 5 s never nears it, a loop of invented codes does. The plugin's per-CODE interval bounds a real code.
    "/device/key": { max: 120, window: 0.1 },
    // A headless machine pairing (`neore-host pair`) polls this exactly as the CLI polls `/device/key`: same reasoning, same ceiling.
    "/device/host": { max: 120, window: 0.1 },
    // Opening a code (the approval page's lookup) replaces the plugin's own rule, 5 per 30 minutes with a window
    // that only resets after a quiet gap: a reload, a mistyped code or a shared address would lock the page out for
    // the code's whole life. A burst ceiling instead: 20 requests with every gap under 2 s cuts off a guessing
    // loop and no person.
    "/device": { max: 20, window: 2 },
    // Issuing a code: a person runs `login` rarely. The ceiling is high enough for a shared address to
    // sign in a whole office (the table is cleaned of lapsed codes on every issue), and low enough to stop a loop.
    "/device/code": { max: 60, window: 60 },
    // Approve and deny need a session and a code bound to it, so these only bound a signed-in
    // account's retries.
    "/device/approve": { max: 10, window: 10 },
    "/device/deny": { max: 10, window: 10 },
    // Static configuration, read on every chat page load to choose between guest chat and the signed-out chat. The
    // `/sign-in` prefix rule held it to 3 per 10 s, and a 429 reads as invite-only in the app.
    "/sign-in-methods": false,
    // Each connect asks an address the owner typed. A person does this a few times in all.
    "/organization-sso/connect": { max: 10, window: 60 },
    "/organization-sso/update": { max: 10, window: 60 },
};
/* eslint-enable perfectionist/sort-objects */

export const buildAuthOptions = (hooks: AuthOptionHooks = {}): BetterAuthOptions => {
    const oidcDiscovery = resolveOidcDiscoveryUrl();

    return {
        account: {
            accountLinking: {
                enabled: true,
                trustedProviders: ["google"],
                updateUserInfoOnLink: true,
            },
        },
        advanced: {
            cookiePrefix: "neore",
        },
        baseURL: SITE_URL,
        // Every better-auth route that deletes a user except the guest cleanup after a conversion, shut before anything runs
        // (`auth/user-delete-guard.ts`). `/delete-anonymous-user` would end the guest's sessions and then meet the refusal (a
        // half-delete and a 500); `/admin/remove-user` would use up a converting guest's one-use allowance. Not
        // `disableDeleteAnonymousUser`: the plugin's cleanup of a converted guest reads that flag too.
        // And `/admin/ban-user` and `/admin/update-user` (which can set `banned` too), which nothing calls: they leave an account's
        // running work and gateway tokens (`auth/admin.ts#banUser` ends them).
        disabledPaths: ["/delete-anonymous-user", "/admin/ban-user", "/admin/remove-user", "/admin/update-user"],
        // Database adapter is set by the defineAuth runtime
        emailAndPassword: {
            enabled: true,
            onPasswordReset: async ({ user }) => {
                await hooks.auditSink?.({ accountId: user.id, actorId: user.id, kind: "password.reset" });
            },
            // An invitation link is a bearer credential: whoever it reaches could sign up as that address. Where mail
            // reaches an inbox, a password sign-up gets no session until the address is verified. A stage that cannot
            // deliver mail (dev capture, no transport) would lock every sign-up out, so it keeps the link as the check.
            requireEmailVerification: deliversMail(),
            // A reset ends every sign-in of the account (browser, desktop, phone and extension grants are all `session` rows), as
            // a password change from the settings does. Someone who held a session before the reset must not keep it.
            revokeSessionsOnPasswordReset: true,
            sendResetPassword: async ({ url, user }, request) => {
                await sendResetPassword({
                    locale: requestLocaleOf(request),
                    to: user.email,
                    // The link carries the client's `redirectTo`; a snapshot link's token never goes into a mail.
                    url: withoutBearerDestinations(url),
                });
            },
        },
        emailVerification: {
            autoSignInAfterVerification: true,
            // An account created before verification was required meets the requirement at its next password sign-in;
            // the mail goes out then, so it is not locked out with no way to verify.
            sendOnSignIn: deliversMail(),
            sendOnSignUp: deliversMail(),
            sendVerificationEmail: async ({ url, user }, request) => {
                await sendEmailVerification({
                    locale: requestLocaleOf(request),
                    to: user.email,
                    url: withVerificationReturn(url, request?.headers.get(RETURN_TO_HEADER)),
                });
            },
        },
        plugins: [
            /**
             * Both halves, or neither.
             *
             * Turning this on from the secret alone is what made every credential
             * endpoint answer `MISSING_RESPONSE` on any machine that had the
             * secret and no `VITE_TURNSTILE_SITE_KEY`: the plugin demanded a token
             * and the form, built without a site key, rendered no widget able to
             * produce one. Sign-up, sign-in and forgot-password all dead, with a
             * submit button that looked like it simply did nothing.
             *
             * Requiring the site key too means a half-configured environment
             * degrades to "no captcha" — which is a real loss of bot protection,
             * so it is announced rather than silent, and `alchemy.run.ts` refuses
             * to deploy in that state at all. Locking everyone out is the worse
             * failure, and it is the one that actually happened.
             */
            ...(TURNSTILE_SECRET_KEY && TURNSTILE_SITE_KEY
                ? [
                      captcha({
                          provider: "cloudflare-turnstile",
                          secretKey: TURNSTILE_SECRET_KEY,
                      }),
                  ]
                : []),
            apiKey(API_KEY_OPTIONS),
            // No API key, passkey, password or sign-in method added while an admin acts as the account: none would carry the mark.
            impersonationCredentialGuard(),
            // `neore login --device`: signs the CLI in by code, answered with a read-only API key.
            ...cliDeviceAuth({
                // `neore-host pair`: a headless machine pairs itself as a device of the approving account. The
                // device row lives on that account's shard, so both steps cross to it.
                ...(hooks.hostPairing && { hostPairing: hooks.hostPairing }),
                mintApiKey: async ({ expiresInSeconds, name, userId }) =>
                    await (getAuth().api as unknown as ApiKeyAuthApi).createApiKey({
                        body: { expiresIn: expiresInSeconds, name, permissions: CLI_DEVICE_SCOPES as Record<string, string[]>, userId },
                    }),
                verifyApiKey: async (key) => {
                    const result = await (getAuth().api as unknown as ApiKeyAuthApi).verifyApiKey({ body: { key } });

                    return result.valid && result.key ? { id: result.key.id, referenceId: result.key.referenceId } : null;
                },
            }),
            anonymous({
                // Converting creates a NEW user, and the guest's rows live on the
                // guest's shard: move them to the new user's (`lib/account-merge.ts`).
                // The plugin deletes the guest right after this returns: the one better-auth user delete we let through
                // (`auth/user-delete-guard.ts`). The allowance is granted AFTER the hand-over, so its clock covers only the gap to
                // that delete, however long the hand-over takes. A failed hand-over is swallowed here (the retry record finishes it), unless no retry record could be written either: that throws and fails the sign-in. Either way no allowance is granted, so the guest is kept.
                onLinkAccount: async ({ anonymousUser, ctx, newUser }) => {
                    const guestId = String(anonymousUser.user.id);
                    const destinationId = String(newUser.user.id);
                    const adapter = ctx.context.internalAdapter;

                    try {
                        // Retry records first: a hand-over that fails is handed over again at the destination's next sign-in
                        // (`auth/guest-conversion.ts`), and the cleanup keeps the guest meanwhile (`admin/cleanup.ts`).
                        await withRetryRecord(
                            {
                                create: async (row) => await adapter.createVerificationValue(row),
                                remove: async (identifier) => await adapter.deleteVerificationByIdentifier(identifier),
                            },
                            guestId,
                            destinationId,
                            authLogger,
                            async () => await hooks.onGuestConverted?.(guestId, destinationId),
                        );
                    } catch (error) {
                        // The account itself is created; losing the guest's history must not fail the sign-up. But the guest is not let go:
                        // the delete that follows is refused (no allowance below), so its rows stay where the merge can still find them.
                        authLogger.error(`[auth] queueing the move of guest ${String(anonymousUser.user.id)} failed; the guest is kept:`, error);

                        // No retry record either: nothing would finish the hand-over, so the sign-in fails and the user signs in again.
                        if (error instanceof UnrecoverableHandOverError) {
                            throw error;
                        }

                        return;
                    }

                    allowGuestDelete(anonymousUser, newUser);
                },
            }),
            // An organization's own identity provider (`auth/organization-sso.ts`). Before the two gates below: its hook vouches for the
            // address (the organization proved the domain), and they then ask for the invitation as of anybody.
            organizationSso({
                isFeatureOn: async (caller) => await isSecurityFeatureOn("sso", caller),
                onChanged: async ({ actorId, kind, organizationId, protocol }) => {
                    await hooks.auditSink?.({ accountId: actorId, actorId, kind, organizationId, ...(protocol && { to: protocol }) });
                },
                ...(hooks.domainJoinReader && { joins: hooks.domainJoinReader }),
                siteUrl: SITE_URL,
                ...(hooks.teamPlanReader && { teamPlan: hooks.teamPlanReader }),
            }),
            // Joining by a proved company address (`auth/domain-join.ts`). After the provider above, which vouches for its addresses, and before the gate it opens.
            domainJoin({
                onJoined: async ({ organizationId, role, userId }) => {
                    await queueSeatSync(organizationId);
                    await hooks.auditSink?.({ accountId: userId, actorId: userId, kind: "member.joined", organizationId, to: role });
                },
                ...(hooks.domainJoinReader && { read: hooks.domainJoinReader }),
                ...(hooks.teamPlanReader && { teamPlan: hooks.teamPlanReader }),
            }),
            // `GET /sign-in-methods`, the verified-email rule for OAuth first
            // sign-in and the guest refusal under the invite gate, and no passkeys for guests.
            // Before `inviteOnly()`: since @lunora/auth alpha.268 that plugin also refuses an
            // unverified address, as SIGN_UP_INVITE_REQUIRED; `user.create.before` hooks run in
            // plugin order, so this one names the actual reason (OAUTH_EMAIL_UNVERIFIED) first.
            signInMethods(resolveSignInMethods(), { inviteOnly: SIGNUP_INVITE_ONLY }),
            /**
             * Invite-only registration. Gates email sign-up (including an anonymous
             * user converting to a real account, which creates a new user) and
             * social first-sign-in. Anonymous (guest) sign-in is refused under
             * the gate by `signInMethods` below (`GUEST_SIGN_IN_DISABLED`);
             * `inviteOnly()` itself still exempts `isAnonymous` rows.
             *
             * `allowFirstUser` is deliberately left off: it races two concurrent
             * sign-ups and opens a window between deploy and the owner signing up.
             * Seed the first invitation with `createSignUpInvitation` instead —
             * `auth/invitations.ts` exposes that to admins.
             */
            ...(SIGNUP_INVITE_ONLY ? [inviteOnly()] : []),
            // A guest that converts and verifies in another browser keeps its data (`auth/guest-conversion.ts`).
            ...(hooks.onGuestConverted ? [guestConversion(hooks.onGuestConverted)] : []),
            /**
             * Passkeys. Registration needs a signed-in, non-guest session
             * (`requireSession` + the guest refusal in `signInMethods`), so a
             * passkey never creates a user and the invite gate is untouched;
             * sign-in with one only reaches an account that already exists.
             */
            passkey({
                ...passkeyRelyingParty(),
                // A passkey whose authenticator checked the person (PIN, face, finger) counts as a second factor.
                authentication: { afterVerification: rememberPasskeyVerification },
                registration: { requireSession: true },
                rpName: "Neore",
            }),
            /**
             * Enterprise SSO against one OIDC issuer. Discovered from the
             * issuer, so the id token is verified against its JWKS with a
             * nonce; PKCE on. `requireIdTokenVerification` skips the provider
             * when discovery names no `issuer` + `jwks_uri` — without it
             * better-auth falls back to DECODING the id token unverified, and
             * its `email_verified` is what the invite gate trusts. A first
             * sign-in creates a user and so meets the invite gate like any
             * social provider.
             */
            ...(oidcDiscovery
                ? [
                      withInitDeadline(
                          genericOAuth({
                              config: [
                                  {
                                      clientId: OIDC_CLIENT_ID,
                                      clientSecret: OIDC_CLIENT_SECRET,
                                      discoveryUrl: oidcDiscovery,
                                      name: OIDC_BUTTON_LABEL || "Single sign-on",
                                      pkce: true,
                                      providerId: OIDC_PROVIDER_ID,
                                      requireIdTokenVerification: true,
                                      scopes: ["openid", "email", "profile"],
                                  },
                              ],
                          }),
                          OIDC_DISCOVERY_DEADLINE_MS,
                      ),
                  ]
                : []),
            organization({
                ac,
                allowUserToCreateOrganization: true,
                creatorRole: "owner",
                invitationExpiresIn: INVITATION_EXPIRATION_SECONDS,
                membershipLimit: MEMBERSHIP_LIMIT,
                // Adding people and teams needs the Team plan, while `TEAM_PLAN_LIMITS` is on (`auth/team-plan-guard.ts`).
                organizationHooks: teamPlanOrganizationHooks(hooks.teamPlanReader),
                organizationLimit: ORGANIZATION_LIMIT,
                roles,
                schema: {
                    organization: {
                        additionalFields: {
                            monthlyCredits: {
                                defaultValue: 0,
                                input: false,
                                required: false,
                                type: "number",
                            },
                            // Never from a request: an organization admin may update the organization, and must not name its owner.
                            ownerId: {
                                input: false,
                                required: false,
                                type: "string",
                            },
                        },
                    },
                },
                sendInvitationEmail: async (data, request) => {
                    await sendOrganizationInvite({
                        invitationId: data.id,
                        inviterEmail: data.inviter.user.email,
                        inviterId: data.inviter.user.id,
                        inviterName: data.inviter.user.name,
                        organizationName: data.organization.name,
                        requestLocale: requestEmailLocale(request?.headers),
                        role: data.role,
                        to: data.email,
                    });
                },
                teams: {
                    enabled: true,
                    maximumTeams: 10,
                },
            }),
            // The two Team checks a hook cannot make: a resent invitation and a team made by hand.
            teamPlanGuard(hooks.teamPlanReader),
            admin({
                ac,
                defaultRole: "user",
                roles: { admin: roles.admin, user: roles.member },
            }),
            magicLink({
                sendMagicLink: async ({ email, url }, ctx) => {
                    await sendMagicLink({
                        locale: requestLocaleOf(ctx?.request ?? { headers: ctx?.headers ?? new Headers() }),
                        to: email,
                        url: withoutBearerDestinations(url),
                    });
                },
            }),
            emailOTP({
                async sendVerificationOTP({ email, otp }, ctx) {
                    await sendOTPVerification({
                        code: otp,
                        locale: requestLocaleOf(ctx?.request ?? { headers: ctx?.headers ?? new Headers() }),
                        to: email,
                    });
                },
            }),
            // A person who signs in without a password can set it up too: an organization may require it of every member.
            // What the password would have protected is held by the guard below.
            twoFactor({ allowPasswordless: true }),
            // Records how each session was made, and closes the account to one an organization refuses.
            organizationAccessGuard({
                ...(hooks.accessReader && { read: hooks.accessReader }),
                onTwoFactorChanged: async ({ email, enabled, headers, userId }) => {
                    await hooks.auditSink?.({ accountId: userId, actorId: userId, kind: enabled ? "two_factor.turned_on" : "two_factor.turned_off" });

                    try {
                        // The person's own language first: whoever made the change chose the language of the request, and this mail warns about them.
                        const locale = (await storedLanguageOf(userId)) ?? requestLocaleOf({ headers: headers ?? new Headers() });

                        await sendTwoFactorChanged({ enabled, locale, to: email });
                    } catch (error) {
                        // The change is made; a mail that could not be queued must not turn its answer into a failure.
                        authLogger.error("[auth] the mail about a two-factor change could not be queued", { error });
                    }
                },
            }),
            // After `twoFactor()`: its hook takes a sign-in that still waits for a code back before this one looks.
            organizationAudit(hooks.auditSink),
            // Lunora resolves identity in the worker, so only the JWT/JWKS half is
            // needed — better-auth ships that as `jwt()`.
            jwt({
                jwks: { keyPairConfig: { alg: "EdDSA", crv: "Ed25519" } },
                // `sid` (OIDC's session-id claim) on top of the default user
                // payload, so `resolveIdentity` can hand the RPC its session id.
                // Without it `getSession(ctx)` was null on every bearer call, and
                // everything that checks the session row — account deletion's
                // freshness guard first — refused every user.
                jwt: {
                    // The verifier (`src/server.ts`) pins `iss` and `aud` to this Worker's
                    // `PUBLIC_ORIGIN`. better-auth defaults both to `baseURL`, which is
                    // `SITE_URL` — the WEB origin in every deployed topology — so a token
                    // minted for the app origin was rejected on every RPC (anonymous on
                    // `__root__`, "Please sign in to continue"). Only local dev, where
                    // `@lunora/auth` allows the request's own loopback host, matched by luck.
                    ...(PUBLIC_ORIGIN && { audience: PUBLIC_ORIGIN, issuer: PUBLIC_ORIGIN }),
                    definePayload: ({ session, user }) => {
                        return { ...user, sid: session.id };
                    },
                },
            }),
            // The native shell's system-browser sign-in: one-time code + PKCE
            // verifier → session cookie on the app origin. Accepts only codes
            // issued for `neore://auth/callback`; see `auth/client-grant-cookie.ts`.
            clientGrantCookie(),
        ],
        // Only the overrides: `@lunora/auth` fills `enabled: true`, `storage: "database"`
        // and its own catch-all rule, which it merges AFTER these so ours match first.
        rateLimit: { customRules: AUTH_RATE_LIMIT_CUSTOM_RULES },
        session: {
            additionalFields: {
                // The app a grant's session was made for (`auth/lib/sign-in-standing.ts`): written by the code exchange
                // through `createSession`'s override, never by a client (`input: false`).
                clientGrant: { input: false, required: false, type: "string" },
                ...SESSION_PROOF_FIELDS,
            },
        },
        // Every social provider is optional — email+password always works.
        socialProviders: buildSocialProviders(),
        telemetry: { enabled: false },
        // No extension origin is trusted for a cookie session: extensions send a bearer (`src/extension-cookie.ts`).
        trustedOrigins: [],
        user: {
            changeEmail: {
                enabled: false,
            },
            // OFF on purpose. better-auth's `/delete-user` removes the `user`,
            // `session` and `account` rows and nothing else — every thread,
            // file, memory and key would outlive the account with no owner to
            // erase them for. Account deletion is `gdpr.requestAccountDeletion`,
            // which runs the full workflow; the settings "Delete Account"
            // dialog (`delete-account-dialog.tsx`) calls that instead.
            deleteUser: {
                enabled: false,
            },
        },
    };
};

// =============================================================================
// Auth instance
// =============================================================================

/** The subset of the Worker env `buildAuth` needs. */
interface AuthEnv {
    /** Either spelling is accepted; `resolveAuthSecret` requires exactly one to be set. */
    AUTH_SECRET?: string;
    BETTER_AUTH_SECRET?: string;
    DB: Parameters<typeof lunoraD1Adapter>[0];
    ENVIRONMENT?: string;
    SHARD: ShardNamespaceLike;
    /** DEV-ONLY routing switch, see `lib/shard-namespace.ts`. */
    SHARD_ROUTING?: string;
}

/**
 * better-auth's own default signing key. Published in its source, so a token
 * signed with it can be forged by anyone.
 */
const BETTER_AUTH_DEFAULT_SECRET = "better-auth-secret-12345678901234567890";

/**
 * The session/JWT signing secret, or a hard failure.
 *
 * better-auth resolves `options.secret || env.BETTER_AUTH_SECRET || env.AUTH_SECRET || ""`
 * and then silently substitutes the constant above, logging a warning nobody
 * reads. A Worker deployed without the binding therefore comes up looking
 * healthy while signing every session cookie and every JWT with a key that is in
 * the package on npm — anyone can mint a session for any user id.
 *
 * Refusing to boot is the only safe reading of a missing secret. Two names are
 * accepted because both are in use here: `AUTH_SECRET` as the Worker binding and
 * `BETTER_AUTH_SECRET` in `lib/env-validation.ts`.
 */
const resolveAuthSecret = (env: AuthEnv): string => {
    // AUTH_SECRET FIRST, and the order is load-bearing: this code has always
    // passed `secret: env.AUTH_SECRET` explicitly, which overrides better-auth's
    // own `BETTER_AUTH_SECRET || AUTH_SECRET` resolution. Preferring the other
    // name changes the effective secret wherever both are set, and the JWKS
    // private key is encrypted with it — the symptom is
    // "Failed to decrypt private key" on `/api/auth/token`, i.e. every login
    // works and every RPC token 500s.
    const secret = env.AUTH_SECRET?.trim() || env.BETTER_AUTH_SECRET?.trim();

    if (!secret) {
        throw new Error("AUTH_SECRET (or BETTER_AUTH_SECRET) is not set — refusing to start rather than sign sessions with better-auth's public default key.");
    }

    if (secret === BETTER_AUTH_DEFAULT_SECRET) {
        throw new Error("AUTH_SECRET is better-auth's published default key — sessions signed with it are forgeable by anyone.");
    }

    return secret;
};

/**
 * Build the better-auth instance for this isolate.
 *
 * The lifecycle hooks below are the triggers translated to better-auth's
 * `databaseHooks`. One behavioural difference is worth stating plainly: a trigger
 * that runs inside the auth write's transaction rolls the auth write back when it
 * fails. A `databaseHook` cannot — the auth row is already committed
 * when `after` runs. Every hook body in `auth/hooks.ts` is therefore idempotent
 * and safe to re-run, and none of them is load-bearing for the auth write itself.
 */
let cached: null | ReturnType<typeof createAuth> = null;

// Annotated, because the inferred type names better-auth's `Auth` and thirteen
// copies of better-auth are resolved in this workspace — TypeScript cannot pick
// a stable path to any of them (`TS2883: cannot be named without a reference to
// 'Auth' from '.pnpm/better-auth@1.6.23_…'`). `createAuth`'s own return is the
// type we mean, and it is nameable from here.
const configMemo = new WeakMap<object, Omit<BetterAuthOptions, "database">>();

/**
 * Our better-auth options for an env, without `database`: `defineApp().auth({ options })` adds the adapter and builds the
 * instance. Memoised per env object, because the builder runs its data steps once per options object and reads the options
 * several times per isolate; a fresh object each call would repeat them and build the plugins again.
 */
export const buildAuthConfig = (env: AuthEnv): Omit<BetterAuthOptions, "database"> => {
    const hit = configMemo.get(env);

    if (hit) {
        return hit;
    }

    /**
     * System-privileged caller. Each hook runs on the user's OWN shard, where
     * every request of theirs lands (`src/shard-routing.ts`) and so where their
     * `userSettings` / `aiUserPreferences` rows must be seeded.
     */
    const shard = appShardClient(env.SHARD, env);

    const config = {
        ...buildAuthOptions({
            accessReader: accessReaderFor(env.DB as unknown as Parameters<typeof accessReaderFor>[0]),
            auditSink: createAuditSink(env.DB as unknown as Parameters<typeof createAuditSink>[0]),
            domainJoinReader: createDomainJoinReader(env.DB as unknown as Parameters<typeof createDomainJoinReader>[0]),
            // A machine that pairs itself by code is registered on its owner's shard. BOTH steps carry
            // `{ shardKey: userId }`: a revocation (`devicePairingRevocations`) only stops a registration that
            // runs on the same shard as the revoke.
            hostPairing: {
                precheck: async (userId, codeId) => {
                    await shard.call(internal.devices.internal.checkHeadlessPairing, { codeId, userId }, { shardKey: userId });
                },
                // The owner's alert is queued by this registration on the same shard, so it needs no call of its own here.
                register: async ({ codeId, name, platform, userId }) =>
                    await shard.call(internal.devices.internal.registerHeadlessDevice, { codeId, name, platform, userId }, { shardKey: userId }),
            },
            // Queued, not run here: moving a guest's rows takes a round trip per
            // table and page, too long to hold the sign-up request. The job runs
            // on the NEW user's shard (`lib/account-merge.ts#runGuestMerge`). A
            // failure is the caller's to handle: each one keeps the request alive.
            // The merge's record goes first, so the housekeeping sweep restarts a
            // merge whose job never ran (`resumeStalledGuestMerges`). A record that
            // cannot be written still queues the job, then fails the hand-over, so
            // the caller keeps it for another try (`handOverGuestMerge`).
            onGuestConverted: async (guestId, userId) => {
                await handOverGuestMerge(
                    async () => await shard.call(internal.lib.account_merge.recordGuestMerge, { from: guestId, to: userId }, { shardKey: userId }),
                    async () => {
                        await enqueueJob(internal.lib.account_merge.runGuestMerge, { from: guestId, to: userId }, { shardKey: userId });
                    },
                    // Only when the record could not be written: the guest's marker alone, before the job is queued.
                    async () => await shard.call(internal.lib.account_merge.markGuestHandedOver, { from: guestId }, { shardKey: guestId }),
                );
            },
            teamPlanReader: createTeamPlanReader(env.DB as unknown as Parameters<typeof createTeamPlanReader>[0]),
        }),
        databaseHooks: {
            session: {
                create: {
                    before: refuseSessionWhileDeleting(
                        async (userId) => (await shard.call(internal.gdpr.functions.isDeletionUnderwayFor, { userId }, { shardKey: userId })) === true,
                    ),
                },
            },
            user: {
                create: {
                    after: async (user) => {
                        const userId = String(user.id);

                        await shard.call(internal.auth.hooks.initializeUserDefaults, { userId: userId as Id<"user"> }, { shardKey: userId });
                    },

                    /**
                     * Assign the admin role at signup.
                     *
                     * Gated on BOTH the `ADMIN` allowlist AND `emailVerified`.
                     * Without the second condition an attacker who learns an
                     * admin's address could pre-claim the role through the
                     * email/password path where `requireEmailVerification` is off.
                     * OAuth signups arrive verified, so real admin onboarding is
                     * unaffected; anyone else is promoted later by
                     * `promoteVerifiedAdmin`.
                     *
                     * The `callerRole` reset is defence in depth: it strips a
                     * caller-supplied `role: "admin"` when the email is not
                     * allowlisted, in case a future better-auth upgrade stops
                     * honouring the field's `input: false`.
                     */
                    before: async (user) => {
                        const email = String(user.email ?? "").toLowerCase();
                        const isAdmin = adminEmails().includes(email);
                        const callerRole = user.role === "admin" ? "user" : ((user.role as string | undefined) ?? "user");

                        return { data: { ...user, role: isAdmin && user.emailVerified ? "admin" : callerRole } };
                    },
                },
                // better-auth's own delete leaves the account's data behind; only a converted guest passes.
                delete: { before: async (user) => await refuseUserDelete(user) },
                update: {
                    after: async (user) => {
                        const userId = String(user.id);

                        await shard.call(internal.auth.hooks.promoteVerifiedAdmin, { userId: userId as Id<"user"> }, { shardKey: userId });
                    },
                },
            },
        },
        // Membership and organizations change through better-auth (the web app
        // calls these routes directly, and neore's own procedures call
        // `auth.api.*`), and a Team subscription follows both: its seats track
        // the members, and a deleted organization's plan is cancelled. The org
        // plugin has no hook for `leave` and writes through the raw adapter, so
        // this is the one place that sees every route — and, running after the
        // route, only a change that actually happened.
        hooks: {
            after: createAuthMiddleware(async (context) => {
                const { returned } = context.context;
                const deletedOrganizationId = deletedOrganizationOf(context.path, returned);
                const organizationId = organizationOfMemberChange(context.path, returned);

                if (deletedOrganizationId) {
                    await queueOrganizationBillingCancel(deletedOrganizationId, true);
                    await queueOrganizationPolicyErase(deletedOrganizationId);
                    await queueOrganizationTeamsErase(deletedOrganizationId);
                    await queueOrganizationSecurityErase(deletedOrganizationId);
                    await queueOrganizationAuditErase(deletedOrganizationId);
                    await queueOrganizationRepoErase(deletedOrganizationId);
                    await queueOrganizationShareErase(deletedOrganizationId);
                    await queueOrganizationSharingEventsErase(deletedOrganizationId);
                    await queueOrganizationHostTokenCheck(deletedOrganizationId);
                    await queueNotePrune(deletedOrganizationId);
                    await queueOrganizationProposalsErase(deletedOrganizationId);
                } else if (organizationId) {
                    await queueSeatSync(organizationId);
                    await queueOrganizationSharePrune(organizationId);
                    await queueNotePrune(organizationId);

                    // Whoever left or was removed keeps no gateway token for the organization's account.
                    const memberId = memberOfChange(returned);

                    await (memberId === undefined ? queueOrganizationHostTokenCheck(organizationId) : queueMemberHostTokenCheck(organizationId, memberId));
                }
            }),
        },
        secret: resolveAuthSecret(env),
    } as Omit<BetterAuthOptions, "database">;

    configMemo.set(env, config);

    return config;
};

/** Hand the instance `defineApp().auth(...)` built to `getAuth()`, so procedures and the worker share one. */
export const adoptAuth = (instance: ReturnType<typeof createAuth>): void => {
    cached = instance;
};

/** Builds the instance by hand over `env.DB`; the Worker takes its instance from `.auth()` instead (`src/server.ts`). */
export const buildAuth = (env: AuthEnv): ReturnType<typeof createAuth> => {
    cached ??= createAuth({ ...buildAuthConfig(env), database: lunoraD1Adapter(env.DB) });

    return cached;
};

/**
 * The better-auth instance, from inside a procedure.
 *
 * Lunora procedures have no `env`, and `createAuth` is an isolate-level
 * singleton anyway, so this returns the instance `buildAuth` cached on the first request.
 *
 * Throws rather than lazily building: a procedure reaching this before the worker
 * has handled a request means the app was composed without `.auth(...)`, and a
 * silent second instance would use a different secret.
 */
export const getAuth = (): ReturnType<typeof createAuth> => {
    if (!cached) {
        throw new Error("Auth is not initialised — the worker builds it on the first request");
    }

    return cached;
};

export default buildAuth;

// =============================================================================
// Re-exports
// =============================================================================

/**
 * `auth.ts` is the single import site for these (~70 call sites do
 * `import { getAuthUserIdentity } from "../auth"`), so the re-export stays even
 * though the implementations live in `auth/session.ts`.
 */
export type { AuthUserIdentity, SessionClientSignals } from "./auth/session";
export { getAuthUserId, getAuthUserIdentity, getHeaders, getSession, getSessionNetworkSignals } from "./auth/session";
