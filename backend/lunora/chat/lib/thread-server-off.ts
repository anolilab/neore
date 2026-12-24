/**
 * The servers a person turned off for one chat (`threads.disabledConnectors`), as entries the run and the web app both read
 * (`@neore/backend/chat/thread-server-off`). No imports, so the browser can read it too.
 *
 * An entry names a connected app by its catalogue slug (`connector:<slug>`) or a server the person added by its saved name
 * (`server:<name>`), so a server and an app that share a word never switch each other off. The list only narrows: an entry for a
 * server that no longer exists is inert, and nothing here widens what the person's other settings leave.
 */

/** At most this many entries on one chat. Past it a new one is refused, never an old one dropped. */
export const MAX_THREAD_OFF_SERVERS = 50;

/** The longest server name an entry holds. */
export const MAX_THREAD_OFF_NAME = 200;

/** `error.data.code` of an entry refused because the chat already names the most servers. */
export const THREAD_OFF_FULL = "THREAD_OFF_FULL";

export type ThreadOffKind = "connector" | "server";

/** The entry for a connected app (by its slug) or a saved server (by its name); `null` when the name is empty or too long. */
export const threadOffEntry = (kind: ThreadOffKind, name: string): string | null => {
    const trimmed = name.trim();

    return trimmed.length > 0 && trimmed.length <= MAX_THREAD_OFF_NAME ? `${kind}:${trimmed}` : null;
};

export interface ThreadOffFilter {
    /** Whether a connected app is kept in the chat. */
    keepsConnector: (slug: string) => boolean;
    /** Whether a server (a connected app by its slug, else a saved one by its name) is kept in the chat. */
    keepsServer: (server: { connectorSlug?: string; name: string }) => boolean;
    /** False when nothing is turned off, so nothing is narrowed. */
    narrows: boolean;
}

/** What a chat with nothing turned off leaves. */
export const NOTHING_OFF: ThreadOffFilter = { keepsConnector: () => true, keepsServer: () => true, narrows: false };

/** What a run reads when the list cannot be read: no external server, never more than the person left on. */
export const EVERYTHING_OFF: ThreadOffFilter = { keepsConnector: () => false, keepsServer: () => false, narrows: true };

/** The filter for a chat's stored entries (`undefined` or empty = nothing off). */
export const threadOffFilter = (entries: ReadonlyArray<string> | undefined): ThreadOffFilter => {
    if (entries === undefined || entries.length === 0) {
        return NOTHING_OFF;
    }

    const off = new Set(entries);
    const keepsConnector = (slug: string): boolean => !off.has(`connector:${slug}`);

    return {
        keepsConnector,
        keepsServer: (server) => (server.connectorSlug === undefined ? !off.has(`server:${server.name.trim()}`) : keepsConnector(server.connectorSlug)),
        narrows: true,
    };
};
