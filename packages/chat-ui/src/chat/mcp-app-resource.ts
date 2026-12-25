/** What a view judges itself of what an MCP App's server and the app send: the app's document with the origins declared for it, and a link to open. */

/** The one type the MCP Apps specification has for an app's document. */
const APP_MIME_TYPE = "text/html;profile=mcp-app";

export interface McpAppCsp {
    connectDomains?: string[];
    resourceDomains?: string[];
}

export interface McpAppDocument {
    csp: McpAppCsp;
    html: string;
}

/** The fields read below, at whatever depth. */
type Field = "_meta" | "blob" | "connectDomains" | "contents" | "csp" | "mimeType" | "resourceDomains" | "text" | "ui";

const isRecord = (value: unknown): value is Partial<Record<Field, unknown>> => typeof value === "object" && value !== null;

const textsOf = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : undefined);

const decodeBase64 = (value: string): string => new TextDecoder().decode(Uint8Array.from(atob(value), (character) => character.codePointAt(0) ?? 0));

/**
 * The app's document in a `resources/read` answer, or `undefined` when there is none that can be shown. Of the origins its server declared
 * (`_meta.ui.csp`) only the two lists the app's frame honours are taken: origins to frame (`frameDomains`) are not granted, since the
 * app's own frame could then go there and keep its bridge.
 */
export const readMcpAppDocument = (answer: unknown): McpAppDocument | undefined => {
    const contents = isRecord(answer) && Array.isArray(answer["contents"]) ? (answer["contents"] as unknown[]) : [];
    const [content] = contents;

    if (contents.length !== 1 || !isRecord(content) || content["mimeType"] !== APP_MIME_TYPE) {
        return undefined;
    }

    const { blob, text } = content;

    if (typeof text !== "string" && typeof blob !== "string") {
        return undefined;
    }

    const meta = isRecord(content["_meta"]) ? content["_meta"] : {};
    const ui = isRecord(meta["ui"]) ? meta["ui"] : {};
    const declared = isRecord(ui["csp"]) ? ui["csp"] : {};
    const connectDomains = textsOf(declared["connectDomains"]);
    const resourceDomains = textsOf(declared["resourceDomains"]);

    return {
        csp: { ...(connectDomains && { connectDomains }), ...(resourceDomains && { resourceDomains }) },
        html: typeof text === "string" ? text : decodeBase64(blob as string),
    };
};

/** A link an app may ask to open: a web page. No `javascript:`, no `file:`, no other program's scheme, and no name or password in it. */
export const openableLink = (raw: unknown): URL | undefined => {
    const url = typeof raw === "string" ? URL.parse(raw) : null;

    return url !== null && (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "" ? url : undefined;
};
