/**
 * The OAuth client metadata document the app hosts about itself: an
 * authorization server that supports client ID metadata documents fetches the
 * document at the `client_id` URL, so a person's own MCP server can be signed
 * in to without registering a client first.
 *
 * Pure and import-free (beyond one sibling helper): the backend builds the
 * `client_id` from it, and the web route serves the document from the same
 * function, so the two cannot drift apart. The document is static for a given
 * site URL; nothing in it comes from a request, and it holds no secret.
 */
import { connectorRedirectUri } from "./client-config";

/** Where the web app serves the document. The URL must carry a path (a client ID metadata document's `client_id` does). */
export const CLIENT_METADATA_PATH = "/oauth/client.json";

const CLIENT_METADATA_NAME = "Neore";

export interface ClientMetadataDocument {
    client_id: string;
    client_name: string;
    grant_types: string[];
    redirect_uris: string[];
    response_types: string[];
    token_endpoint_auth_method: "none";
}

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

/** An authorization server on the internet must be able to fetch the document: a plain-http, loopback, address-literal or `.localhost` site cannot offer it. */
const isPubliclyFetchable = (site: URL): boolean => {
    const host = site.hostname;

    return site.protocol === "https:" && host !== "localhost" && !host.endsWith(".localhost") && !host.startsWith("[") && !IPV4_LITERAL.test(host);
};

/** The document's own URL, which is also its `client_id`; `null` when this site cannot host one. */
export const connectorClientMetadataUrl = (siteUrl: string): string | null => {
    let site: URL;

    try {
        site = new URL(siteUrl);
    } catch {
        return null;
    }

    return isPubliclyFetchable(site) ? `${site.origin}${CLIENT_METADATA_PATH}` : null;
};

/** The public client the app presents: authorization code with PKCE, no secret, the app's fixed callback as the only redirect. */
export const buildClientMetadataDocument = (siteUrl: string): ClientMetadataDocument | null => {
    const clientId = connectorClientMetadataUrl(siteUrl);

    if (!clientId) {
        return null;
    }

    return {
        client_id: clientId,
        client_name: CLIENT_METADATA_NAME,
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: [connectorRedirectUri(siteUrl)],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
    };
};
