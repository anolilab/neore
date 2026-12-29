import { existsSync } from "node:fs";

import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import backendBindings from "./backend/lunora-bindings.json" with { type: "json" };
import { resolveDataJurisdiction } from "./backend/lunora/lib/data-jurisdiction";
import { encryptionKeyProblem, OPTIONAL_ENV_KEYS, REQUIRED_ENV_KEYS } from "./backend/lunora/lib/env-validation";
import { JOBS_QUEUE_CONSUMER, SUB_AGENTS_QUEUE_CONSUMER } from "./backend/lunora/lib/job-queue-config";
import { documentExtractions, jobs, jobsDeadLetters, subAgents } from "./backend/lunora/queues";
import { clientAddressKey } from "./packages/client-address/src/index";
import { GATEWAY_CRONS } from "./services/llm-gateway/src/crons";
import { previewDeploy } from "./scripts/preview-domain";
import {
    BACKEND_BUILD,
    backendStudioAssets,
    backendStudioAssetsProblem,
    RUST_WORKER_OUTPUT,
    RUST_WORKER_UPLOAD,
    WEB_UPLOAD_RULES,
    WORKER_BUILD,
} from "./scripts/worker-bundle";

// ---------------------------------------------------------------------------
// Stage resolution
// ---------------------------------------------------------------------------
// DEPLOY_ENV is set by CI (production | staging | preview | pr-<n>) and passed as
// `--stage` too, so the state scope and the physical names below cannot disagree.
// Locally you can override with `DEPLOY_ENV=production alchemy deploy`.
//
// The stage is also a suffix of every physical name and a DNS label of the
// workers.dev hostnames, so it is held to a label that fits both.
const stage = process.env.DEPLOY_ENV ?? process.env.ALCHEMY_STAGE ?? "preview";

if (!/^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/u.test(stage)) {
    throw new Error(`Cannot deploy — the stage ${JSON.stringify(stage)} must be 1-20 lowercase letters, digits or hyphens, not starting or ending with one.`);
}

/**
 * Workers Logs bill per event, and logging every request is most of that bill.
 * 10% head sampling keeps the shape of traffic at a tenth of the events.
 */
const WORKER_OBSERVABILITY = { enabled: true, headSamplingRate: 0.1 };

/**
 * Deploy-time values that must be present, checked BEFORE anything is built or
 * created.
 *
 * Two reasons this is up here rather than inline at the binding:
 *
 *  - The backend Worker used to deploy with no secrets at all, which is not a
 *    degraded deploy. better-auth silently falls back to its published default
 *    signing key, so the app comes up healthy while every session cookie and JWT
 *    it issues is forgeable by anyone who reads the package on npm.
 *  - Checked inline, the first failure surfaces only after the web app has been
 *    built and the first Worker is already being created — slow, and it leaves
 *    half-applied state behind. Collected here, a missing secret costs a second
 *    and touches nothing.
 */
const REQUIRED_DEPLOY_ENV = [
    "BACKEND_PUBLIC_ORIGIN",
    "BETTER_AUTH_SECRET",
    "ENCRYPTION_KEY",
    // Gateway -> backend only: the gateway HMAC-signs its calls back to the
    // backend (`/chat/chunks`, usage reports, key validation) and verifies the
    // stream tokens the backend mints. Backend -> gateway goes over the
    // `SERVICE_LLM_GATEWAY` binding and signs nothing.
    "LLM_GATEWAY_SIGNING_SECRET",
    // The gateway's PUBLIC origin (the browser's `/v1/*`): its custom domain and
    // `PUBLIC_GATEWAY_URL`. The backend does not use it — it has the binding.
    "LLM_GATEWAY_URL",
    // Authenticates dispatch to `/_lunora/scheduler/dispatch` — from the jobs
    // queue consumer (`@lunora/queue` sends it as a bearer) and, lacking a
    // `LUNORA_SCHEDULER_SECRET`, from the SchedulerDO too. Unset, the endpoint
    // answers 403 DISPATCH_UNAUTHENTICATED to both, so no scheduled or queued
    // job would ever run on a Worker that deployed green.
    "LUNORA_ADMIN_TOKEN",
    // Signs the host's calls to the shard registry. Unset, the registry refuses to
    // register a shard (RELAY_MISCONFIGURED), so every cross-shard fan-out (data
    // migrations, the account-deletion workflow) misses shards on a Worker that
    // deployed green.
    "LUNORA_RELAY_SECRET",
    "R2_ENDPOINT",
    "SITE_URL",
    // Signs `ctx.storage` download URLs (uploads go through the TUS route,
    // `lib/upload-route.ts`). Unset, every signed download in a stage fails.
    "STORAGE_SIGNING_SECRET",
] as const;

// Destroying and checking drift read the cloud; they need none of the build output or
// secrets below, so the guards stand down. A deploy never sets either variable.
const destroying = process.env.DESTROY === "true" || process.env.READ_ONLY === "true";
const missingDeployEnv = REQUIRED_DEPLOY_ENV.filter((name) => !process.env[name]?.trim());

if (missingDeployEnv.length > 0 && !destroying) {
    throw new Error(
        `Cannot deploy (stage: ${stage}) — these are unset: ${missingDeployEnv.join(", ")}. ` +
            `Set them as repository secrets; there are deliberately no defaults, because a wrong or empty value here deploys a working-looking app with forgeable sessions.`,
    );
}

// `lib/encryption.ts` refuses a short key only when it first loads, on a request
// that needs it, so a bad key would otherwise deploy green.
const encryptionKeyError = destroying ? undefined : encryptionKeyProblem(process.env.ENCRYPTION_KEY?.trim() ?? "");

if (encryptionKeyError) {
    throw new Error(`Cannot deploy (stage: ${stage}) — ${encryptionKeyError}`);
}

// The document parser is a Rust Worker deployed from its prebuilt output
// (`RUST_WORKER_UPLOAD`); Alchemy does not build it. Refused here, before
// anything is created, rather than as a "No files found" halfway through.
if (!RUST_WORKER_OUTPUT.every((file) => existsSync(`./services/document-parser/build/${file}`)) && !destroying) {
    throw new Error(
        "Cannot deploy: services/document-parser/build/ is missing. Run `pnpm --filter document-parser run build:worker` first (needs the Rust toolchain).",
    );
}

// The web app is built ahead of the deploy (`pnpm build` in deploy.yml: every `VITE_*`
// value, the raised heap, OG images, the service worker) and uploaded as built.
if (!existsSync("./apps/web/dist/server/index.js") && !destroying) {
    throw new Error("Cannot deploy: apps/web/dist/server/index.js is missing. Run `pnpm build` in apps/web first.");
}

// Codegen writes Studio's documents to backend/.lunora/studio-assets, and the generated app
// then reads them through the backend's `ASSETS` binding (Lunora #1499).
const studioAssets = backendStudioAssets(".");
const studioAssetsProblem = destroying ? undefined : backendStudioAssetsProblem(".");

if (studioAssetsProblem !== undefined) {
    throw new Error(`Cannot deploy: ${studioAssetsProblem}`);
}

const requireEnv = (name: (typeof REQUIRED_DEPLOY_ENV)[number]): string => process.env[name]?.trim() ?? "";

// The shared secret every call to the document-jobs Worker must carry (`x-internal-secret`). The Worker refuses every call without it, and the
// backend sends it from `DOCUMENT_JOBS_SECRET` (an optional key, bound where set: `optionalEnvPassthrough`); a stage that deploys the Worker must
// therefore have it (see the guard below).
const documentJobsSecret = process.env.DOCUMENT_JOBS_SECRET?.trim() ?? "";

// OFF by default. Declaring document-jobs makes every deploy build `Dockerfile.ocr` (a Rust release build, plus Tesseract from Debian packages) and create a
// container application, so a build, token or registry failure would fail the whole deploy. The owner turns it on, per environment,
// with the repository variable `DOCUMENT_JOBS_ENABLED=true`, after the EU placement of its container is settled (see
// `services/document-jobs/README.md`, "Location"). A stage deployed with it off has none of these resources: turning it off again
// removes them.
const documentJobsEnabled = process.env.DOCUMENT_JOBS_ENABLED === "true";

// With the Worker deployed and bound to the backend, an empty secret would make every call to it a 401 and the backend send an empty header; refuse
// to deploy that, as the other guards do. A stage without the Worker needs none.
if (documentJobsEnabled && documentJobsSecret === "" && !destroying) {
    throw new Error(
        "Cannot deploy: DOCUMENT_JOBS_ENABLED is true but the DOCUMENT_JOBS_SECRET secret is empty, so the backend could not call the document-jobs Worker.",
    );
}

// The container-backed reader sends document text through a container, so production gets it only after its EU placement was checked on staging
// (`services/document-jobs/README.md`, "Location"). `DOCUMENT_JOBS_ENABLED` is a repository-or-environment variable and could reach production by
// accident; this second, explicit switch is the owner saying that check passed. Without it a production deploy with the first one set stops here, before
// the Worker, its container, the binding or the consumer is declared.
const documentJobsEuVerified = process.env.DOCUMENT_JOBS_EU_VERIFIED === "true";

