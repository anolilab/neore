/**
 * Header secrets of the user's MCP servers (`aiUserPreferences.mcpSecretHeaders`):
 * what `setMcpServerSecret` (`chat/lib/secret-consumers.ts`) stores and what a run reads back.
 *
 * They are kept apart from `mcpServers[].headers` so the plaintext list the Settings
 * page shows, writes back and the audit history snapshots never holds one. A run
 * (`getMCPServersQuery`) joins them to their server here, as plain headers; each is
 * bound to the server's name AND url, so a server that moved to another address
 * does not receive it.
 */
import { decryptKey } from "../../lib/encryption";

export interface McpSecretHeader {
    encryptedValue: string;
    header: string;
    server: string;
    url: string;
}

/** `isSecret`: the value is one the person gave as a secret, so the proxy of a coding agent blanks it in the server's answers whatever the header is called (`acp/mcp-proxy.ts`). */
export interface McpHeader {
    isSecret?: true;
    key: string;
    value: string;
}

export interface McpServerHeaders {
    headers?: McpHeader[];
    name: string;
    url: string;
}

/** Whether two header names are the same field (names are case-insensitive). */
export const sameHeaderName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The secrets that still belong to a saved server: one whose server was deleted or moved to another address is dropped
 * (re-adding the same name and URL must not bring it back), and so is one for a header the user now sets by hand
 * in Settings (the typed value is the deliberate, later choice).
 */
export const pruneMcpSecretHeaders = (secrets: McpSecretHeader[], servers: McpServerHeaders[]): McpSecretHeader[] =>
    secrets.filter((secret) => {
        // Every server at that name and address counts: a secret applies to each of them, so a header typed on any one drops it.
        const matches = servers.filter((candidate) => candidate.name === secret.server && candidate.url === secret.url);

        return matches.length > 0 && matches.every((server) => (server.headers ?? []).every((header) => !sameHeaderName(header.key, secret.header)));
    });

/**
 * The headers of a connection test: those typed in the form, plus each saved secret the form does not set by name.
 * Saving the form drops such a secret ({@link pruneMcpSecretHeaders}), so a typed header wins here too and the test
 * checks the value that would be kept.
 */
export const headersForConnectionTest = (
    typed: { key: string; value: string }[] | undefined,
    secrets: { key: string; value: string }[],
): { key: string; value: string }[] => {
    const own = typed ?? [];

    return [...own, ...secrets.filter((secret) => own.every((header) => !sameHeaderName(header.key, secret.key)))];
};

/**
 * `servers` with each saved secret added as a plain header on the server it was approved for.
 * A secret replaces a header of the same name; one that cannot be decrypted is left out
 * (the request goes without it and fails at the server) and nothing about it is logged.
 */
export const mcpServersWithSecretHeaders = async <Server extends McpServerHeaders>(
    servers: Server[],
    secrets: McpSecretHeader[] | undefined,
): Promise<Server[]> => {
    if (!secrets || secrets.length === 0) {
        return servers;
    }

    return await Promise.all(
        servers.map(async (server) => {
            const own = secrets.filter((secret) => secret.server === server.name && secret.url === server.url);
            const added: McpHeader[] = [];

            for (const secret of own) {
                try {
                    added.push({ isSecret: true, key: secret.header, value: await decryptKey(secret.encryptedValue, "mcp-headers") });
                } catch {
                    // Unreadable: skipped.
                }
            }

            if (added.length === 0) {
                return server;
            }

            const kept = (server.headers ?? []).filter((header) => added.every((secret) => !sameHeaderName(secret.key, header.key)));

            return { ...server, headers: [...kept, ...added] };
        }),
    );
};
