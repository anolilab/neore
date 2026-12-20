/**
 * A saved MCP server's address must not carry a login (a username or password before the host): the address is stored and logged as plain
 * text, while a header value is kept encrypted (`aiUserPreferences.mcpSecretHeaders`). The connect-time guard
 * (`assertSafeMcpUrl`) refuses such an address too; this is the same rule at save, so the secret is never stored.
 */
import { mcpTrustId } from "../../chat/lib/low-risk-trust";
import { urlCarriesLogin } from "../../lib/url-login";

interface SavedServer {
    name: string;
    url: string;
}

/**
 * The names of the servers in `next` whose address carries a login and is new or changed since `stored`. A server already saved
 * that way is left alone, so an unrelated settings save is never blocked by it. It stays stored, and a run that reaches it
 * refuses to connect (`assertSafeMcpUrl`): the server's tools are missing, and only the test dialog says the connection failed.
 */
export const newCredentialedMcpServerNames = (next: ReadonlyArray<SavedServer>, stored: ReadonlyArray<SavedServer> | undefined): string[] => {
    const known = new Set((stored ?? []).map((server) => mcpTrustId(server.name, server.url)));

    return next.filter((server) => urlCarriesLogin(server.url) && !known.has(mcpTrustId(server.name, server.url))).map((server) => server.name);
};
