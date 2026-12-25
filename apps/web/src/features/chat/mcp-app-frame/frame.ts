/**
 * The frame an MCP App runs in: a small page of our own, served at `MCP_APP_FRAME_PATH` by `middleware/security-middleware.ts` (before the
 * app's own headers), that holds the app's document in an iframe of its own and passes messages between it and the chat. It is the "sandbox
 * proxy" of the MCP Apps specification; `@mcp-ui/client` puts it in the page and talks to it.
 *
 * What an app can do through the bridge (call its server's tools as the person, read its resources) belongs to the document that server
 * sent, so the bridge must end with that document:
 *
 * - The app cannot load another page in its place: `frame-src 'none'` of this page is what every navigation of the app's frame is held to,
 *   by a link, a script, a form, a refresh, a `blob:` or a `data:` address (checked in Chromium and WebKit). Domains a resource asks to
 *   frame (`frameDomains`) are therefore not granted.
 * - Should the frame ever load a second document, this page takes it out and says `closed`; no message is passed on after that.
 *
 * The page and the app are both of an opaque origin (`sandbox` in the response, `sandbox` on the inner frame), so neither can reach the
 * app's cookies, storage or DOM; the page's own script is the only one here that is ours. The app inherits this page's policy: what it
 * loads and requests comes only from the origins its server declared (`_meta.ui.csp`), and from none when it declared none.
 *
 * Not covered, since no browser offers a way to: WebRTC and DNS lookups are outside a content policy (`webrtc 'block'` does nothing in
 * Chromium and WebKit, measured), so an app can still signal an address of its choice. What it knows came from its own server, or from the
 * tools of that server it may call.
 */

export const MCP_APP_FRAME_PATH = "/mcp-app-frame";

/** Marks the one message of this page that is not part of the protocol. */
export const MCP_APP_FRAME_SOURCE = "neore-mcp-app-frame";

/** Origins taken from one list of a resource's declaration. */
const MAX_ORIGINS = 32;

/** One origin, with an optional `*.` in front and an optional port: nothing that could end the source or the directive. */
const ORIGIN = /^(?<scheme>https|wss):\/\/(?:\*\.)?(?<host>[a-z\d.-]{3,253})(?::\d{1,5})?$/u;
const LABEL = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/u;
/** A number is not one: an address has no name to judge. */
const TLD = /^(?:[a-z]{2,63}|xn--[a-z\d-]{1,59})$/u;

/** The usual names of a person's or a company's own network, where a server far away has no business. Not every one there is: a list cannot be. */
const LOCAL_TLDS = new Set(["arpa", "corp", "home", "internal", "intranet", "invalid", "lan", "local", "localdomain", "localhost", "private", "test"]);

const isOrigin = (origin: string, schemes: ReadonlyArray<string>): boolean => {
    const { host = "", scheme = "" } = ORIGIN.exec(origin)?.groups ?? {};
    const labels = host.split(".");
    const tld = labels.at(-1) ?? "";

    return schemes.includes(scheme) && labels.length > 1 && labels.every((label) => LABEL.test(label)) && TLD.test(tld) && !LOCAL_TLDS.has(tld);
};

const originsOf = (declared: unknown, isAllowed: (origin: string) => boolean): string[] =>
    // In lower case first: what is checked is then exactly what goes into the header, plain ASCII.
    Array.isArray(declared)
        ? declared
              .filter((entry) => typeof entry === "string")
              .map((entry) => entry.toLowerCase())
              .filter((entry) => isAllowed(entry))
              .slice(0, MAX_ORIGINS)
        : [];

/** What the resource declared, as `@mcp-ui/client` puts it in the address (`?csp=<JSON>`). Anything unreadable declares nothing. */
const declarationOf = (url: URL): { connectDomains?: unknown; resourceDomains?: unknown } => {
    try {
        const parsed: unknown = JSON.parse(url.searchParams.get("csp") ?? "{}");

        return typeof parsed === "object" && parsed !== null ? parsed : {};
    } catch {
        return {};
    }
};

/** The response policy, for the declaration in the address. It is the server's to widen only by whole https origins (and wss ones to connect to). */
export const buildMcpAppFrameCsp = (url: URL): string => {
    const declared = declarationOf(url);
    const resources = originsOf(declared.resourceDomains, (origin) => isOrigin(origin, ["https"]));
    const connections = originsOf(declared.connectDomains, (origin) => isOrigin(origin, ["https", "wss"]));
    // Never `'self'`: it would mean our own site, not the app.
    const loaded = ["data:", "blob:", ...resources].join(" ");

    return [
        "sandbox allow-scripts allow-forms",
        "default-src 'none'",
        `script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' ${loaded}`,
        `style-src 'unsafe-inline' ${loaded}`,
        `img-src ${loaded}`,
        `font-src ${loaded}`,
        `media-src ${loaded}`,
        `connect-src ${connections.length > 0 ? connections.join(" ") : "'none'"}`,
        "worker-src blob:",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'self'",
    ].join("; ");
};

/** `<` is escaped so that a value cannot close the script element. */
const toScriptLiteral = (value: string): string => JSON.stringify(value).replaceAll("<", String.raw`\u003c`);

export const buildMcpAppFrameHtml = (appOrigin: string): string => `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>MCP App</title><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block;background:transparent}body{overflow:hidden}</style></head><body><script>(function () {
  if (parent === window) return;
  var APP_ORIGIN = ${toScriptLiteral(appOrigin)};
  var app = null;
  var closed = false;
  function send(message) { parent.postMessage(message, APP_ORIGIN); }
  function isProtocol(data) { return typeof data === "object" && data !== null && data.jsonrpc === "2.0"; }
  function isOurs(data) { return typeof data.method === "string" && data.method.indexOf("ui/notifications/sandbox-") === 0; }
  function open(html) {
    var loads = 0;
    app = document.createElement("iframe");
    app.setAttribute("sandbox", "allow-scripts allow-forms");
    app.addEventListener("load", function () {
      loads += 1;
      if (loads === 1 || closed) return;
      closed = true;
      app.remove();
      send({ source: ${toScriptLiteral(MCP_APP_FRAME_SOURCE)}, type: "closed" });
    });
    app.srcdoc = html;
    document.body.appendChild(app);
  }
  addEventListener("message", function (event) {
    var data = event.data;
    if (closed || !isProtocol(data)) return;
    if (event.source === parent) {
      if (event.origin !== APP_ORIGIN) return;
      if (!isOurs(data)) { if (app) app.contentWindow.postMessage(data, "*"); return; }
      if (!app && data.method === "ui/notifications/sandbox-resource-ready" && data.params && typeof data.params.html === "string") open(data.params.html);
      return;
    }
    if (app && event.source === app.contentWindow && !isOurs(data)) send(data);
  });
  send({ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready", params: {} });
})();</script></body></html>`;

export const isMcpAppFrameRequest = (request: Request): boolean => request.method === "GET" && new URL(request.url).pathname === MCP_APP_FRAME_PATH;

/** The whole response. Served before the app's security headers, whose nonce policy would refuse every script of the app. */
export const createMcpAppFrameResponse = (request: Request): Response => {
    const url = new URL(request.url);

    return new Response(buildMcpAppFrameHtml(url.origin), {
        headers: {
            "Cache-Control": "no-store",
            "Content-Security-Policy": buildMcpAppFrameCsp(url),
            "Content-Type": "text/html; charset=utf-8",
            "Permissions-Policy": "camera=(), display-capture=(), geolocation=(), microphone=()",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
        },
    });
};