if (documentJobsEnabled && stage === "production" && !documentJobsEuVerified && !destroying) {
    throw new Error(
        'Cannot deploy: DOCUMENT_JOBS_ENABLED is true for production, but DOCUMENT_JOBS_EU_VERIFIED is not. Check the container\'s placement on staging first (services/document-jobs/README.md, "Location"), then set DOCUMENT_JOBS_EU_VERIFIED=true for production.',
    );
}

// OFF by default, only with `DOCUMENT_JOBS_ENABLED`, and never on production (a repository-level variable cannot expose it): the document-jobs Worker gets a workers.dev URL, so the owner can call its
// `GET /placement` (with the secret) and read where the container runs. For a staging check only; unset it and redeploy to remove the URL.
const documentJobsProbe = documentJobsEnabled && stage !== "production" && process.env.DOCUMENT_JOBS_PROBE === "true";

/**
 * The custom domain a Worker should serve on, derived from the origin it is
 * ALREADY built against rather than from config of its own.
 *
 * `SITE_URL`, `BACKEND_PUBLIC_ORIGIN` and `LLM_GATEWAY_URL` are the three
 * origins the app is compiled with and the backend verifies its JWTs against.
 * Taking the hostname from them means a custom domain cannot disagree with the
 * origin the browser was told to use — which is the failure this repo has hit
 * twice already and which is silent both times (a mismatched `PUBLIC_ORIGIN`
 * makes every bearer token verify as anonymous; a mismatched gateway origin
 * CORS-rejects every call). One value, one source.
 *
 * A `*.workers.dev` origin yields NO custom domain, so the same script deploys
 * unchanged before a zone exists. Attaching a custom domain requires the zone to
 * be ACTIVE in this account — a zone still `pending` its nameserver change fails
 * here — so the cutover is: deploy on workers.dev, move the zone, flip the three
 * secrets, redeploy.
 *
 * A redeploy re-uses the hostname it already created (`--adopt` in CI). It does
 * not take over a hostname another Worker is serving: that stays a visible failure.
 */
const customDomain = (origin: string, name: (typeof REQUIRED_DEPLOY_ENV)[number]): string | undefined => {
    if (destroying) {
        return undefined;
    }

    let hostname: string;

    try {
        ({ hostname } = new URL(origin));
    } catch {
        throw new Error(
            `Cannot deploy (stage: ${stage}) — ${name} is not a valid URL: ${JSON.stringify(origin)}. It must be an absolute origin, e.g. https://neore.ai.`,
        );
    }

    return hostname.endsWith(".workers.dev") ? undefined : hostname;
};

/** The domain of shared port previews, where one is set up (`scripts/preview-domain.ts`): without it their relay is not deployed at all. */
const preview = destroying
    ? undefined
    : previewDeploy(process.env, [requireEnv("SITE_URL"), requireEnv("BACKEND_PUBLIC_ORIGIN"), requireEnv("LLM_GATEWAY_URL")], stage);

/**
 * Keys that are safe to ship as a PLAIN worker var. Everything else in the
 * pass-through below is bound as a secret.
 *
 * The default is deliberately "secret": binding a non-secret as a secret costs
 * only dashboard visibility, while binding a secret as plain text puts it in
 * `wrangler` output and in every deployment listing. So this list is the
 * exceptions — ids, hostnames and addresses that are not credentials.
 */
const PLAIN_ENV_KEYS = new Set([
    "AGENT_SENDS_SECRETS",
    "AMADEUS_CLIENT_ID",
    "ANDROID_DATA_ONLY_PUSH",
    "APP_NAME",
    "AUTH_GITHUB_CLIENT_ID",
    "BROWSERBASE_PROJECT_ID",
    "CREEM_PRODUCT_PRO",
    "CREEM_PRODUCT_PRO_YEARLY",
    "CREEM_PRODUCT_TEAM",
    "CREEM_PRODUCT_TEAM_YEARLY",
    "CREEM_YEARLY_CHECKOUT",
    "CREEM_TEST_MODE",
    "DPO_EMAIL",
    "GITHUB_CONNECTOR_CLIENT_ID",
    "GOOGLE_CLIENT_ID",
    "HEADLESS_HOST_SERVICE",
    "GOOGLE_CONNECTOR_CLIENT_ID",
    "MAIL_FROM",
    "MICROSOFT_CLIENT_ID",
    "MICROSOFT_TENANT_ID",
    "OIDC_BUTTON_LABEL",
    "OIDC_CLIENT_ID",
    "OIDC_ISSUER",
    "ORGANIZATION_SECURITY_FEATURES",
    // A switch of its own: the sweep of organizations that have no member counts until it is `true` or `1` (`docs/agents/orphan-sweeps.md`).
    "ORPHAN_ORGANIZATIONS_SWEEP_DELETE",
    // A switch: the backfill of rows that outlived their parent on a shard counts until it is `true` or `1` (`docs/agents/orphan-sweeps.md`).
    "ORPHAN_ROWS_SWEEP_DELETE",
    // A switch: the sweep of a deleted organization's teams counts until it is `true` or `1` (`docs/agents/orphan-sweeps.md`).
    "ORPHAN_TEAMS_SWEEP_DELETE",
    // Plugin feature gate: user ids and a switch, not credentials.
    "PLUGIN_AUTHORING_ALLOWED_USERS",
    "PLUGIN_SERVICES_ALLOWED_USERS",
    "PLUGIN_UI_ALLOWED_USERS",
    "PLUGINS_ALLOWED_USERS",
    "PLUGINS_KILL_SWITCH",
    "POSTHOG_HOST",
    "POSTHOG_PROJECT_ID",
    "R2_BUCKET",
    "R2_ENDPOINT",
    "SIGNUP_INVITE_ONLY",
    "SLACK_CONNECTOR_CLIENT_ID",
    "SPOTIFY_CLIENT_ID",
    "TEAM_PLAN_LIMITS",
    "TEAMMATE_STEERING",
    "TURNSTILE_SITE_KEY",
    // Web Push: the public half is handed to every browser anyway.
    "VAPID_PUBLIC_KEY",
    "VAPID_SUBJECT",
]);

/** A value bound as a secret (`secret_text`); a plain string is bound as `plain_text`. */
const secret = (value: string): Redacted.Redacted<string> => Redacted.make(value);

/**
 * Bind one env var, as a secret unless it is in `PLAIN_ENV_KEYS`.
 *
 * An EMPTY value is always bound plain. It carries nothing worth encrypting,
 * and Cloudflare's secret API is not reliably happy with an empty `secret_text`
 * — which would turn "this optional provider is not configured" into a failed
 * deploy.
 */
const bindEnv = (name: string): string | Redacted.Redacted<string> => {
    const value = process.env[name]?.trim() ?? "";

    if (value === "") {
        return "";
    }

    return PLAIN_ENV_KEYS.has(name) ? value : secret(value);
};

/** The listed env vars that have a value, bound by `bindEnv`. Unset ones stay absent. */
const boundWhereSet = (names: readonly string[]): Record<string, string | Redacted.Redacted<string>> =>
    Object.fromEntries(names.filter((name) => (process.env[name]?.trim() ?? "") !== "").map((name) => [name, bindEnv(name)]));

/**
 * Every key `backend/lunora/lib/env-validation.ts` requires in production, bound
 * whether or not it has a value.
 *
 * This is not belt-and-braces. `http.ts` calls `assertEnv()` on EVERY request and
 * picks the strict schema whenever `ENVIRONMENT !== "development"` — which is
 * both stages here. Most of those fields are a bare `z.string()`, so an ABSENT
 * key fails validation while an EMPTY one passes. Thirty of the forty were never
 * bound, and the result is not a failed deploy: it is a Worker that deploys
 * green and answers 500 with "Environment validation failed" to every request,
 * including the health check.
 *
 * Read from the schema rather than listed here, so a new field in
 * `toolApiEnvSchema` cannot quietly reintroduce the same outage.
 * `backend/deploy-env-bindings.test.ts` fails if this stops covering it.
 */
const requiredEnvPassthrough = Object.fromEntries(REQUIRED_ENV_KEYS.map((name) => [name, bindEnv(name)]));

/**
 * The optional half, bound only where a value exists.
 *
 * These are `.optional()` in the schema, so absence is fine and binding twenty
 * empty strings would only add noise. Passing them through anyway means an
 * operator can turn on PostHog or Featurebase by adding a repo secret, with no
 * change to this file.
 */
const optionalEnvPassthrough = boundWhereSet(OPTIONAL_ENV_KEYS);

/**
 * Cloudflare Email Service, the only mail transport, bound only when a stage opts
 * in with `MAIL_EMAIL_SERVICE=1` and sets `MAIL_FROM`. The binding is what turns
 * on email verification (`email/mailer.ts#deliversMail`), and Email Service
 * rejects an unverified sender domain (`E_SENDER_NOT_VERIFIED`). Following
 * `MAIL_FROM` alone would lock out every password sign-up on a stage that kept an
 * old `MAIL_FROM` (from Resend) but has no Email Service zone in THIS account.
 * Without the opt-in the stage sends no mail and sign-up needs no verification.
 *
 * `MAIL_FROM` itself rides `requiredEnvPassthrough` (the mailer reads it). `allowedSenderAddresses` pins the From to its address.
 * Destination is deliberately left unrestricted: `destinationAddress` /
 * `allowedDestinationAddresses` would cap delivery to verified addresses, and
 * this account sends signup and invitation mail to arbitrary users.
 */
