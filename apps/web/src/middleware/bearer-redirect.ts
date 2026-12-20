import { referrerPolicyFor } from "./security-middleware";

const DEFAULT_ENTRY_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Start answers a protocol-relative address (`//snapshot/<token>`) with a 308 to the single-slash form from `createStartHandler`,
 * before any request middleware runs, so `securityMiddleware` never sees it. A bearer path sends `Referrer-Policy: no-referrer` on
 * every response, so a redirect from one gets it here. Only a redirect is rebuilt (its headers are immutable); any other response
 * already went through the middleware, and a response that is not a bearer page's keeps whatever it has.
 */
export const withBearerRedirectReferrerPolicy = (request: Request, response: Response): Response => {
    if (!DEFAULT_ENTRY_REDIRECT_STATUSES.has(response.status) || !response.headers.has("Location")) {
        return response;
    }

    const { pathname, search } = new URL(request.url);
    const policy = referrerPolicyFor(pathname, search);

    if (response.headers.get("Referrer-Policy") === policy || policy !== "no-referrer") {
        return response;
    }

    const headers = new Headers(response.headers);

    headers.set("Referrer-Policy", policy);

    return new Response(response.body, { headers, status: response.status, statusText: response.statusText });
};
