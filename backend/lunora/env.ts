// Direct process.env reads. Eager destructuring through a validation function
// captured undefined values when validation bypassed (analysis/codegen) or failed
// at module load — even when process.env had real values — which broke downstream
// consumers like the auth plugin's static JWKS check. Strict validation lives
// in `lib/envValidation.ts#assertEnv`, called from request handlers.

const read = (key: string): string => process.env[key] ?? "";

export const ADMIN = read("ADMIN");
export const BETTER_AUTH_SECRET = read("BETTER_AUTH_SECRET");
/**
 * Set to `"false"` (or `"0"`) to accept open registration again. Anything else,
 * INCLUDING UNSET, keeps sign-up invite-only — the safe direction for a flag whose
 * failure mode is "anyone can register".
 *
 * While it is on, anonymous (guest) sign-in is refused too (`auth/sign-in-methods.ts`).
 */
export const SIGNUP_INVITE_ONLY = read("SIGNUP_INVITE_ONLY") !== "false" && read("SIGNUP_INVITE_ONLY") !== "0";
export const ENVIRONMENT = read("ENVIRONMENT");

/**
 * `"true"` or `"1"` lets a teammate propose a message into the owner's running reply (`chat/teammate-steering.ts`).
 * Anything else, including unset, is off.
 */
export const TEAMMATE_STEERING = read("TEAMMATE_STEERING") === "true" || read("TEAMMATE_STEERING") === "1";

/**
 * `"true"` or `"1"` offers the agent `sendSecret` (`chat/tools/send-secret.ts`), which hands the person a secret on a card.
 * Anything else, including unset, is off.
 */
export const AGENT_SENDS_SECRETS = read("AGENT_SENDS_SECRETS") === "true" || read("AGENT_SENDS_SECRETS") === "1";

/**
 * `"true"` or `"1"` serves the machines that paired themselves by code (`devices/service-http.ts`, `neore-host run`): they come
 * online, take the calls signed for them and answer. Anything else, including unset, is off.
 */
export const HEADLESS_HOST_SERVICE = read("HEADLESS_HOST_SERVICE") === "true" || read("HEADLESS_HOST_SERVICE") === "1";

/**
 * `"true"` or `"1"` lets people keep text they typed and did not send on their other devices (`drafts/`), if they turn it on.
 * Anything else, including unset, is off for everybody: nothing is stored, and what a client asks is answered as switched off.
 */
export const DRAFT_SYNC = read("DRAFT_SYNC") === "true" || read("DRAFT_SYNC") === "1";

export const SITE_URL = read("SITE_URL");

/** Creem subscriptions (`billing/`). Checkout is off while the API key is unset. */
export const CREEM_API_KEY = read("CREEM_API_KEY");
export const CREEM_PRODUCT_PRO = read("CREEM_PRODUCT_PRO");
export const CREEM_PRODUCT_TEAM = read("CREEM_PRODUCT_TEAM");
/** The yearly products of the same plans. Empty = no yearly option; a yearly subscription grants the same tier. */
export const CREEM_PRODUCT_PRO_YEARLY = read("CREEM_PRODUCT_PRO_YEARLY");
export const CREEM_PRODUCT_TEAM_YEARLY = read("CREEM_PRODUCT_TEAM_YEARLY");
/** `true` offers yearly checkout. Off stops new yearly purchases; the yearly ids stay recognised so existing subscriptions can still be cancelled. */
export const CREEM_YEARLY_CHECKOUT = read("CREEM_YEARLY_CHECKOUT");
export const CREEM_WEBHOOK_SECRET = read("CREEM_WEBHOOK_SECRET");
/** `true` targets test-api.creem.io (test-mode keys and products). */
export const CREEM_TEST_MODE = read("CREEM_TEST_MODE");
/** Comma-separated `identity.launchWebAuthFlow` redirect URIs the extension sign-in may deliver a code to. Empty = the shipped Firefox add-on; `none` = off; list the Chrome build's `https://<id>.chromiumapp.org/` here. */
export const TRUSTED_EXTENSION_REDIRECT_URIS = read("TRUSTED_EXTENSION_REDIRECT_URIS");
export const ENCRYPTION_KEY = read("ENCRYPTION_KEY");

/**
 * The shared secret of the document-jobs Worker, sent as `x-internal-secret` (`lib/document-jobs-client.ts`). Bound only where the Worker is
 * deployed (`alchemy.run.ts`); empty = documents never go to it, whatever the flag says.
 */