const mailFrom = process.env.MAIL_FROM?.trim() ?? "";
/** `allowedSenderAddresses` takes the bare address of a `Name <addr@host>` sender. */
const mailFromAddress = /<([^<>]+)>\s*$/u.exec(mailFrom)?.[1]?.trim() ?? mailFrom;
const emailServiceOptIn = process.env.MAIL_EMAIL_SERVICE?.trim() === "1";
const useEmailService = mailFrom !== "" && emailServiceOptIn;

if (mailFrom !== "" && !emailServiceOptIn && stage !== "production") {
    // Not fatal: the stage still deploys, just without mail or required verification.
    console.warn(
        `[alchemy] stage ${stage}: MAIL_FROM is set but MAIL_EMAIL_SERVICE is not "1", so no EMAIL binding is created and ` +
            "this stage sends no mail. Set MAIL_EMAIL_SERVICE=1 once MAIL_FROM's domain is an Email Service sending domain here.",
    );
}

/**
 * Turnstile is two independent variables with nothing tying them together, and
 * it fails silently in both directions.
 *
 * `TURNSTILE_SECRET_KEY` alone: better-auth loads its captcha plugin, so every
 * credential endpoint demands a token — while the app, built without
 * `VITE_TURNSTILE_SITE_KEY`, renders no widget to produce one. Sign-up, sign-in
 * and forgot-password all answer `MISSING_RESPONSE`, with a submit button that
 * looks like it simply does nothing.
 *
 * `VITE_TURNSTILE_SITE_KEY` alone: users solve a challenge the server never
 * checks. Protection that looks present and is not.
 *
 * Neither: no captcha at all, which is a deliberate choice and stays allowed.
 * Both is the only other correct state, so require exactly one of those two.
 */
const turnstileSecret = process.env.TURNSTILE_SECRET_KEY?.trim() ?? "";
const turnstileSiteKey = process.env.VITE_TURNSTILE_SITE_KEY?.trim() ?? "";

if (Boolean(turnstileSecret) !== Boolean(turnstileSiteKey) && !destroying) {
    throw new Error(
        `Cannot deploy (stage: ${stage}) — Turnstile is half-configured. ` +
            `TURNSTILE_SECRET_KEY is ${turnstileSecret ? "set" : "unset"} and VITE_TURNSTILE_SITE_KEY is ${turnstileSiteKey ? "set" : "unset"}. ` +
            `Set both (the app collects the token, the backend verifies it) or neither. ` +
            `Secret-only kills every credential flow; site-key-only shows a challenge nothing verifies.`,
    );
}

/**
 * Cloudflare Access in front of the web app of a non-production stage. Staging and
 * preview live on public workers.dev URLs; with this on, nobody who is not on the
 * `ADMIN` list even reaches the app. Only the web Worker is gated: the browser calls
 * the backend and the gateway cross-origin, and an Access login on the web hostname
 * does not carry over to theirs (they stay public, but every call needs a session
 * the invite-only sign-up hands out).
 *
 * Opt-in with `ACCESS_ENABLED=true` (a GitHub environment variable): Access needs a
 * Zero Trust organisation in the account and a token with the Access permissions, and a
 * deploy fails without them. Production never uses it.
 */
const accessEmails = (process.env.ADMIN ?? "")
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean);
const accessEnabled = stage !== "production" && process.env.ACCESS_ENABLED === "true";

if (accessEnabled && accessEmails.length === 0 && !destroying) {
    throw new Error(`Cannot deploy (stage: ${stage}) — ACCESS_ENABLED is set but ADMIN lists no address to let through.`);
}

/**
 * Production must be able to send mail. `@lunora/mail` throws without a sender,
 * so with `MAIL_FROM` unset every sign-up, password reset and invitation that
 * sends mail fails. With it set, the EMAIL binding is the transport (see above).
 */
if (stage === "production" && !useEmailService && !destroying) {
    throw new Error(
        "Cannot deploy (stage: production) — no outbound mail. Set MAIL_FROM to a verified sender (a Cloudflare Email Service " +
            "sending domain in this account) and MAIL_EMAIL_SERVICE=1 (a GitHub environment variable under vars, not a secret). " +
            "Without both, password resets and invitations are never sent.",
    );
}

/**
 * Physical names carry the stage; production keeps the bare name. The backend strips
 * the suffix from its queue names to route them (`backend/src/queue-stage.ts`), so the
 * stage must stay the LAST part of a queue name.
 */
const named = (name: string): string => (stage === "production" ? name : `${name}-${stage}`);
const staged = (name: string): string => `${name}-${stage}`;

// Where this stage's stored data is pinned (`DATA_JURISDICTION`, default `eu`; `default` opts a
// non-EU test stage out). Cloudflare fixes it when a resource is created, so it is set on every
// D1 database and R2 bucket below and, through the schema, on the Durable Objects. Queues, KV,
// Vectorize and the Workers themselves take no jurisdiction.
const dataJurisdiction = resolveDataJurisdiction(stage);

const COMPATIBILITY_DATE = "2026-09-01";

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------
// R2 bucket for generated video blobs. Served via GET /v1/videos/:id/content.
const VideoBucket = Cloudflare.R2.Bucket("llm-gateway-videos", { jurisdiction: dataJurisdiction, name: staged("llm-gateway-videos") });

// Cloudflare Queues for video render jobs.
//
// `POST /v1/videos` enqueues a `VideoRenderMessage` on the main queue; the
// Worker's `queue()` handler runs the render. Messages that exhaust the
// retry budget land on the DLQ — the same Worker tails it for logging.
//
// Decoupling the render from the HTTP request lifecycle is what makes this
// migration valuable: the render gets its own CPU/wall-clock budget, free
// retries for transient provider failures, and a clean telemetry root span.
//
// NOT EXPRESSIBLE in Alchemy 2: the 14-day `messageRetentionPeriod` the DLQs had
// (`Queue` takes only a name), so they keep Cloudflare's default until it does.
const VideoRendersDlq = Cloudflare.Queues.Queue("llm-gateway-video-renders-dlq", { name: staged("llm-gateway-video-renders-dlq") });
const VideoRenders = Cloudflare.Queues.Queue("llm-gateway-video-renders", { name: staged("llm-gateway-video-renders") });

// R2 bucket for generated music blobs. Served via GET /v1/music/:id/content.
const MusicBucket = Cloudflare.R2.Bucket("llm-gateway-music", { jurisdiction: dataJurisdiction, name: staged("llm-gateway-music") });

// Cloudflare Queues for music render jobs (same pattern as video — see above).
// Music typically renders faster (<30s) so retry_delay is tighter.
const MusicRendersDlq = Cloudflare.Queues.Queue("llm-gateway-music-renders-dlq", { name: staged("llm-gateway-music-renders-dlq") });
const MusicRenders = Cloudflare.Queues.Queue("llm-gateway-music-renders", { name: staged("llm-gateway-music-renders") });

// Usage/API-key/health tables and the KV namespaces the gateway binds. `migrations`
// applies `migrations/*.sql` on every deploy; a database previously migrated with
// `wrangler d1 migrations apply` is converted ONE WAY to Alchemy's own bookkeeping
// table (`__alchemy_migrations`) on the first deploy.
const GatewayUsageDb = Cloudflare.D1.Database("llm-gateway-usage", {
    jurisdiction: dataJurisdiction,
    migrations: "./services/llm-gateway/migrations",
    name: staged("llm-gateway-usage"),
});

// Native rate-limit bindings for the gateway: one per per-minute limit value, as
// `services/llm-gateway/src/middleware/native-rate-limit.ts` expects. A namespace id
// is account-wide, so production (9101-9108, as in `services/llm-gateway/wrangler.jsonc`)
// and preview (9201-9208) count apart. Moving preview onto production's ids would let
// preview traffic spend a production user's budget.
const RATE_LIMIT_NAMESPACE_BASE = stage === "production" ? 9100 : 9200;
const gatewayRateLimits = Object.fromEntries(
    [2, 5, 15, 20, 30, 60, 120, 600].map((limit, index) => [
        `RATE_LIMIT_${limit}`,
        Cloudflare.RateLimit(`RATE_LIMIT_${limit}`, { namespaceId: RATE_LIMIT_NAMESPACE_BASE + index + 1, simple: { limit, period: 60 } }),
    ]),
);

const GatewayRateLimitKv = Cloudflare.KV.Namespace("llm-gateway-ratelimit", { title: staged("llm-gateway-ratelimit") });
const GatewayPricingKv = Cloudflare.KV.Namespace("llm-gateway-pricing", { title: staged("llm-gateway-pricing") });
const GatewayCacheKv = Cloudflare.KV.Namespace("llm-gateway-cache", { title: staged("llm-gateway-cache") });

