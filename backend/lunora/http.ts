// Lunora's `httpRouter()` returns a hono app that is already wired to lift the
// runtime-injected per-request `HttpActionCtx` onto `c.var.lunora`. The action
// context is `c.var.lunora`; `c.env` is the Worker env.
import { cors } from "hono/cors";
import { requestId } from "hono/request-id";
import type { HttpActionCtx } from "lunorash/server";
import { httpAction, httpRouter } from "lunorash/server";

import { HOST_UPLOAD_PATH } from "./acp/lib/constants";
import {
    MAX_CHAT_EDIT_BODY_BYTES,
    MAX_CHAT_SEND_BODY_BYTES,
    MAX_MCP_RESOURCE_BODY_BYTES,
    MAX_MCP_TOOL_BODY_BYTES,
    MAX_OPTIMIZER_BODY_BYTES,
    MAX_RECORDING_BODY_BYTES,
    MAX_SAVED_PROMPT_BODY_BYTES,
} from "./chat/lib/body-limits";
import { ENVIRONMENT, PUBLIC_ORIGIN, SITE_URL, TURNSTILE_SECRET_KEY, TURNSTILE_SITE_KEY } from "./env";
import { assertEnv } from "./lib/env-validation";
import pailLogger from "./lib/hono-logger";
import { handleSignedGet } from "./lib/signed-storage";
import { TUS_REQUEST_HEADERS, TUS_RESPONSE_HEADERS, UPLOAD_PATH } from "./lib/upload-paths";
import { httpLogger } from "./lib/logger";
import { onCallerShard, onRoutedShard, onThreadShard, withBodyLimit } from "./lib/http-shard";
import type { ServiceFetch } from "./lib/services";
import { PUBLIC_API_PREFIX } from "./public-api/identity";
import { createScimRouter, SCIM_PREFIX } from "./scim/http";
import { createPublicApiRouter, publicApiUploadGate } from "./public-api/router";

type RouteHandler = (context: HttpActionCtx, request: Request) => Promise<Response>;

/**
 * A route whose module loads on its first request rather than at Worker startup: Cloudflare refuses an upload
 * whose module scope runs past its startup CPU limit, and the handler modules pull in the agent and the chat stack.
 */
const lazy =
    <Name extends string>(load: () => Promise<Record<Name, RouteHandler>>, name: Name): RouteHandler =>
    async (context, request) => {
        const module = await load();

        return await module[name](context, request);
    };

const app = httpRouter();

// Strict env validation on first request per cold start; throws if a required var
// is missing or malformed so misconfigured deployments fail fast instead of leaking
// undefined values into auth/storage paths.
app.use("*", async (_c, next) => {
    assertEnv();
    await next();
});

if (ENVIRONMENT === "development") {
    app.use("*", pailLogger());
}

app.use("*", requestId());
// Build allowed origins based on environment
export const getAllowedOrigins = (): ((origin: string) => string | null) => {
    const staticOrigins: string[] = [];

    // In development, allow explicit local origins (never use wildcard with credentials)
    if (ENVIRONMENT === "development") {
        staticOrigins.push("http://localhost:3005", "http://localhost:5173", "http://localhost:5174", "http://localhost:4173");
    }

    if (SITE_URL) {
        staticOrigins.push(SITE_URL);

        // Also allow www subdomain if it's not already included
        if (!SITE_URL.includes("www.")) {
            const url = new URL(SITE_URL);

            staticOrigins.push(`${url.protocol}//www.${url.host}`);
        }
    }

    // This Worker's own origin. Same-origin requests carry no `Origin` header, so
    // this is for the cases that do: anything hitting an HTTP route directly
    // rather than through the app's proxy.
    if (PUBLIC_ORIGIN) {
        staticOrigins.push(PUBLIC_ORIGIN);
    }

    // Never an extension origin: with `credentials: true` it could read
    // credentialed responses, and the extension needs none (`src/extension-cookie.ts`).
    return (origin: string) => (staticOrigins.includes(origin) ? origin : null);
};

app.use(
    "*",
    cors({
        allowHeaders: ["Authorization", "Content-Type", "Better-Auth-Cookie", "x-captcha-response", "x-return-to", ...TUS_REQUEST_HEADERS],
        allowMethods: ["GET", "HEAD", "PUT", "POST", "DELETE", "PATCH", "OPTIONS"],
        credentials: true,
        exposeHeaders: ["Accept-Ranges", "Content-Length", "Content-Range", "Set-Better-Auth-Cookie", ...TUS_RESPONSE_HEADERS],
        maxAge: 600,
        origin: getAllowedOrigins(),
    }),
);