export const DOCUMENT_JOBS_SECRET = read("DOCUMENT_JOBS_SECRET");

/** Watching the agent's cloud browser (`browser/live-view.ts`): the account and a token with Browser Rendering Write. Either empty = off. */
export const CLOUDFLARE_ACCOUNT_ID = read("CLOUDFLARE_ACCOUNT_ID");
export const BROWSER_LIVE_VIEW_API_TOKEN = read("BROWSER_LIVE_VIEW_API_TOKEN");

export const GROQ_API_KEY = read("GROQ_API_KEY");
export const FAL_API_KEY = read("FAL_API_KEY");
export const OPENROUTER_API_KEY = read("OPENROUTER_API_KEY");
export const REQUESTY_API_KEY = read("REQUESTY_API_KEY");
export const REPLICATE_API_TOKEN = read("REPLICATE_API_TOKEN");

export const R2_BUCKET = read("R2_BUCKET");
export const R2_ENDPOINT = read("R2_ENDPOINT");
export const R2_ACCESS_KEY_ID = read("R2_ACCESS_KEY_ID");
export const R2_TOKEN = read("R2_TOKEN");
export const R2_SECRET_ACCESS_KEY = read("R2_SECRET_ACCESS_KEY");

export const GOOGLE_CLIENT_ID = read("GOOGLE_CLIENT_ID");
export const GOOGLE_CLIENT_SECRET = read("GOOGLE_CLIENT_SECRET");

/**
 * Optional sign-in providers — each is ON only when both its id and secret are
 * set (`auth.ts`), and the app shows its button only then
 * (`GET /api/auth/sign-in-methods`).
 *
 * GitHub's pair is `AUTH_GITHUB_*` rather than `GITHUB_*`: GitHub Actions
 * reserves secret names starting `GITHUB_`, and one name everywhere beats a
 * mapping in the deploy workflow.
 */
export const AUTH_GITHUB_CLIENT_ID = read("AUTH_GITHUB_CLIENT_ID");
export const AUTH_GITHUB_CLIENT_SECRET = read("AUTH_GITHUB_CLIENT_SECRET");
export const MICROSOFT_CLIENT_ID = read("MICROSOFT_CLIENT_ID");
export const MICROSOFT_CLIENT_SECRET = read("MICROSOFT_CLIENT_SECRET");
/** Entra tenant: `common` (default), `organizations`, `consumers`, or one tenant id — the last is the one to use for a company-only login. */
export const MICROSOFT_TENANT_ID = read("MICROSOFT_TENANT_ID");
/** Enterprise SSO: any OpenID Connect issuer (Okta, Auth0, Keycloak, Entra, Google Workspace …), discovered from `{issuer}/.well-known/openid-configuration`. */
export const OIDC_ISSUER = read("OIDC_ISSUER");
export const OIDC_CLIENT_ID = read("OIDC_CLIENT_ID");
export const OIDC_CLIENT_SECRET = read("OIDC_CLIENT_SECRET");
/** The button text, e.g. "Acme SSO". Defaults to "Single sign-on". */
export const OIDC_BUTTON_LABEL = read("OIDC_BUTTON_LABEL");

/**
 * Which organization security features every organization of this installation may set up without a feature flag: `all`, or a
 * comma-separated list of names (`organization-security/features.ts`). Unset opens none.
 */
export const ORGANIZATION_SECURITY_FEATURES = read("ORGANIZATION_SECURITY_FEATURES");

/**
 * `"true"` or `"1"` makes adding people and teams, setting up or tightening security features, and reading the organization's usage and audit log ask for an organization on the Team plan (`billing/team-plan.ts`). Anything else, including unset,
 * is off and nothing is limited. An environment setting and not a PostHog flag: better-auth's hooks and the mutations that add people or change security settings have no
 * `ctx.flags` and may not call out, and a flag service that cannot be reached must not decide who is let in.
 */
export const TEAM_PLAN_LIMITS = read("TEAM_PLAN_LIMITS") === "true" || read("TEAM_PLAN_LIMITS") === "1";

/**
 * `"true"` or `"1"` lets the sweep of a deleted organization's teams delete (`auth/organization-teams-sweep.ts`); anything else, including unset, only
 * counts. A function, read when a page runs and not when the isolate starts, so turning it off stops a pass at its next page (`docs/agents/orphan-sweeps.md`).
 */
