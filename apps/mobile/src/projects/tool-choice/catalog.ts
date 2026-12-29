/**
 * The pure rules of a project's tool choice on the phone (`backend/lunora/projects/tool-choice-rules.ts` has the server's): which
 * servers the person can name, which of them are disabled, and how a toggle changes the saved list. Absent = every server, a
 * list = only those, an empty list = none (the server's `null` is `undefined` here). A key holds a server's address, so nothing here logs one.
 */
import { connectorServerKey, isServerChoiceKey, mcpServerKey } from "@neore/backend/bots/tool-selectors";
import { MAX_PROJECT_TOOL_KEYS, sharedServerKeys } from "@neore/backend/projects/tool-choice-rules";

/** A server the person can name (`mcp=<address>` for one they added, `connector=<slug>` for a connected app), or a skill by its id. */
export interface ServerOption {
    /** A skill that is switched off, which only a bot can bring. Said beside it; it can be chosen all the same. */
    isOff?: boolean;
    /** Two of the person's saved servers share its address: a key cannot name one of them, so it is shown disabled, never hidden. */
    isShared: boolean;
    key: string;
    name: string;
}

export interface CatalogInput {
    connectors: ReadonlyArray<{ connection: { hasRefreshToken: boolean; status: string } | undefined; name: string; slug: string }>;
    mcpServers: ReadonlyArray<{ name: string; url: string }>;
}

/**
 * Whether a run can use a connection: the statuses `listConnectorGrants` (`connectors/store.ts`) gives a run, where an `error` is
 * retried and an `expired` one is refreshed when it can be. The web's list uses the same rule.
 */
const isUsableConnection = (connection: { hasRefreshToken: boolean; status: string }): boolean =>
    connection.status === "connected" || connection.status === "error" || (connection.status === "expired" && connection.hasRefreshToken);

/**
 * The servers a run could use, as the choice offers them: the ones the person added, then the connected apps (one not connected has no
 * tools now, so it is not offered). A paired computer is not a server here. A server with no key (an address that cannot be encoded)
 * is left out: it cannot be told apart from one left out of a choice.
 */
export const serverOptionsOf = ({ connectors, mcpServers }: CatalogInput): ServerOption[] => {
    const shared = sharedServerKeys(mcpServers.map((server) => server.url));
    const added = mcpServers.flatMap((server) => {
        const key = mcpServerKey(server.url);

        return key !== undefined && isServerChoiceKey(key) ? [{ isShared: shared.has(key), key, name: server.name }] : [];
    });
    const apps = connectors.flatMap((connector) => {
        const key = connectorServerKey(connector.slug);

        if (key === undefined || !isServerChoiceKey(key) || connector.connection === undefined || !isUsableConnection(connector.connection)) {
            return [];
        }

        return [{ isShared: false, key, name: connector.name }];
    });

    return [...added, ...apps];
};

/**
 * The keys "Only the ones I switch on" starts from: every server a key can name alone, as the web's choice does, up to what a choice may
 * hold (as many skills as servers).
 */
export const choosableKeys = (options: ReadonlyArray<ServerOption>): string[] =>
    options
        .filter((option) => !option.isShared)
        .slice(0, MAX_PROJECT_TOOL_KEYS)
        .map((option) => option.key);

/**
 * The list after one switch. Keys the list names that the options no longer offer stay (a server disconnected for now keeps its place),
 * and a key already in the list is never added twice.
 */
export const withToggled = (current: ReadonlyArray<string> | undefined, key: string, isOn: boolean): string[] => {
    const list = current ?? [];

    if (isOn) {
        return list.includes(key) ? [...list] : [...list, key];
    }

    return list.filter((entry) => entry !== key);
};

/** Whether the switch of an option reads on: a shared address is never on, since a choice naming it keeps none of them. */
export const isOptionOn = (saved: ReadonlyArray<string> | undefined, option: ServerOption): boolean => saved !== undefined && !option.isShared && saved.includes(option.key);