// Session-authenticated routes run on the caller's own shard, where their rows
// live (`lib/http-shard.ts`); `/chat/start`, `/chat/edit` and `/chat/media`
// re-route to a shared thread's owner.
app.post(
    "/chat/media",
    httpAction(withBodyLimit(MAX_CHAT_SEND_BODY_BYTES, onThreadShard(lazy(async () => await import("./chat/http"), "mediaGenerationHttpAction")))),
);
app.post(
    "/chat/edit",
    httpAction(withBodyLimit(MAX_CHAT_EDIT_BODY_BYTES, onThreadShard(lazy(async () => await import("./chat/http"), "editMessageHttpAction")))),
);
app.post(
    "/chat/improve-prompt",
    httpAction(withBodyLimit(MAX_OPTIMIZER_BODY_BYTES, onCallerShard(lazy(async () => await import("./chat/http"), "improvePromptHttpAction")))),
);
app.post(
    "/chat/optimize-system-prompt",
    httpAction(withBodyLimit(MAX_OPTIMIZER_BODY_BYTES, onCallerShard(lazy(async () => await import("./chat/http"), "optimizeSystemPromptHttpAction")))),
);
app.post(
    "/chat/iterate-prompt",
    httpAction(withBodyLimit(MAX_OPTIMIZER_BODY_BYTES, onCallerShard(lazy(async () => await import("./chat/http"), "iteratePromptHttpAction")))),
);
app.post(
    "/prompts/optimize",
    httpAction(withBodyLimit(MAX_SAVED_PROMPT_BODY_BYTES, onCallerShard(lazy(async () => await import("./prompts/http"), "default")))),
);

// MCP Apps proxy endpoints — fetch ui:// resources and call tools on behalf of the browser
// Auth headers stay server-side; the client authenticates via session cookie
app.post(
    "/mcp/resource",
    httpAction(withBodyLimit(MAX_MCP_RESOURCE_BODY_BYTES, onCallerShard(lazy(async () => await import("./chat/lib/mcp-apps"), "readMCPResourceHttpAction")))),
);
app.post(
    "/mcp/tool",
    httpAction(withBodyLimit(MAX_MCP_TOOL_BODY_BYTES, onCallerShard(lazy(async () => await import("./chat/lib/mcp-apps"), "callMCPToolFromAppHttpAction")))),
);
app.post("/billing/creem/webhook", httpAction(lazy(async () => await import("./billing/webhook"), "handleCreemWebhook")));