// Alchemy owns the real resource ids; the placeholder ids in `backend/wrangler.jsonc`
// exist only to satisfy Lunora's wrangler validator during `lunora codegen` and are
// never deployed.
//
// `lunora deploy` is deliberately NOT used — it wraps `wrangler deploy` and
// would fight this graph. Codegen runs in the build (`pnpm --filter
// @neore/backend codegen`). Table DDL needs no step: the runtime applies root and
// `.shardBy()` tables from the schema, and `.global()` tables are created on first
// access. The schema-drift gate runs in `pnpm build` (`lunora build`), before this
// deploy. A data backfill (`defineMigration`) is a `lunora migrate up <id>` call against the
// new Worker, which this deploy does not make: `deploy.yml` runs every migration declared in
// `backend/lunora/migrations.ts` right after its smoke test, in declaration order
// (`scripts/run-data-migrations.ts`), so a new one needs no workflow edit. Order matters for
// the agent-options backfills: `drop-agent-option-fields`, then
// `session-options-to-session-state`. Without those runs, stored sessions keep the removed
// `agentOptions` fields and stored chunks keep the removed `session_options` event. Without
// `backfill-message-typed-text`, the composer's prompt search (Ctrl+R) finds only prompts
// sent after the deploy. A deploy outside that workflow runs them by hand:
// `LUNORA_ADMIN_TOKEN=… lunora migrate up <id> --prod --yes --url <worker>`.
const BackendDatabase = Cloudflare.D1.Database("neore-backend-db", { jurisdiction: dataJurisdiction, name: named("neore-backend") });

const BackendFiles = Cloudflare.R2.Bucket("neore-backend-files", {
    jurisdiction: dataJurisdiction,
    name: named("neore-files"),
    // TUS uploads stream into multipart uploads. A part of one that never
    // completes is billed and invisible in a listing, so abort it after a week
    // (long enough that a paused, resumable upload can still finish).
    lifecycleRules: [
        {
            abortMultipartUploadsTransition: { condition: { maxAge: 7 * 24 * 60 * 60, type: "Age" } },
            enabled: true,
            id: "abort-incomplete-multipart-uploads",
        },
    ],
});

// One Vectorize index per embedding width, because a vector index pins
// `dimensions` for its whole life. Vectorize caps an index at 1536 dimensions
// (`IndexInvalidConfig: Dimensions must be in range: [32, 1536]`), so no wider
// width exists here or in `backend/lunora/agent/vector/tables.ts`.
const EMBEDDING_DIMENSIONS = [128, 256, 512, 768, 1024, 1408, 1536] as const;

const embeddingIndexes = EMBEDDING_DIMENSIONS.map((dimensions) => ({
    dimensions,
    index: Cloudflare.Vectorize.Index(`neore-embeddings-${dimensions}`, {
        dimensions,
        metric: "cosine",
        name: named(`embeddings-${dimensions}`),
    }),
}));

// Vectorize filters only on properties with a metadata index, and only for
// vectors inserted AFTER the index exists. Message and memory search filter on
// these two keys (`agent/vector/index.ts#searchVectors`); without the indexes
// every filtered query matches nothing.
const EMBEDDING_METADATA_PROPERTIES = ["model_table_threadId", "model_table_userId"] as const;

// Thread title and summary vectors (bge-m3, 1024 wide only) also carry whether their thread is archived
// (`agent/thread-vector-archived.ts`), so a meaning search can filter archived threads before its top-K cut.
// The housekeeping sweep rewrites older vectors once, after this index exists.
const THREAD_VECTOR_METADATA = { dimensions: 1024, indexType: "boolean", propertyName: "archived" } as const;

// Memory vectors (bge-m3, 1024 wide only) also carry their memory's scope (`u`, `b:<botId>` or `p:<projectId>`), so a
// memory search can filter the chat's scopes before its top-K cut: other scopes' rows never crowd it out. Writers stamp it
// and a once-per-shard sweep backfills older vectors after this index exists.
const MEMORY_VECTOR_METADATA = { dimensions: 1024, indexType: "string", propertyName: "memory_scope" } as const;

// Their probe bucket too (`agent/vector/memory-bucket.ts`): the read-back adds it to its filtered query so identical
// embeddings split into a few per query. Vectorize indexes it only for vectors written after this index exists, and builds it
// asynchronously, so the deploy cannot wait for it: the read-back checks the index itself (a canary vector found by the bucket
// filter) before it probes or writes a bucket, and its pass rewrites older vectors once.
const MEMORY_BUCKET_METADATA = { dimensions: 1024, indexType: "string", propertyName: "memory_bucket" } as const;

/**
 * The backend's jobs queue and its DLQ (`backend/lunora/queues.ts`).
 *
 * Agent runs, task rounds, eval cases and coding-agent steps are enqueued here
 * instead of on the SchedulerDO, whose alarm keeps at most six dispatches in
 * flight and waits on each (anolilab/lunora#793). The backend Worker is both
 * producer and consumer.
 *
 * Names, `maxRetries` and `retryDelay` come from the `defineQueue` exports;
 * batch size, batch wait and concurrency from `JOBS_QUEUE_CONSUMER`. Both are
 * what `backend/wrangler.jsonc` is tested against. A non-production deploy
 * suffixes the names with its stage and the backend's `queue()` strips it again
 * (`STAGE` below); the `env.preview` producers in `backend/wrangler.jsonc` are what
 * `lunora dev` and codegen read.
 */
const queueName = (definition: { name?: string }): string => {
    if (!definition.name) {
        throw new Error("backend/lunora/queues.ts: every queue the deploy creates must declare its `name`");
    }

    return definition.name;
};
const jobsName = named(queueName(jobs));
const jobsDlqName = named(queueName(jobsDeadLetters));

const BackendJobsDlq = Cloudflare.Queues.Queue("neore-backend-jobs-dlq", { name: jobsDlqName });
const BackendJobs = Cloudflare.Queues.Queue("neore-backend-jobs", { name: jobsName });
const BackendSubAgents = Cloudflare.Queues.Queue("neore-backend-sub-agents", { name: named(queueName(subAgents)) });

/**
 * Progress, done and failed messages of the document-jobs Worker (`services/document-jobs/src/messages.ts`). `named`, not
 * `staged`: the backend consumes it (`documentExtractions` in `lunora/queues.ts`, attached below only where the Worker is deployed), and its
 * `queue()` strips the stage suffix to route a message, as it does for the jobs queues above. Like the other DLQs its dead-letter queue keeps
 * Cloudflare's default retention (see "Known gap" in docs/agents/build-and-deploy.md) and has no consumer: a message that gives up is
 * covered by the job's own check (`agent/extraction-jobs.ts#reconcileDocumentJob`).
 */
const DocumentExtractionsDlq = Cloudflare.Queues.Queue("document-extractions-dlq", { name: named("document-extractions-dlq") });
const DocumentExtractions = Cloudflare.Queues.Queue("document-extractions", { name: named("document-extractions") });

/**
 * Durable Objects, Workflows and cron triggers the backend needs, taken from the
 * manifest `lunora build --emit-bindings` writes out of the source.
 *
 * These were simply ABSENT here until the manifest was consulted, and none of
 * them fails loudly:
 *
 *  - No `SHARD`/`SCHEDULER` binding means every sharded table read and every
 *    `ctx.scheduler.runAfter` throws at runtime, on a Worker that deployed
 *    "successfully".
 *  - No workflow bindings means GDPR export, account deletion and chat import
 *    have no workflow to run — the exact failure `lunora prepare` warns about,
 *    but only if you run it.
 *  - No `crons` means all six scheduled jobs never fire. Nothing errors; the
 *    work just never happens. Production gets them; a preview deploy does not.
 *
 * Only the stage-INDEPENDENT half is read from the manifest. Class names, the
 * workflow list and the cron expressions come from the code and are identical in
 * every environment. The D1 database, R2 bucket and Vectorize indexes are NOT
 * taken from it: those carry the stage suffix and are Alchemy resources with
 * their own lifecycle, so they stay declared above.
 *
 * Regenerate with `pnpm --filter @neore/backend run build`, which passes
 * `--emit-bindings`. If a table gains a shard, a workflow is added or a cron
 * changes, the manifest moves and this follows without an edit.
 */
/** The manifest's binding entries are a loose union; this is the half we read. */
interface EmittedBinding {
    binding: string;
    className?: string;
    resource?: string;
    sqlite?: boolean;
    type: string;
}

const emitted = backendBindings.bindings as EmittedBinding[];

// Alchemy 2 creates new Durable Object classes SQLite-backed, which is what every
// class in the manifest is (`sqlite: true`); a KV-backed class would need a different tool.
const backendDurableObjects = Object.fromEntries(
    emitted
        .filter((binding) => binding.type === "durable_object")
        .map((binding) => {
            if (binding.sqlite !== true) {
                throw new Error(`backend/lunora-bindings.json: ${binding.binding} is not SQLite-backed, which Alchemy 2 cannot create.`);
            }

            return [binding.binding, Cloudflare.DurableObject(binding.className as string)] as const;
        }),
);

