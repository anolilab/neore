/**
 * Which MCP servers and connected apps a person lets the chats of one project use — the pure rules, shared with the web app
 * (`@neore/backend/projects/tool-choice-rules`).
 *
 * A choice is a list of server keys (`bots/tool-selectors.ts`: `mcp=<encoded address>` for a server the person added,
 * `connector=<slug>` for a connected app), never display names, so a rename keeps it matching. Absent = every server, as without a
 * choice; present = only those; an empty list = none. A server added later is not in the list, so it is left out. It only narrows:
 * a composer pick and a bot's selection narrow further, and nothing widens it.
 */
import { isServerChoiceKey, mcpServerKey, serverKeyOf } from "../bots/tool-selectors";

/** The most projects one person keeps a choice for. Past it a new one is refused, never an old one dropped. */
export const MAX_PROJECT_TOOL_CHOICES = 200;

/** At most this many servers in one project's choice. */
export const MAX_PROJECT_TOOL_KEYS = 100;

/** At most this many characters in one project's keys together (a key carries a server's encoded address). */
export const MAX_PROJECT_TOOL_KEY_CHARS = 131_072;

/** At most this many characters in all of a person's choices together, so the settings row stays far below its size limit. */
export const MAX_PROJECT_TOOL_TOTAL_CHARS = 524_288;

/** At most this many skills in one project's choice (`projects/skill-choice.ts`). A run lists `MAX_ENABLED_SKILLS` of them. */
export const MAX_PROJECT_SKILLS = 100;

/** At most this many characters in all of a person's choices of skills together. */
export const MAX_PROJECT_SKILL_TOTAL_CHARS = 262_144;

/** `error.data.code` of a choice (of servers or of skills) refused because the person already keeps the most choices. */
export const PROJECT_TOOL_CHOICE_FULL = "PROJECT_TOOL_CHOICE_FULL";

/** The keys as stored: trimmed, de-duplicated, each a canonical server key, within the caps; or the reason it was refused. */
export const normalizeProjectToolKeys = (keys: ReadonlyArray<string>): { error: string } | { keys: string[] } => {
    const unique = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];

    if (unique.length > MAX_PROJECT_TOOL_KEYS) {
        return { error: `A project can name at most ${String(MAX_PROJECT_TOOL_KEYS)} servers.` };
    }

    if (unique.reduce((total, key) => total + key.length, 0) > MAX_PROJECT_TOOL_KEY_CHARS) {
        return { error: "The list of servers is too long: leave out a server with a long address." };
    }

    // Never echo the offending key back: it holds a server's address.
    if (unique.some((key) => !isServerChoiceKey(key))) {
        return { error: "A server is named by something other than its key." };
    }

    return { keys: unique };
};

/**
 * Whether a person's choice for a project keeps a server. `null` = no choice, every server. A server with no key (its address
 * cannot be encoded) is never kept under a choice: it cannot be told apart from one left out.
 */
export const projectChoiceKeeps = (choice: ReadonlyArray<string> | null | undefined, serverKey: string | undefined): boolean =>
    !choice || (serverKey !== undefined && choice.includes(serverKey));

/**
 * The keys that two or more of a person's saved servers share (the addresses of ALL their saved servers, enabled or not): such a key
 * cannot name one server alone, so a choice naming it keeps none of them (as `selectionServerKey` treats a bot's allow list).
 */
export const sharedServerKeys = (urls: ReadonlyArray<string>): Set<string> => {
    const seen = new Set<string>();
    const shared = new Set<string>();

    for (const url of urls) {
        const key = mcpServerKey(url);

        if (key === undefined) {
            continue;
        }

        if (seen.has(key)) {
            shared.add(key);
        }

        seen.add(key);
    }

    return shared;
};

/**
 * `projectChoiceKeeps` for a server as a run knows it: a connector by its slug, a server the person added by its address. A server
 * the person added whose address another saved server shares (`shared`, from {@link sharedServerKeys}) is never kept under a choice.
 */
export const projectChoiceKeepsServer = (
    choice: ReadonlyArray<string> | null | undefined,
    server: { connectorSlug?: string; url?: string },
    shared?: ReadonlySet<string>,
): boolean => {
    const key = serverKeyOf(server);

    // `shared` holds `mcp=` keys only, so a connector's key never meets it.
    return projectChoiceKeeps(choice, key) && !(choice && key !== undefined && shared?.has(key));
};
