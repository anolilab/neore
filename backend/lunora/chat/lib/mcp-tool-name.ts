/** Imported by the web app too: keep it free of server imports. */

/** The longest tool name every provider takes: OpenAI refuses the whole request over 64 characters. */
const MAX_TOOL_NAME = 64;

/** The most of a server's name kept when a runtime name is too long, so that the tool's own name stays readable. */
const MAX_SERVER_PART = 20;

const REFUSED_CHARACTERS = /[^\w-]/gu;

/** Short and stable, not cryptographic: it only tells apart two long names that start alike (FNV-1a). */
const shortHash = (text: string): string => {
    let hash = 0x81_1c_9d_c5;

    for (const character of text) {
        hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 0x01_00_01_93);
    }

    // To an unsigned number.
    return (hash >>> 0).toString(36).padStart(7, "0");
};

/** `name` cut to the length providers take, ending in a hash of `whole` when anything was cut. */
const capped = (name: string, whole: string): string => (name.length > MAX_TOOL_NAME ? `${name.slice(0, MAX_TOOL_NAME - 8)}_${shortHash(whole)}` : name);

/**
 * `name` in the form every provider takes in a request (`[A-Za-z0-9_-]`, 1 to 64 characters). A provider refuses the
 * whole request over one bad name, in the tool list or on a call in the history. A name that is fine comes back as it is.
 */
export const providerToolName = (name: string): string => capped(name.replaceAll(REFUSED_CHARACTERS, "_"), name) || "_";

/** `mcp_<sanitised server>__<sanitised tool>`, before a name already taken gets its number. */
export const mcpBaseToolName = (serverName: string, toolName: string): string => {
    const server = serverName.replaceAll(/[^a-z0-9]/giu, "_");
    const tool = toolName.replaceAll(REFUSED_CHARACTERS, "_");
    const name = `mcp_${server}__${tool}`;

    return name.length > MAX_TOOL_NAME ? capped(`mcp_${server.slice(0, MAX_SERVER_PART)}__${tool}`, `${serverName}\u{0}${toolName}`) : name;
};

/**
 * Runtime name the agent sees for an MCP tool: `mcp_<sanitised server>__<sanitised tool>`, always one a provider takes
 * ({@link providerToolName}): a server may name a tool with dots or slashes, and at any length.
 *
 * Sanitising is lossy ("my server" and "my_server" both become `my_server`), so
 * a name already taken gets `_2`, `_3`, … in encounter order — deterministic for
 * the same servers in the same order, which is what a resumed run rebuilds.
 */
export const mcpRuntimeToolName = (serverName: string, toolName: string, taken: { has: (name: string) => boolean } = new Set()): string => {
    const base = mcpBaseToolName(serverName, toolName);
    let name = base;
    let count = 1;

    while (taken.has(name)) {
        count += 1;

        const suffix = `_${String(count)}`;

        name = `${base.slice(0, MAX_TOOL_NAME - suffix.length)}${suffix}`;
    }

    return name;
};