const backendWorkflows = Object.fromEntries(
    emitted
        .filter((binding) => binding.type === "workflow")
        .map((binding) => [
            binding.binding,
            // `resource` is the workflow NAME (`account-deletion-workflow`), which is what
            // Cloudflare provisions; `className` is the exported class it dispatches to.
            // Suffixed per stage like every other named resource here, so preview cannot
            // adopt production's.
            Cloudflare.Workflow(binding.className as string, { workflowName: named(binding.resource as string) }),
        ]),
);

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------
// Document parser service – Rust (workers-rs + xberg) on Cloudflare Workers
//
// PRIVATE (`workersDev: false`): no workers.dev URL and no route, so the backend's
// `SERVICE_DOCUMENT_PARSER` binding is the only way in, and the Worker carries
// no auth of its own.
//
// Uploaded AS BUILT (`bundle: false`): `pnpm --filter document-parser run
// build:worker` (worker-build) already emitted the bundled ES module and its
// wasm, and the deploy job runs it before this script (guarded above).
export const DocumentParser = Cloudflare.Worker("document-parser", {
    ...RUST_WORKER_UPLOAD,
    compatibility: { date: COMPATIBILITY_DATE },
    // Parsing is pure CPU: dense text under the 600-page cap, rendered as Markdown,
    // can pass the 30s default. 60s = the backend's own deadline for the call
    // (`FETCH_TIMEOUT_LONG_MS`); past that nobody is waiting for the answer.
    limits: { cpuMs: 60_000 },
    main: "./services/document-parser/build/index.js",
    name: named("document-parser"),
    observability: WORKER_OBSERVABILITY,
    placement: { mode: "smart" },
    workersDev: false,
});

// Alchemy 2.0.0-beta.81 types `constraints` as `{ tier?: number }`, but it passes `constraints` and `schedulingPolicy` unchanged to
// the API (`ContainerProvider.js`, `scalingDefaults`), whose SDK request schema is `constraints: Unknown`. This is the same value as
// wrangler's `containers.constraints.jurisdiction`. A variable, not a literal, so the wider shape needs no cast.
const DOCUMENT_JOBS_CONSTRAINTS: { jurisdiction: "eu"; tier?: number } = { jurisdiction: "eu" };

// Document jobs – the front of the document-parser container (plan 041), on Cloudflare Containers
//
// One `ExtractionJob` Durable Object per job, each with its own container instance (`standard-1`: ½ vCPU, 4 GiB, 8 GB disk),
// running the native server of `services/document-parser`. PRIVATE: no workers.dev URL and no route, and every call must carry
// `DOCUMENT_JOBS_SECRET`. It reads documents from the backend's bucket, writes `extracted/<fileId>/` back, and reports to the
// `document-extractions` queue. Bound to the backend (`SERVICE_DOCUMENT_JOBS`) only where `DOCUMENT_JOBS_ENABLED` is set, and called only for the
// files of people with the PostHog flag `documentParserJobs`: the wasm `DocumentParser` above stays the parser for every other file.
//
// The image is built by Docker during the deploy, from `Dockerfile.ocr` (Tesseract in): Alchemy passes no build arguments for a
// Dockerfile it builds, so the OCR default lives in its own file (`services/document-jobs/src/dockerfile.test.ts` keeps it
// identical to `Dockerfile` otherwise). `.dockerignore` keeps `target/` out of the build context.
export const DocumentJobs = Cloudflare.Worker("document-jobs", {
    build: WORKER_BUILD,
    // `durable_object_io_tasks_prevent_eviction` holds pending I/O for 15 minutes at most; the container library's alarm loop and the
    // job's own watchdog schedule are what keep a job of up to two hours going (see `extraction-job.ts`).
    compatibility: { date: COMPATIBILITY_DATE, flags: ["nodejs_compat_v2", "durable_object_io_tasks_prevent_eviction"] },
    env: {
        DOCUMENT_EXTRACTIONS: DocumentExtractions,
        // The class is `ExtractionJob` in `services/document-jobs/src/extraction-job.ts`: Alchemy names it after this key.
        ExtractionJob: Cloudflare.Container("ExtractionJob", {
            // Pinned to the EU. Cloudflare: with the `default` policy "an application can set `constraints` with `jurisdiction = "eu"`"
            // (EEUR and WEUR); the `durable_object` policy "does not support application-level ... EU and US jurisdiction settings".
            constraints: DOCUMENT_JOBS_CONSTRAINTS,
            context: "./services/document-parser",
            dockerfile: "Dockerfile.ocr",
            instanceType: "standard-1",
            maxInstances: 10,
            // With a jurisdiction, wrangler pushes to the EU registry; Alchemy uses `registry.cloudflare.com` unless told, and takes this
            // value as the registry host for the push, the credentials and the image reference.
            registryId: "eu.registry.cloudflare.com",
            schedulingPolicy: "default",
        }),
        FILES: BackendFiles,
        ...(documentJobsSecret === "" ? {} : { INTERNAL_SECRET: secret(documentJobsSecret) }),
    },
    // Parsing runs in the container; this is JSON and R2 and queue calls, over a stream that can last two hours.
    limits: { cpuMs: 300_000 },
    main: "./services/document-jobs/src/index.ts",
    name: named("document-jobs"),
    observability: WORKER_OBSERVABILITY,
    // Private, except while the staging placement probe is on (`documentJobsProbe`).
    workersDev: documentJobsProbe,
});

// NSFW checker service – Hono on Cloudflare Workers
//
// PRIVATE, like the document parser: reached only through `SERVICE_NSFW_CHECKER`.
export const NsfwChecker = Cloudflare.Worker("nsfw-checker", {
    build: WORKER_BUILD,
    compatibility: { date: COMPATIBILITY_DATE, flags: ["nodejs_compat_v2"] },
    env: {
        AI: Cloudflare.Workers.AI(),
        NODE_ENV: stage === "production" ? "production" : "development",
    },
    main: "./services/nsfw-checker/src/index.ts",
    name: named("nsfw-checker"),
    observability: WORKER_OBSERVABILITY,
    placement: { mode: "smart" },
    workersDev: false,
});

// Browser renderer service – @cloudflare/playwright on Cloudflare Workers
// Replaces Browserbase for AI agent browser automation.
// Uses CF Browser Rendering binding for serverless headless Chrome.
// PRIVATE, like the document parser: reached only through `SERVICE_BROWSER_RENDERER`.
export const BrowserRenderer = Cloudflare.Worker("browser-renderer", {
    // No kept names: a function handed to `page.evaluate` runs in the page as its source text, where the `__name(…)`
    // helper a kept name is wrapped in does not exist.
    build: { ...WORKER_BUILD, output: { ...WORKER_BUILD.output, keepNames: false } },
    compatibility: { date: "2025-09-15", flags: ["nodejs_compat"] },
    env: {
        BROWSER: Cloudflare.Browser(),
        NODE_ENV: stage === "production" ? "production" : "development",
        // The hold on each browser session every isolate sees (`src/session-lock.ts`); created SQLite-backed, as
        // `wrangler.jsonc`'s migration declares it.
        SESSION_LOCK: Cloudflare.DurableObject("SessionLock"),
    },
    main: "./services/browser-renderer/src/index.ts",
    name: named("browser-renderer"),
    observability: WORKER_OBSERVABILITY,
    placement: { mode: "smart" },
    workersDev: false,
});

// Advisor companion – generated by Lunora (`studio.companion` in backend/lunora.config.ts)
//
// Serves the advisor procedure list a hosted Studio scores the Advisors health map
// against, so the list stays out of the backend bundle. PRIVATE, like the document
// parser: the backend forwards `/__lunora/advisor-procedures` to it over
// `ADVISOR_COMPANION` after its own admin check, and the Worker checks nothing itself.
// The name matches the one codegen derives from `neore-backend` for `lunora dev`.
export const AdvisorCompanion = Cloudflare.Worker("advisor-companion", {
    build: WORKER_BUILD,
    compatibility: { date: COMPATIBILITY_DATE },
    main: "./backend/lunora/_generated/companion/src/worker.ts",
    name: named("neore-backend-advisor"),
    observability: WORKER_OBSERVABILITY,
    workersDev: false,
});

// Preview relay – shows a dev server on a person's computer on their other devices, for an hour at most.
//
// Declared only where a domain of its own is set up (`preview` above). Its hosts are one random label below that domain per share, which the
// zone's own certificate covers; the DNS record only makes Cloudflare answer for them, there is no server behind it.
//
// Observability is OFF and must stay off: a logged address would hold what the person looks at.
const PreviewRelay = ({ domain, ticketKey, zoneId }: NonNullable<typeof preview>) =>
    Cloudflare.Worker("preview-relay", {
        build: WORKER_BUILD,
        // `enable_request_signal`: a viewer that goes away stops its request at the computer.
        compatibility: { date: COMPATIBILITY_DATE, flags: ["enable_request_signal"] },
        env: {
            DATA_JURISDICTION: dataJurisdiction,
            PREVIEW_DOMAIN: domain,
            PREVIEW_SHARE: Cloudflare.DurableObject("PreviewShare"),
            PREVIEW_TICKET_KEY: secret(ticketKey),
            SITE_URL: requireEnv("SITE_URL"),
        },
        main: "./services/preview-relay/src/index.ts",
        name: named("preview-relay"),
        observability: { enabled: false },
        routes: [{ pattern: `*.${domain}/*`, zoneId }],
        workersDev: false,
    });

