/** The few pages the relay writes itself. No script, and nothing of the request or the share in them. */
import { guardHeaders } from "./headers";

const STYLE =
    "body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText;color-scheme:light dark}main{max-width:32rem;padding:1.5rem}h1{font-size:1.25rem}a{display:inline-block;margin-top:1rem;padding:.75rem 1.25rem;border:1px solid;border-radius:.5rem;color:inherit;text-decoration:none}a:focus-visible{outline:3px solid Highlight;outline-offset:2px}";

const page = (status: number, title: string, body: string, site?: string, headers?: HeadersInit): Response => {
    const answer = guardHeaders(new Headers(headers));

    answer.set("content-type", "text/html; charset=utf-8");
    answer.set(
        "content-security-policy",
        `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors ${site ?? "'none'"}`,
    );

    return new Response(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>${STYLE}</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`,
        { headers: answer, status },
    );
};

/** For every address that is no share, whatever is wrong with it. */
export const notFound = (): Response => page(404, "Nothing here", "<p>There is no page at this address.</p>");

/** For everyone without a grant, whatever the reason: ended, never theirs, or a cookie the browser did not keep. */
export const noGrant = (site: string): Response =>
    page(
        401,
        "This preview is not open here",
        "<p>It has ended, or this browser did not keep its cookie. Open it again from the chat in Neore. If it stays like this, choose “Open in a new tab” there.</p>",
        site,
    );

export const refused = (site: string): Response => page(403, "Refused", "<p>This request did not come from the preview itself.</p>", site);

export const noServiceWorker = (site: string): Response => page(403, "Refused", "<p>A preview runs no service worker.</p>", site);

export const badRequest = (site: string): Response => page(400, "Refused", "<p>The preview does not take this address.</p>", site);

export const tooLarge = (site: string): Response => page(413, "Too large", "<p>A preview takes at most 10 MB in one request.</p>", site);

export const tooMany = (site: string): Response =>
    page(429, "Too many requests", "<p>This preview gets more requests than it can answer. Try again in a minute.</p>", site, { "retry-after": "30" });

export const notConnected = (site: string): Response =>
    page(503, "The computer is not connected", "<p>It may be asleep or offline. Try again in a moment.</p>", site, { "retry-after": "5" });

export const noAnswer = (site: string): Response =>
    page(502, "No answer", "<p>The server on your computer did not answer, or answered with more than a preview carries.</p>", site);

/** Shown before the page the first time: what comes next looks like anything its author wanted. */
export const notice = (site: string): Response =>
    page(
        200,
        "A page from your computer",
        '<p>Next is a page your agent built, served by your own computer. It is not Neore: never enter your Neore password in it.</p><a href="/">Continue</a>',
        site,
    );