// Messenger platform webhooks (no CORS/auth — platform-signed requests). Each
// runs on the connection owner's shard, found through `shardRoutes`.
// Per-connection URLs: /messenger/{platform}/{connectionId} for BYOK token lookup
app.post(
    "/messenger/telegram/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleTelegramWebhook } = await import("./messenger/webhooks");

            return await handleTelegramWebhook(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);
app.post(
    "/messenger/slack/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleSlackWebhook } = await import("./messenger/webhooks");

            return await handleSlackWebhook(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);
app.post(
    "/messenger/discord/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleDiscordWebhook } = await import("./messenger/webhooks");

            return await handleDiscordWebhook(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);
app.get(
    "/messenger/whatsapp/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleWhatsAppVerification } = await import("./messenger/webhooks");

            return await handleWhatsAppVerification(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);
app.post(
    "/messenger/whatsapp/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleWhatsAppWebhook } = await import("./messenger/webhooks");

            return await handleWhatsAppWebhook(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);
app.post(
    "/messenger/line/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleLineWebhook } = await import("./messenger/webhooks");

            return await handleLineWebhook(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);
app.post(
    "/messenger/feishu/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleFeishuWebhook } = await import("./messenger/webhooks");

            return await handleFeishuWebhook(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);
app.post(
    "/messenger/teams/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleTeamsWebhook } = await import("./messenger/webhooks");

            return await handleTeamsWebhook(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);
app.get(
    "/messenger/wechat/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleWeChatVerification } = await import("./messenger/webhooks");

            return await handleWeChatVerification(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);
app.post(
    "/messenger/wechat/:connectionId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "messenger", c.req.param("connectionId"), async (ctx) => {
            const { handleWeChatWebhook } = await import("./messenger/webhooks");

            return await handleWeChatWebhook(ctx, c.req.raw, c.req.param("connectionId"));
        }),
);

// Trigger webhooks (no CORS/auth — signature-verified requests)
app.post(
    "/triggers/webhook/:triggerId",
    async (c) =>
        await onRoutedShard(c.var.lunora, "trigger", c.req.param("triggerId"), async (ctx) => {
            const { default: handleTriggerWebhook } = await import("./triggers/http");

            return await handleTriggerWebhook(ctx, c.req.raw, c.req.param("triggerId"));
        }),
);

// A watched repository's webhook (no CORS/auth — signature-verified; it only marks the repository dirty). The
// route is limited per client address on the root shard, then finds the owner's shard from the watch id
// (`source-control/webhook.ts`).
app.post("/source-control/webhook/:watchId", async (c) => {
    const { routeWatchWebhook } = await import("./source-control/webhook");

    return await routeWatchWebhook(c.var.lunora, c.req.raw, c.req.param("watchId"));
});

// An image or video uploaded with a pull request on a Git host (no session: the signed ticket names the account, the pull request and
// its end). Read with the person's own token on their shard (`source-control/media.ts`).
app.get("/source-control/media/:ticket", async (c) => {
    const { serveMedia } = await import("./source-control/media");

    return await serveMedia(c.var.lunora, c.req.raw, c.req.param("ticket"));
});

// The hand back of a page that closes while its person controls the agent's browser: a beacon, so no session. The
// body is the claim's signed release token, which names the shard (`browser/release-http.ts`).
app.post("/browser/release", httpAction(lazy(async () => await import("./browser/release-http"), "releaseControlHttpAction")));

// A paired computer's coding-agent turn output (no CORS/session — signed with the device secret). It finds the
// owner's shard itself (`acp/http.ts`).
app.post("/hosts/ingest", httpAction(lazy(async () => await import("./acp/http"), "hostIngestHttpAction")));

// The same computer asks whether a chat has a fork still being copied, before it sends a prompt typed in its own window
// (signed like an ingest post; the answer is one boolean). `acp/http.ts#hostForkHoldHttpAction`.
app.post("/hosts/fork-hold", httpAction(lazy(async () => await import("./acp/http"), "hostForkHoldHttpAction")));

// A paired computer asks for its account's key for the hashes that stand for a repository (signed like an ingest post). `acp/http.ts#hostRepoKeyHttpAction`.
app.post("/hosts/repo-key", httpAction(lazy(async () => await import("./acp/http"), "hostRepoKeyHttpAction")));
app.post("/hosts/worktree-state", httpAction(lazy(async () => await import("./acp/http"), "hostWorktreeStateHttpAction")));

// A machine paired by code (`neore-host run`): it comes online, takes the calls signed for it and answers them. Signed under a domain of its
// own; off (404) unless HEADLESS_HOST_SERVICE is set. `devices/service-http.ts`.
app.post("/hosts/service", httpAction(lazy(async () => await import("./devices/service-http"), "hostServiceHttpAction")));

// The same computer asks for the gateway token of a session started from the web, and gives it back when the session ends (signed like
// an ingest post; the token is in the answer once, never in a call, the page or a record). `acp/gateway-token-http.ts`.
app.post("/hosts/gateway-token", httpAction(lazy(async () => await import("./acp/gateway-token-http"), "hostGatewayMintHttpAction")));
app.post("/hosts/gateway-token/revoke", httpAction(lazy(async () => await import("./acp/gateway-token-http"), "hostGatewayRevokeHttpAction")));

// The same computer uses the MCP servers its owner allowed for coding agents, for an agent running on it: the sign-in stays here (signed like an
// ingest post). `acp/mcp-proxy.ts`.
app.post("/hosts/mcp", httpAction(lazy(async () => await import("./acp/mcp-proxy"), "hostMcpHttpAction")));

// The same computer shares a dev server with its owner's other devices, keeps the share going and ends it (signed under a domain of its own).
// `acp/preview-http.ts`.
app.post("/hosts/preview", httpAction(lazy(async () => await import("./acp/preview-http"), "hostPreviewHttpAction")));

// The same computer reports what its coding agents used, while its owner has that switched on there (signed under a domain of its own).
// `agent-usage/http.ts`.
app.post("/hosts/agent-usage", httpAction(lazy(async () => await import("./agent-usage/http"), "hostAgentUsageHttpAction")));

// A message into a coding-agent thread from the web or the phone: the owner's bearer, on their own shard
// (a host thread is never shared, so it always lives there). `acp/send.ts`.
app.post("/hosts/send", httpAction(onCallerShard(lazy(async () => await import("./acp/send"), "hostSendHttpAction"))));

// The same computer's file uploads (TUS), signed with the device secret instead of a session — see
// `acp/upload-http.ts`. Not under `/uploads`: that route resolves a session or an API key.
// `GET` is listed for the TUS `HEAD`, as above; a real `GET` is refused there.
app.on(["POST", "PATCH", "GET"], [HOST_UPLOAD_PATH, `${HOST_UPLOAD_PATH}/:uploadId`], async (c) => {
    const { hostUploadHttpAction } = await import("./acp/upload-http");

    return await hostUploadHttpAction(c.var.lunora, c.req.raw, c.env["FILES"]);
});

// Gateway-first entry point — HMAC-signed by gateway, user JWT forwarded for auth
// Extension sign-in without cookies (the Firefox build) — PKCE code flow; see
// `auth/extension-grant.ts`. `authorize` needs the caller's bearer JWT; the
// other three authenticate with the code or the extension's session token.
app.post("/extension/auth/authorize", httpAction(lazy(async () => await import("./auth/extension-grant-http"), "authorizeExtensionHttpAction")));
app.post("/extension/auth/exchange", httpAction(lazy(async () => await import("./auth/extension-grant-http"), "exchangeExtensionCodeHttpAction")));
app.post("/extension/auth/token", httpAction(lazy(async () => await import("./auth/extension-grant-http"), "extensionAccessTokenHttpAction")));
// The text of one notification for the phone that got a push carrying only its id (`notifications/push-content-http.ts`).
app.post(
    "/notifications/push-content",
    httpAction(onCallerShard(lazy(async () => await import("./notifications/push-content-http"), "pushContentHttpAction"))),
);
app.post("/extension/auth/revoke", httpAction(lazy(async () => await import("./auth/extension-grant-http"), "revokeExtensionSessionHttpAction")));

// A recording from the phone's message box, turned into text and kept nowhere (`voice/transcription-http.ts`). An HTTP action has no
// `ctx.services`, so the gateway's binding is handed over from the Worker's own env, as the bucket is for uploads.
app.post("/voice/transcribe", async (c) => {
    const gateway = c.env["SERVICE_LLM_GATEWAY"] as { fetch: ServiceFetch };

    return await withBodyLimit(
        MAX_RECORDING_BODY_BYTES,
        onCallerShard(async (context, request) => {
            const { transcribeRecording } = await import("./voice/transcription-http");

            return await transcribeRecording(context, request, async (input, init) => await gateway.fetch(input, init));
        }),
    )(c.var.lunora, c.req.raw);
});

app.post("/chat/start", httpAction(onCallerShard(lazy(async () => await import("./chat/http"), "chatStartHttpAction"))));

// Chunk polling endpoint for LLM Gateway edge streaming (HMAC-signed)
app.post("/chat/chunks", httpAction(lazy(async () => await import("./chat/streaming/persistent/http-api"), "getChunksHttpAction")));

// LLM Gateway usage report webhook (HMAC-signed by gateway)
app.post("/gateway/usage-report", httpAction(lazy(async () => await import("./chat/lib/gateway-usage"), "gatewayUsageReportHttpAction")));

// Usage-rule alerts from the gateway (HMAC-signed by gateway) — land in the user's inbox.
app.post("/gateway/notifications", httpAction(lazy(async () => await import("./chat/lib/gateway-notifications"), "gatewayNotificationsHttpAction")));

// Operator bootstrap for invite-only sign-up; bearer `LUNORA_ADMIN_TOKEN`.
app.post("/admin/seed-invitations", httpAction(lazy(async () => await import("./auth/seed-invitations-http"), "seedInvitationsHttpAction")));

// Checks every account, then fills `user.emailCanonical` one id per call from that check; the deploy drives it. Bearer `LUNORA_ADMIN_TOKEN`.
app.post(
    "/admin/backfill-email-canonical",
    httpAction(lazy(async () => await import("./auth/email-canonical-backfill-http"), "emailCanonicalBackfillHttpAction")),
);

// Staging proof for the memory scope filter: runs one user's walk, queries through the filter with a probe, removes the probe. 404 in
// production. Bearer `LUNORA_ADMIN_TOKEN`.
app.post(
    "/admin/memory-vector-scope-check",
    httpAction(lazy(async () => await import("./memory/vector-scope-check-http"), "memoryVectorScopeCheckHttpAction")),
);

// The e2e suite's invitations. 404 anywhere but a local development stack
// holding `E2E_SEED_TOKEN` — see `auth/e2e-seed-http.ts`.
app.post("/e2e/invitations", httpAction(lazy(async () => await import("./auth/e2e-seed-http"), "e2eSeedInvitationHttpAction")));

// File uploads (TUS), for the signed-in browser — see `lib/upload-route.ts`.
// The finalize procedures take it from there by upload id. `GET` is listed for
// the TUS resume `HEAD`, which hono dispatches to `GET` routes (the raw request
// keeps its method); a real `GET` is refused there, the route being write-only.
const UPLOAD_METHODS = ["POST", "PATCH", "GET", "DELETE"];

app.on(UPLOAD_METHODS, [UPLOAD_PATH, `${UPLOAD_PATH}/:uploadId`], async (c) => {
    const { handleUploadRequest } = await import("./lib/upload-route");

    // The document-jobs binding decides whether a large knowledge upload is admitted; an HTTP action reads it from the Worker's env.
    return await handleUploadRequest(c.var.lunora, c.req.raw, c.env["FILES"], undefined, c.env["SERVICE_DOCUMENT_JOBS"]);
});

// The same route for public API clients, API-key authenticated like the rest of
// `/api/v1` and gated on `knowledge:write` — the only v1 resource that uploads.
// Chat uploads only: a `purpose` is refused before the key is checked. Registered
// before the v1 router so it is reached at all.
app.on(UPLOAD_METHODS, [`${PUBLIC_API_PREFIX}${UPLOAD_PATH}`, `${PUBLIC_API_PREFIX}${UPLOAD_PATH}/:uploadId`], async (c) => {
    const { handleUploadRequest, refuseDeclaredPurpose } = await import("./lib/upload-route");

    return await handleUploadRequest(
        c.var.lunora,
        c.req.raw,
        c.env["FILES"],
        async (ctx, request) => refuseDeclaredPurpose(request) ?? (await publicApiUploadGate(ctx, request)),
    );
});

// Public v1 API — API-key authenticated (see `public-api/identity.ts`), with its
// own error shape, per-key limits and OpenAPI document at /api/v1/openapi.json.
app.route(PUBLIC_API_PREFIX, createPublicApiRouter());

// User provisioning for organizations: a company's directory, by the organization's own token (`scim/http.ts`).
app.route(SCIM_PREFIX, createScimRouter() as never);

/**
 * `captchaRequired` mirrors the one condition in `auth.ts` that decides whether
 * better-auth loads its captcha plugin.
 *
 * It is reported because the failure it causes is otherwise invisible: the
 * plugin turns on from `TURNSTILE_SECRET_KEY` alone, while the form only renders
 * a widget when the APP was built with `VITE_TURNSTILE_SITE_KEY`. Set one
 * without the other and every credential endpoint answers `MISSING_RESPONSE`
 * with no widget able to satisfy it — sign-up, sign-in and forgot-password all
 * dead, no error in the console, and a submit button that appears to do nothing.
 *
 * Two independent variables, no coupling check, silent in both directions. This
 * at least makes the server's half answerable: `curl /api/health`.
 */
app.get("/api/health", async (c) =>
    c.json({
        captchaRequired: Boolean(TURNSTILE_SECRET_KEY && TURNSTILE_SITE_KEY),
        // Set means the secret is present but the site key is not, so captcha is
        // OFF despite being half-configured. Bot protection is absent here.
        ...(TURNSTILE_SECRET_KEY && !TURNSTILE_SITE_KEY && { captchaMisconfigured: true }),
        environment: ENVIRONMENT || "unknown",
        status: "ok",
        timestamp: new Date().toISOString(),
    }),
);

/**
 * Worker-signed download URLs — `<PUBLIC_ORIGIN>/<key>?exp&method&bucket&sig`,
 * minted by `ctx.storage.getSignedUrl`. Keys contain slashes
 * (`agent-files/<hash>/<uuid>`), so this is a catch-all, and therefore registered
 * LAST: every real route above wins. An unsigned request falls through to the
 * 404 below. See `lib/signed-storage.ts`.
 */
const signedStorageOptions = () => {
    return {
        ...(PUBLIC_ORIGIN && { expectedOrigin: PUBLIC_ORIGIN }),
        secret: process.env.STORAGE_SIGNING_SECRET ?? "",
    };
};

app.on(["GET", "HEAD"], "/*", async (c) => (await handleSignedGet(c.var.lunora, c.req.raw, signedStorageOptions())) ?? c.notFound());

app.notFound((c) =>
    c.json(
        {
            error: "Endpoint not found",
            method: c.req.method,
            path: c.req.path,
        },
        404,
    ),
);

app.onError((error, c) => {
    httpLogger.error("HTTP Error:", error);

    return c.json(
        {
            error: "Internal server error",
        },
        500,
    );
});

export const httpApp = app;

export default app;