export const orphanTeamsSweepDeletes = (): boolean => read("ORPHAN_TEAMS_SWEEP_DELETE") === "true" || read("ORPHAN_TEAMS_SWEEP_DELETE") === "1";

/**
 * `"true"` or `"1"` lets the backfill of rows that outlived their parent on a user's shard delete (`lib/orphan-backfill.ts`); anything else, including
 * unset, only counts. Read when a page runs (`docs/agents/orphan-sweeps.md`).
 */
export const orphanRowsSweepDeletes = (): boolean => read("ORPHAN_ROWS_SWEEP_DELETE") === "true" || read("ORPHAN_ROWS_SWEEP_DELETE") === "1";

/**
 * `"true"` or `"1"` lets the sweep of organizations that have no member delete (`auth/organizations-without-member-sweep.ts`); anything else, including unset,
 * only counts. Its own switch, never the one of the other sweeps. Read when a page or a step runs (`docs/agents/orphan-sweeps.md`).
 */
export const orphanOrganizationsSweepDeletes = (): boolean =>
    read("ORPHAN_ORGANIZATIONS_SWEEP_DELETE") === "true" || read("ORPHAN_ORGANIZATIONS_SWEEP_DELETE") === "1";

export const JWKS = read("JWKS");

export const E2B_API_KEY = read("E2B_API_KEY");

export const AMADEUS_CLIENT_ID = read("AMADEUS_CLIENT_ID");
export const AMADEUS_CLIENT_SECRET = read("AMADEUS_CLIENT_SECRET");
export const COINGECKO_API_KEY = read("COINGECKO_API_KEY");
export const EXA_API_KEY = read("EXA_API_KEY");
export const FIRECRAWL_API_KEY = read("FIRECRAWL_API_KEY");
export const GITHUB_TOKEN = read("GITHUB_TOKEN");
export const GOOGLE_MAPS_API_KEY = read("GOOGLE_MAPS_API_KEY");
export const OPENWEATHER_API_KEY = read("OPENWEATHER_API_KEY");
export const PARALLEL_API_KEY = read("PARALLEL_API_KEY");
export const SPOTIFY_CLIENT_ID = read("SPOTIFY_CLIENT_ID");
export const SPOTIFY_CLIENT_SECRET = read("SPOTIFY_CLIENT_SECRET");
export const SUPADATA_API_KEY = read("SUPADATA_API_KEY");
export const TAVILY_API_KEY = read("TAVILY_API_KEY");
export const TMDB_API_KEY = read("TMDB_API_KEY");
export const VALYU_API_KEY = read("VALYU_API_KEY");
export const TURNSTILE_SECRET_KEY = read("TURNSTILE_SECRET_KEY");

/**
 * The public half of the Turnstile pair. The backend never verifies with it —
 * it reads it only to know whether a client exists that can produce a token at
 * all. See `buildAuthOptions` in `auth.ts`.
 *
 * `VITE_TURNSTILE_SITE_KEY` is the fallback because that is the name the app
 * needs (Vite only exposes `VITE_`-prefixed vars to the client), and a local
 * `.env` shared by both should not have to spell the same key twice under two
 * names to get a working setup. The deploy binds the unprefixed one explicitly.
 */
export const TURNSTILE_SITE_KEY = read("TURNSTILE_SITE_KEY") || read("VITE_TURNSTILE_SITE_KEY");
export const XAI_API_KEY = read("XAI_API_KEY");

/**
 * This Worker's own public origin.
 *
 * One Lunora Worker serves `/_lunora/rpc`, `/api/auth/*` and the HTTP routes, so
 * there is only one origin and this is the same value as `PUBLIC_ORIGIN`. The
 * app's `VITE_LUNORA_SITE_URL` was deleted for this reason too.
 *
 * A separate site-URL variable was never bound on the backend — not
 * `alchemy.run.ts`, not `wrangler.jsonc`, not `dev-setup.js` — so reads of it
 * returned "" and the CORS entry it fed was dead code. Reading `PUBLIC_ORIGIN`
 * makes it live.
 *
 * Deliberately not in the validated schema: `server.ts` already treats it as
 * non-optional (it is the JWKS base, the signed-storage base and the scheduler's
 * callback origin), and a second required-ness check here would only add a
 * different error message for the same missing binding.
 */
export const PUBLIC_ORIGIN = read("PUBLIC_ORIGIN");
