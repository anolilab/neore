/**
 * HTTP surface of the extension sign-in flow — see `extension-grant.ts` for the
 * protocol and why it exists.
 *
 * - `POST /extension/auth/authorize` — the web app, as the signed-in user (the
 *   RPC bearer JWT), asks for a code. Identity comes from `resolveIdentity`; a
 *   session an admin is impersonating with is refused (`access_denied`).
 * - `POST /extension/auth/exchange` — the extension trades code + verifier for
 *   its session token. Unauthenticated by design: the code IS the credential.
 * - `POST /extension/auth/token` — session token → short-lived JWT.
 * - `POST /extension/auth/revoke` — sign out.
 *
 * The session token travels in the JSON body, never in `Authorization`, so
 * `resolveIdentity` does not try to verify it as a JWT, and never in a URL.
 */
import type { HttpActionCtx } from "lunorash/server";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { getAuth } from "../auth";
import { PUBLIC_ORIGIN, TRUSTED_EXTENSION_REDIRECT_URIS } from "../env";
import { parseTrustedExtensionRedirectUris } from "../lib/extension-origins";
import { authLogger } from "../lib/logger";
import { readTextWithin } from "../lib/sign-request";
import {
    authorizeExtension,
    createExtensionGrantStore,
    exchangeExtensionCode,
    ExtensionGrantError,
    mintExtensionAccessToken,
    revokeExtensionSession,
} from "./extension-grant";
import { auditAccountEvent, sessionAccess } from "../organization-security/access-worker";
import { addressOfRequest } from "../organization-security/request-address";
import type { SessionProof } from "./organization-access-guard";
import { sessionWords } from "./organization-audit";

const trustedRedirectUris = parseTrustedExtensionRedirectUris(TRUSTED_EXTENSION_REDIRECT_URIS);

/** Three of these routes take no session, and every body is a few short strings. */
const MAX_BODY_BYTES = 16 * 1024;

/** Tokens and codes must never be cached by anything between here and the extension. */
const NO_STORE = { "Cache-Control": "no-store" };

const errorResponse = (error: unknown): Response => {
    if (error instanceof ExtensionGrantError) {
        return Response.json(
            { error: error.code, message: error.message, ...(error.reason !== undefined && { reason: error.reason }) },
            { headers: NO_STORE, status: error.status },
        );
    }

    authLogger.error("[extension-auth] unexpected failure", error);

    return Response.json({ error: "server_error" }, { headers: NO_STORE, status: 500 });
};

/** The JSON body, validated; a malformed one is `invalid_request`, not a 500. */
const readBody = async <T>(request: Request, parse: (value: unknown) => T): Promise<T> => {
    try {
        // Past the cap there is nothing to parse, which the catch answers like any other malformed body.
        return parse(JSON.parse((await readTextWithin(request, MAX_BODY_BYTES)) ?? ""));
    } catch {
        throw new ExtensionGrantError("invalid_request", "Malformed request body.");
    }
};

const authorizeBody = v.object({ codeChallenge: v.string(), redirectUri: v.string() });
const exchangeBody = v.object({ code: v.string(), codeVerifier: v.string(), redirectUri: v.string() });
const tokenBody = v.object({ token: v.string() });

export const authorizeExtensionHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    try {
        const body = await readBody(request, (value) => authorizeBody.parse(value));
        const userId = context.auth.userId as null | string | undefined;
        // Only the web app's own session (`sid`) approves, read from its row for its impersonation mark. An app's grant
        // (`gsid`) carries no mark, so it cannot show it is not an admin's, and approves nothing.
        const { sessionId } = ((await context.auth.getIdentity()) ?? {}) as { sessionId?: unknown };
        const placed =
            userId && typeof sessionId === "string"
                ? await context.runQuery(internal.auth.session_organization.getSessionOrganizationForCap, { sessionId, userId, viaGrant: false })
                : null;
        const session =
            placed && userId && typeof sessionId === "string"
                ? {
                      ...placed,
                      id: sessionId,
                      proof: (await context.runQuery(internal.organization_security.session_proof.getSessionProof, { sessionId, userId })) as SessionProof,
                  }
                : null;
        const result = await authorizeExtension(createExtensionGrantStore(getAuth()), { ...body, session, trustedRedirectUris, userId });

        return Response.json(result, { headers: NO_STORE });
    } catch (error) {
        return errorResponse(error);
    }
};

export const exchangeExtensionCodeHttpAction = async (_context: HttpActionCtx, request: Request): Promise<Response> => {
    try {
        const body = await readBody(request, (value) => exchangeBody.parse(value));
        const { app, proof, ...result } = await exchangeExtensionCode(createExtensionGrantStore(getAuth()), {
            ...body,
            ipAddress: request.headers.get("cf-connecting-ip") ?? undefined,
            userAgent: request.headers.get("user-agent") ?? undefined,
        });

        // Not a better-auth route, so the audit plugin does not see this sign-in.
        await auditAccountEvent({
            accountId: result.user.id,
            actorId: result.user.id,
            kind: "session.started",
            to: sessionWords({ ...proof, clientGrant: app }),
        });

        return Response.json(result, { headers: NO_STORE });
    } catch (error) {
        return errorResponse(error);
    }
};

export const extensionAccessTokenHttpAction = async (_context: HttpActionCtx, request: Request): Promise<Response> => {
    try {
        const { token } = await readBody(request, (value) => tokenBody.parse(value));
        // The same origin `server.ts` pins `iss`/`aud` to when verifying.
        const origin = PUBLIC_ORIGIN || new URL(request.url).origin;
        const result = await mintExtensionAccessToken(createExtensionGrantStore(getAuth()), {
            access: async (sessionId, userId) => await sessionAccess(sessionId, userId, await addressOfRequest(request)),
            origin,
            token,
        });

        return Response.json(result, { headers: NO_STORE });
    } catch (error) {
        return errorResponse(error);
    }
};

export const revokeExtensionSessionHttpAction = async (_context: HttpActionCtx, request: Request): Promise<Response> => {
    try {
        const { token } = await readBody(request, (value) => tokenBody.parse(value));

        await revokeExtensionSession(createExtensionGrantStore(getAuth()), token);

        return new Response(null, { headers: NO_STORE, status: 204 });
    } catch (error) {
        return errorResponse(error);
    }
};
