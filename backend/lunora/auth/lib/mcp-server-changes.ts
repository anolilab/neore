/**
 * A saved MCP server is offered to the person's chats and its address receives what they send it. From a sign-in not their own (an admin
 * acting as them, a browser extension's grant) a save may only remove servers or leave the list as it was (`updateAIUserPreferences`).
 */

interface SavedServer {
    enabled: boolean;
    headers?: ReadonlyArray<{ key: string; value: string }>;
    name: string;
    protocol: string;
    url: string;
}

// A header can carry whose account the server acts for (`Authorization`), so a changed one is a change too; their order is not.
const headersKey = (headers: SavedServer["headers"]): string[][] =>
    (headers ?? []).map(({ key, value }) => [key, value]).toSorted(([a = "", b = ""], [c = "", d = ""]) => a.localeCompare(c) || b.localeCompare(d));

const serverKey = (server: SavedServer): string => JSON.stringify([server.name, server.url, server.protocol, server.enabled, headersKey(server.headers)]);

/**
 * Whether `next` holds a server `stored` does not have as it is: one added, or one whose name, address, protocol, switch or headers changed.
 * Removing one, or a new order, is neither.
 */
export const addsOrChangesMcpServer = (next: ReadonlyArray<SavedServer>, stored: ReadonlyArray<SavedServer> | undefined): boolean => {
    const known = new Set((stored ?? []).map((server) => serverKey(server)));

    return next.some((server) => !known.has(serverKey(server)));
};