// The embeddings Worker (`services/embeddings`) is not deployed: nothing calls it,
// memory and knowledge embed through the gateway. Its source stays in the repo.
// Deploying it again means declaring it here and giving it a caller.

// Main application – TanStack Start on Cloudflare Workers
//
// The app is pre-built by deploy.yml's "Build app" step (`pnpm build`: OG images,
// vite build, SW gen, tsc) — that step is where every `VITE_*` value and the
// raised NODE_OPTIONS heap live. This Worker only UPLOADS the result
// (`bundle: false`): dist/server/index.js with its chunks, and dist/client as
// assets. It is a plain Worker rather than `Website.Vite` because that one runs
// `vite build` itself, in this step's environment — no `VITE_*` secrets, so the
// shipped bundle would have no backend URL — and replaces `@cloudflare/vite-plugin`.
// The assets block is `apps/web/wrangler.jsonc`'s.
export const Website = Cloudflare.Worker("website", {
    assets: {
        directory: "./apps/web/dist/client",
        htmlHandling: "none",
        notFoundHandling: "none",
        // Server routes that override static files in dist/client.
        runWorkerFirst: ["/robots.txt", "/sitemap.xml"],
    },
    bundle: false,
    compatibility: {
        date: COMPATIBILITY_DATE,
        // The server routes read these through `process.env` (`api/scribe-token.ts`,
        // `lib/posthog/server.ts`). Since 2025-04-01 nodejs_compat fills it from the
        // bindings by default (`nodejs_compat_populate_process_env`).
        // `global_fetch_strictly_public`: the auth proxy and the server-side calls reach the
        // backend by its public URL. Without the flag a Worker's fetch to another Worker of
        // the SAME ACCOUNT on workers.dev (every non-production stage) is refused by the
        // runtime with a 404 ("error code: 1042"), so sign-up and every server-rendered
        // call failed in 3 ms while the backend answered fine to a browser.
        flags: ["nodejs_compat_v2", "global_fetch_strictly_public"],
    },
    domain: customDomain(requireEnv("SITE_URL"), "SITE_URL"),
    env: {
        ...boundWhereSet(["ELEVENLABS_API_KEY", "POSTHOG_PERSONAL_API_KEY"]),
        // Signs the visitor's address on the calls this Worker makes for them (`packages/client-address`). The backend derives the same key.
        CLIENT_ADDRESS_KEY: secret(await clientAddressKey(requireEnv("LLM_GATEWAY_SIGNING_SECRET"))),
    },
    // Only the web Worker, and only where ACCESS_ENABLED asks for it (see above).
    ...(accessEnabled ? { access: { policies: [{ decision: "allow" as const, include: accessEmails.map((email) => ({ email })) }], previews: false } } : {}),
    main: "./apps/web/dist/server/index.js",
    name: named("neore-chat"),
    observability: WORKER_OBSERVABILITY,
    placement: { mode: "smart" },
    // Under Cloudflare's 64 MiB module cap only because the browser-only chunks are left out.
    rules: WEB_UPLOAD_RULES,
});

// ---------------------------------------------------------------------------
// Storybook – the static build of apps/web's Storybook, on preview stages only
// ---------------------------------------------------------------------------
//
// The build runs in the deploy workflow's `build-storybook` job, which holds no secrets, and the
// output is in `outdir` before Alchemy starts. The command is a no-op, so no Storybook code, addon
// or story module runs in the job that holds the deploy secrets.
const Storybook = Cloudflare.Website.StaticSite("storybook", {
    command: "true",
    compatibility: { date: COMPATIBILITY_DATE },
    name: named("neore-storybook"),
    observability: WORKER_OBSERVABILITY,
    outdir: "./apps/web/storybook-static",
});

// ---------------------------------------------------------------------------
// LLM Gateway service – Hono on Cloudflare Workers
// ---------------------------------------------------------------------------
// Proxies all LLM API calls with token counting, cost tracking,
// smart routing, and usage analytics. D1 for usage storage, KV for rate limiting.
// NOTE: provider API keys must be set as Cloudflare secrets.
const llmGatewayEnv = (siteOrigins: Output.Output<string | undefined>) => ({
    APP_NAME: "llm-gateway",
    APP_VERSION: "1.0.0",
    // `siteOrigins` is the Website's workers.dev origin, ALREADY a full origin — built
    // as `https://${...}` once, it produced `https://https://…`, and
    // `middleware/security.ts` splits ALLOWED_ORIGINS on "," and compares each entry
    // to the request's `Origin` header verbatim. It never matched, so every browser
    // call to the gateway was CORS-rejected — i.e. no chat at all, from a gateway
    // that looked configured.
    //
    // SITE_URL leads because that is the origin users actually arrive on
    // (a custom domain, once one is attached); the workers.dev URL is kept
    // alongside it so the deploy stays reachable before that happens.
    ALLOWED_ORIGINS: Output.map(siteOrigins, (workersDevOrigin) =>
        [
            ...new Set([requireEnv("SITE_URL"), workersDevOrigin ?? ""].filter((origin) => origin !== "")),
            ...(stage === "production" ? [] : ["http://localhost:3005", "http://localhost:5173", "http://localhost:4173"]),
        ].join(","),
    ),
    CACHE_KV: GatewayCacheKv,
    // The Lunora backend origin this gateway forwards to.
    //
    // Unbound, `forwardToBackend` in `routes/v1/chat.ts` answers every chat
    // request with a 500 `{"error":"Gateway not configured"}`, and the chunk
    // relay, the API-key check in `middleware/auth.ts` and the usage reporter
    // all fail the same way. Since the browser reaches the backend THROUGH
    // this worker, missing it means the product does nothing at all.
    //
    // Same value as the backend's own PUBLIC_ORIGIN and the app's
    // VITE_LUNORA_URL: three names for one origin, and drift between them
    // fails silently.
    LUNORA_URL: requireEnv("BACKEND_PUBLIC_ORIGIN"),
    MUSIC_BUCKET: MusicBucket,
    MUSIC_RENDER_QUEUE: MusicRenders,
    // Every deployed stage is public on workers.dev: no stack traces, docs or MOCK_LLM outside wrangler dev.
    NODE_ENV: "production",
    PRICING_KV: GatewayPricingKv,
    // Where user-facing gateway errors deep-link their "fix-it" actions.
    PUBLIC_DASHBOARD_URL: requireEnv("SITE_URL"),
    // This gateway's own canonical origin.
    //
    // `resolveCanonicalOrigin` prefers this over the request Host header when
    // it mints polling, content and webhook URLs — the header is attacker-
    // controlled, and a spoofed one would point a client at an origin where
    // the stream token (bearer-equivalent) gets replayed.
    PUBLIC_GATEWAY_URL: requireEnv("LLM_GATEWAY_URL"),
    RATE_LIMIT_KV: GatewayRateLimitKv,
    ...gatewayRateLimits,
    // The same secret the backend gets as LLM_GATEWAY_SIGNING_SECRET, from
    // the same source. It signs the gateway's calls BACK to the backend
    // (chunk polling, usage reports, key validation) and verifies the stream
    // tokens the backend mints — equal on both ends or every one is a 401.
    // It no longer guards `/internal/*`: those are served only to the
    // backend's `SERVICE_LLM_GATEWAY` binding, through the `InternalApi`
    // entrypoint, and the public handler answers them 404.
    SIGNING_SECRET: secret(requireEnv("LLM_GATEWAY_SIGNING_SECRET")),
    USAGE_DB: GatewayUsageDb,
    VIDEO_BUCKET: VideoBucket,
    VIDEO_RENDER_QUEUE: VideoRenders,
    AI: Cloudflare.Workers.AI(),
    // Platform fee on BYOK model calls, as a fraction of model cost (0..1).
    // Bound only where set: unset, the gateway's `resolveByokFeeRate` uses its
    // 0.10 default; an invalid value is logged and also falls back to 0.10.
    ...((process.env.BYOK_FEE_RATE?.trim() ?? "") === "" ? {} : { BYOK_FEE_RATE: process.env.BYOK_FEE_RATE!.trim() }),
    // Platform provider keys. Optional in `AppEnv`, so the gateway boots
    // without them — and then every model call fails unless the user brought
    // their own key. Bound only where set, so an unconfigured provider stays
    // absent rather than becoming an empty-string key that looks present.
    ...boundWhereSet([
        "BFL_API_KEY",
        "CLOUDFLARE_ACCOUNT_ID",
        "CLOUDFLARE_API_KEY",
        "DAILY_REQUEST_LIMITS",
        "DAILY_TOKEN_LIMITS",
        "FAL_API_KEY",
        "GATEWAY_ADMIN_USER_IDS",
        "GOOGLE_API_KEY",
        "GROQ_API_KEY",
        "OPENAI_API_KEY",
        "OPENROUTER_API_KEY",
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "OTEL_EXPORTER_OTLP_HEADERS",
        "REQUESTY_API_KEY",
        "TOKENS_PER_MINUTE_LIMITS",
        "XAI_API_KEY",
    ]),
});

// Status check – asks each minute whether Neore works, for the public status page (`services/status-check`)
//
// Its workers.dev address is public and answers `/status.json` only: not a host of our zone, so the page still hears from it when the zone is
// in trouble. The page itself is hosted elsewhere.
const StatusDb = Cloudflare.D1.Database("status-check-db", {
    jurisdiction: dataJurisdiction,
    migrations: "./services/status-check/migrations",
    name: named("status-check"),
});

/** The index knowledge search asks (`bge-m3`). */
const knowledgeIndex = embeddingIndexes.find(({ dimensions }) => dimensions === 1024)!.index;

export const StatusCheck = Cloudflare.Worker("status-check", {
    build: WORKER_BUILD,
    // `global_fetch_strictly_public`: it asks for our own public addresses as a visitor does (see `Website`).
    compatibility: { date: COMPATIBILITY_DATE, flags: ["nodejs_compat_v2", "global_fetch_strictly_public"] },
    // Production only, as the other schedules.
    crons: stage === "production" ? ["* * * * *"] : [],
    env: {
        BACKEND_URL: requireEnv("BACKEND_PUBLIC_ORIGIN"),
        BROWSER_RENDERER: BrowserRenderer,
        DB: StatusDb,
        DOCUMENT_PARSER: DocumentParser,
        GATEWAY_URL: requireEnv("LLM_GATEWAY_URL"),
        KNOWLEDGE_INDEX: knowledgeIndex,
        SITE_URL: requireEnv("SITE_URL"),
    },
    main: "./services/status-check/src/index.ts",
    name: named("status-check"),
    observability: WORKER_OBSERVABILITY,
});

// ---------------------------------------------------------------------------
// The stack
// ---------------------------------------------------------------------------
export default Alchemy.Stack(
    "neore-chat",
    {
        providers: Cloudflare.providers(),
        // Persisted in a Worker + Durable Object in this account, bootstrapped by the
        // first `alchemy deploy --yes` (CI=true). Locally the default is `.alchemy/`.
        state: Cloudflare.state(),
    },
    Effect.gen(function* () {
        const website = yield* Website;
        const storybook = stage === "production" ? undefined : yield* Storybook;

        const previewRelay = preview === undefined ? undefined : yield* PreviewRelay(preview);

        if (preview !== undefined) {
            yield* Cloudflare.DNS.Record("preview-relay-hosts", {
                comment: "Shared port previews (services/preview-relay)",
                content: "100::",
                name: `*.${preview.domain}`,
                proxied: true,
                type: "AAAA",
                zoneId: preview.zoneId,
            });
        }

        const gateway = yield* Cloudflare.Worker("llm-gateway", {
            build: WORKER_BUILD,
            // Pricing refresh, tier pools, usage aggregation, circuit-breaker reset.
            // Production only, for the same reason as the backend's crons.
            // `global_fetch_strictly_public`: the gateway calls the backend by its public URL,
            // which on workers.dev is another Worker of this account (see `Website`).
            // `enable_request_signal`: the request's signal aborts when the caller disconnects, so a cancelled model call stops at the provider.
            compatibility: { date: COMPATIBILITY_DATE, flags: ["nodejs_compat_v2", "global_fetch_strictly_public", "enable_request_signal"] },
            crons: stage === "production" ? [...GATEWAY_CRONS] : [],
            domain: customDomain(requireEnv("LLM_GATEWAY_URL"), "LLM_GATEWAY_URL"),
            env: llmGatewayEnv(website.url),
            // Video renders can spend most of their wall-clock waiting on provider
            // HTTP calls, but the render handler still needs more than the default
            // 30s CPU ceiling on cold paths (R2 streaming + token accounting).
            // 5 min is the platform maximum.
            limits: { cpuMs: 300_000 },
            main: "./services/llm-gateway/src/index.ts",
            name: named("llm-gateway"),
            observability: WORKER_OBSERVABILITY,
            placement: { mode: "smart" },
        });

        // Queue consumers. `maxRetries` + the first delivery is the attempt count the
        // consumers assume: VIDEO_RENDER_MAX_ATTEMPTS / MUSIC_RENDER_MAX_ATTEMPTS in
        // `services/llm-gateway/src/queue/` MUST stay aligned with `maxRetries` + 1 —
        // the consumer's ack-vs-retry decision is gated on that constant, and a
        // mismatch silently drops messages on the final attempt before the DLQ.
        const videoRenders = yield* VideoRenders;
        const videoRendersDlq = yield* VideoRendersDlq;
        const musicRenders = yield* MusicRenders;
        const musicRendersDlq = yield* MusicRendersDlq;

        yield* Cloudflare.Queues.Consumer("llm-gateway-video-renders-consumer", {
            deadLetterQueue: videoRendersDlq.queueName,
            queueId: videoRenders.queueId,
            scriptName: gateway.workerName,
            settings: {
                // One render per invocation — each render is heavy and we already get
                // parallelism via maxConcurrency.
                batchSize: 1,
                // Up to 10 concurrent render invocations cluster-wide. Each invocation
                // drives one provider HTTP call; cap reflects the provider rate budget
                // we're willing to spend.
                maxConcurrency: 10,
                // 2 retries on top of the initial delivery = 3 total attempts. After that, DLQ.
                maxRetries: 2,
                // Don't wait — flush each message immediately.
                maxWaitTimeMs: 1000,
                // 60s backoff matches the consumer's retry decision in queue/video-render-consumer.ts.
                retryDelay: 60,
            },
        });
        yield* Cloudflare.Queues.Consumer("llm-gateway-video-renders-dlq-consumer", {
            queueId: videoRendersDlq.queueId,
            scriptName: gateway.workerName,
            // DLQ is observed for logging, not retried. Use a small batch + low
            // concurrency since these are rare.
            settings: { batchSize: 10, maxConcurrency: 1, maxRetries: 0, maxWaitTimeMs: 30_000 },
        });
        yield* Cloudflare.Queues.Consumer("llm-gateway-music-renders-consumer", {
            deadLetterQueue: musicRendersDlq.queueName,
            queueId: musicRenders.queueId,
            scriptName: gateway.workerName,
            settings: {
                batchSize: 1,
                maxConcurrency: 10,
                maxRetries: 2,
                maxWaitTimeMs: 1000,
                // 30s backoff matches MUSIC_RENDER_RETRY_DELAY_SECONDS — music providers
                // usually clear transient failures faster than video.
                retryDelay: 30,
            },
        });
        yield* Cloudflare.Queues.Consumer("llm-gateway-music-renders-dlq-consumer", {
            queueId: musicRendersDlq.queueId,
            scriptName: gateway.workerName,
            settings: { batchSize: 10, maxConcurrency: 1, maxRetries: 0, maxWaitTimeMs: 30_000 },
        });

        for (const { dimensions, index } of embeddingIndexes) {
            const vectorIndex = yield* index;

            for (const propertyName of EMBEDDING_METADATA_PROPERTIES) {
                // The logical id is built from the dimensions: `vectorIndex.indexName` is an
                // Output, and in a template it would collapse every id to "[object Object]-…".
                yield* Cloudflare.Vectorize.MetadataIndex(`neore-embeddings-${dimensions}-${propertyName}`, {
                    indexName: vectorIndex.indexName,
                    indexType: "string",
                    propertyName,
                });
            }

            for (const metadata of [THREAD_VECTOR_METADATA, MEMORY_VECTOR_METADATA, MEMORY_BUCKET_METADATA]) {
                if (dimensions === metadata.dimensions) {
                    yield* Cloudflare.Vectorize.MetadataIndex(`neore-embeddings-${dimensions}-${metadata.propertyName}`, {
                        indexName: vectorIndex.indexName,
                        indexType: metadata.indexType,
                        propertyName: metadata.propertyName,
                    });
                }
            }
        }

        const backend = yield* Cloudflare.Worker("neore-backend", {
            // Studio's documents (OpenAPI, OpenRPC, architecture) behind the `ASSETS` binding, with
            // every request going to the Worker first. None before Lunora #1499; see `backendStudioAssets`.
            ...(studioAssets ? { assets: studioAssets } : {}),
            // Minified, React production builds, English-only zod locales — see
            // scripts/worker-bundle.ts. `wrangler.jsonc`'s `minify` does not reach this.
            build: BACKEND_BUILD,
            // See backend/wrangler.jsonc: `durable_object_io_tasks_prevent_eviction` keeps a
            // Durable Object alive for its pending I/O.
            // `global_fetch_strictly_public`: the jobs queue and the scheduler dispatch each
            // job to the backend's own public URL, which on workers.dev is a Worker of this
            // account (see `Website`); without the flag every dispatch was a 404 (1042) and
            // the guest-account merge after sign-up never ran.
            compatibility: { date: "2026-06-10", flags: ["nodejs_compat", "durable_object_io_tasks_prevent_eviction", "global_fetch_strictly_public"] },
            // Production only: a preview has no traffic to justify a tick every minute.
            crons: stage === "production" ? [...backendBindings.crons] : [],
            domain: customDomain(requireEnv("BACKEND_PUBLIC_ORIGIN"), "BACKEND_PUBLIC_ORIGIN"),
            env: {
                // First, so every explicit binding below overrides its pass-through
                // counterpart — `ENVIRONMENT`, `SITE_URL` and friends are derived here,
                // not copied from the deploy runner's environment.
                ...requiredEnvPassthrough,
                ...optionalEnvPassthrough,
                ...backendDurableObjects,
                ...backendWorkflows,
                DB: BackendDatabase,
                FILES: BackendFiles,
                // Producer bindings under the names codegen derives from the exports
                // (`queueBindingName`); the DLQ's is how `@lunora/queue` would re-send
                // a message — it is bound for every declared queue.
                QUEUE_JOBS: BackendJobs,
                QUEUE_JOBS_DEAD_LETTERS: BackendJobsDlq,
                QUEUE_SUB_AGENTS: BackendSubAgents,
                LUNORA_ADMIN_TOKEN: secret(requireEnv("LUNORA_ADMIN_TOKEN")),
                LUNORA_RELAY_SECRET: secret(requireEnv("LUNORA_RELAY_SECRET")),
                NODE_ENV: stage === "production" ? "production" : "development",

                // Signing, encryption and the outbound services the backend cannot boot
                // without. `lib/env-validation.ts` is the full list; these are the ones
                // that were never bound at all.
                ADMIN: process.env.ADMIN ?? "",
                AUTH_SECRET: secret(requireEnv("BETTER_AUTH_SECRET")),
                BETTER_AUTH_SECRET: secret(requireEnv("BETTER_AUTH_SECRET")),
                ENCRYPTION_KEY: secret(requireEnv("ENCRYPTION_KEY")),
                ENVIRONMENT: stage === "production" ? "production" : "preview",
                // Empty in production. The backend strips it from the queue names it is
                // delivered (`backend/src/queue-stage.ts`).
                STAGE: stage === "production" ? "" : stage,
                JWKS: process.env.JWKS ?? "",
                // Verifies the gateway's calls back here and signs stream tokens. The
                // backend reaches the gateway itself over `SERVICE_LLM_GATEWAY` below.
                LLM_GATEWAY_SIGNING_SECRET: secret(requireEnv("LLM_GATEWAY_SIGNING_SECRET")),

                // The sibling Workers, as service bindings under the names Lunora
                // generates from `backend/lunora.config.ts` (`SERVICE_<KEY>`, also
                // written into backend/wrangler.jsonc `services[]`). No URL, no secret:
                // the three private ones have no other way in, and the gateway's
                // internal routes answer only its `InternalApi` entrypoint. Unbound, a
                // call fails naming the binding (`ctx.services.<key>`), and the optional
                // features (text extraction, NSFW check, browser tool) skip themselves.
                SERVICE_BROWSER_RENDERER: BrowserRenderer,
                SERVICE_DOCUMENT_PARSER: DocumentParser,
                // The container-backed document reader and its queue, only where the Worker is deployed (`DOCUMENT_JOBS_ENABLED`; staging first, because
                // its container must be proven to run in the EU before production gets it: `services/document-jobs/README.md`, "Location"). Unbound, the
                // backend reads every document with `SERVICE_DOCUMENT_PARSER`, and `DOCUMENT_JOBS_SECRET` (bound where set) is not used.
                ...(documentJobsEnabled
                    ? {
                          QUEUE_DOCUMENT_EXTRACTIONS: DocumentExtractions,
                          SERVICE_DOCUMENT_JOBS: DocumentJobs,
                      }
                    : {}),
                SERVICE_LLM_GATEWAY: Cloudflare.WorkerEntrypoint(gateway, "InternalApi"),
                SERVICE_NSFW_CHECKER: NsfwChecker,
                // Shared port previews, where they are set up: without the relay's domain and key the backend answers as if there were none.
                ...(previewRelay === undefined || preview === undefined
                    ? {}
                    : {
                          PREVIEW_DOMAIN: preview.domain,
                          PREVIEW_TICKET_KEY: secret(preview.ticketKey),
                          SERVICE_PREVIEW_RELAY: Cloudflare.WorkerEntrypoint(previewRelay, "RelayControl"),
                      }),
                // Lunora's own binding, not a `services` key: the backend forwards the
                // hosted Studio's advisor route to it. Unbound, that route answers 404 and
                // the Studio says the companion is not deployed.
                ADVISOR_COMPANION: AdvisorCompanion,
                // `MAIL_FROM` rides `requiredEnvPassthrough` above; only the Email
                // Service binding is decided here. See `email/mailer.ts`.
                ...(useEmailService ? { EMAIL: Cloudflare.Email.SendEmail("EMAIL", { allowedSenderAddresses: [mailFromAddress] }) } : {}),
                R2_ENDPOINT: requireEnv("R2_ENDPOINT"),
                SITE_URL: requireEnv("SITE_URL"),
                STORAGE_SIGNING_SECRET: secret(requireEnv("STORAGE_SIGNING_SECRET")),

                // The JWKS URL bearer tokens verify against, the base for signed storage
                // URLs, and the origin `ctx.scheduler` + crons dispatch back to.
                //
                // No default. A `workers.dev` URL is
                // `<worker>.<account-subdomain>.workers.dev`, and this script cannot know
                // the account subdomain — the single-label guess that used to be here
                // resolves to nothing, so the JWKS fetch could never succeed and every
                // browser RPC came back FORBIDDEN_SHARD.
                // The SchedulerDO reads this from its own env; without it every
                // `ctx.scheduler.runAfter/runAt` fails with "LUNORA_ORIGIN_URL env
                // binding must be set on the SchedulerDO". Same value as PUBLIC_ORIGIN —
                // it is the origin the scheduler calls back on.
                LUNORA_ORIGIN_URL: requireEnv("BACKEND_PUBLIC_ORIGIN"),
                PUBLIC_ORIGIN: requireEnv("BACKEND_PUBLIC_ORIGIN"),
                // Lunora's identity memo would otherwise reuse a resolved session for
                // better-auth's cookie-cache window (60 s), so a revoked session or a
                // changed role keeps authorising for that long. 0 = resolve per request.
                LUNORA_IDENTITY_CACHE_MS: "0",

                // Both halves. `auth.ts` loads the captcha plugin only when it has the
                // secret AND knows a site key exists, so binding one without the other
                // degrades to "no captcha" rather than locking every credential flow.
                // The guard above refuses to deploy in that state regardless.
                TURNSTILE_SECRET_KEY: turnstileSecret,
                TURNSTILE_SITE_KEY: turnstileSiteKey,
                ...Object.fromEntries(embeddingIndexes.map(({ dimensions, index }) => [`EMBEDDINGS_${dimensions}`, index])),
            },
            main: "./backend/src/server.ts",
            name: named("neore-backend"),
            observability: WORKER_OBSERVABILITY,
            placement: { mode: "smart" },
        });

        yield* Cloudflare.Queues.Consumer("neore-backend-jobs-consumer", {
            deadLetterQueue: (yield* BackendJobsDlq).queueName,
            queueId: (yield* BackendJobs).queueId,
            scriptName: backend.workerName,
            settings: { ...JOBS_QUEUE_CONSUMER, maxRetries: jobs.maxRetries, retryDelay: jobs.retryDelay },
        });
        yield* Cloudflare.Queues.Consumer("neore-backend-sub-agents-consumer", {
            deadLetterQueue: (yield* BackendJobsDlq).queueName,
            queueId: (yield* BackendSubAgents).queueId,
            scriptName: backend.workerName,
            settings: { ...SUB_AGENTS_QUEUE_CONSUMER, maxRetries: subAgents.maxRetries, retryDelay: subAgents.retryDelay },
        });
        yield* Cloudflare.Queues.Consumer("neore-backend-jobs-dlq-consumer", {
            queueId: (yield* BackendJobsDlq).queueId,
            scriptName: backend.workerName,
            // Observed for logging, not retried (`jobsDeadLetters` acks it).
            settings: { batchSize: 10, maxConcurrency: 1, maxRetries: jobsDeadLetters.maxRetries, maxWaitTimeMs: 30_000 },
        });

        // documentJobs: private, bound to the backend as `SERVICE_DOCUMENT_JOBS`, and off unless `DOCUMENT_JOBS_ENABLED` is "true": nothing else
        // would create it where the backend does not bind it, so declaring it above creates nothing by itself. The backend consumes its queue
        // (`documentExtractions`); the dead-letter queue has no consumer.
        if (documentJobsEnabled) {
            yield* DocumentJobs;
            yield* DocumentExtractionsDlq;
            yield* Cloudflare.Queues.Consumer("document-extractions-consumer", {
                deadLetterQueue: (yield* DocumentExtractionsDlq).queueName,
                queueId: (yield* DocumentExtractions).queueId,
                scriptName: backend.workerName,
                // Progress arrives every few seconds per job; a batch of ten, applied concurrently, keeps up with the ten jobs that may run.
                settings: {
                    batchSize: 10,
                    maxConcurrency: 5,
                    maxRetries: documentExtractions.maxRetries,
                    maxWaitTimeMs: 1000,
                    retryDelay: documentExtractions.retryDelay,
                },
            });
        }

        const statusCheck = yield* StatusCheck;

        // documentParser / nsfwChecker / browserRenderer: private (`workersDev: false`) —
        // reached only through the backend's service bindings. embeddings: private and
        // unbound.
        return {
            backend: backend.url,
            llmGateway: gateway.url,
            stage,
            statusCheck: statusCheck.url,
            storybook: storybook?.url,
            website: website.url,
        };
    }),
);
