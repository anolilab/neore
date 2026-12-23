/**
 * A large set of server tools (MCP and connectors) is not sent with every request: the model gets `findTools`, and a tool
 * it finds is offered from the next step on.
 *
 * This only narrows what the model is SHOWN (`activeTools`). Every tool stays in the run's `ToolSet`, already filtered by
 * permissions (`buildAgentTools`), so a loaded one runs with the same approval, quick check and policy as one offered from
 * the start, and a removed one is in no list to be found in.
 *
 * What is loaded is read from the messages a step is sent (the calls the model made), never kept anywhere else, so a run
 * resumed after a pause or a crash, and the chat's later turns, offer the same tools while those calls are in the history.
 */
import { estimateTokensFromCharacters } from "@neore/ai/models";
import { asSchema, tool as defineTool, type ToolSet } from "ai";
import z from "zod/v4";

import toonEncodeOutput from "../tools/toon-encode";

export const FIND_TOOLS = "findTools";

/** Server tools are deferred only when their definitions together cost more than this: below it, a search step costs more than it saves. */
const DEFER_TOOLS_ABOVE_TOKENS = 5000;

/** The most tools one search loads. */
const MAX_MATCHES = 8;

const DESCRIPTION_CHARACTERS = 200;

export interface DeferredTool {
    description: string;
    name: string;
}

/** A tool's name, description and input schema as the request carries them, in estimated tokens. */
export const estimateToolTokens = async (name: string, tool: ToolSet[string]): Promise<number> => {
    const { description, inputSchema } = tool as { description?: unknown; inputSchema?: Parameters<typeof asSchema>[0] };

    return estimateTokensFromCharacters(JSON.stringify({ description, inputSchema: await asSchema(inputSchema).jsonSchema, name }).length);
};

/** Words of a name or a query: `mcp_linear_listIssues` is `mcp linear list issues`. */
const words = (text: string): string[] =>
    text
        .replaceAll(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [];

/** Either is the start of the other, so `issue` finds `issues`; very short words match whole. */
const matches = (term: string, word: string): boolean =>
    term === word || (Math.min(term.length, word.length) >= 3 && (word.startsWith(term) || term.startsWith(word)));

/** The best matches for `query`, names counting for more than descriptions. Deterministic: a replayed query loads the same tools. */
export const searchDeferredTools = (deferred: ReadonlyArray<DeferredTool>, query: string): DeferredTool[] => {
    const terms = [...new Set(words(query))];

    return deferred
        .map((tool) => {
            const name = words(tool.name);
            const description = words(tool.description);
            const score = terms.reduce(
                (total, term) => total + (name.some((word) => matches(term, word)) ? 3 : 0) + (description.some((word) => matches(term, word)) ? 1 : 0),
                0,
            );

            return { score, tool };
        })
        .filter(({ score }) => score > 0)
        .toSorted((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
        .slice(0, MAX_MATCHES)
        .map(({ tool }) => tool);
};

type FindToolsOutput = { found: false; names: string[] } | { found: true; tools: DeferredTool[] };

const findToolsTool = (deferred: ReadonlyArray<DeferredTool>, servers: ReadonlyArray<string>) =>
    defineTool({
        description: `Find more tools. ${String(deferred.length)} tools of the connected servers (${servers.join(", ")}) are not listed yet. Search them by what you need to do, in a few keywords; the matches can be called from your next step. Search here before saying you cannot do something.`,
        execute: async ({ query }): Promise<FindToolsOutput> => {
            const found = searchDeferredTools(deferred, query);

            return found.length > 0 ? { found: true, tools: found } : { found: false, names: deferred.map((tool) => tool.name) };
        },
        inputSchema: z.object({ query: z.string().min(1).max(200) }),
        toModelOutput: ({ output }) => toonEncodeOutput(output),
    });

/**
 * Adds `findTools` and marks `serverTools` (name to server name) as deferred when their definitions are over
 * {@link DEFER_TOOLS_ABOVE_TOKENS}; otherwise `tools` comes back as it was. The deferred ones go last, so the tools offered
 * up front stay the request's unchanged prefix when one is loaded.
 */
export const deferServerTools = async (tools: ToolSet, serverTools: ReadonlyMap<string, string>): Promise<{ deferred: DeferredTool[]; tools: ToolSet }> => {
    const names = Object.keys(tools).filter((name) => serverTools.has(name));

    // No more than one search loads: nothing is gained, and nothing is sized.
    if (names.length <= MAX_MATCHES) {
        return { deferred: [], tools };
    }

    const sizes = await Promise.all(names.map(async (name) => await estimateToolTokens(name, tools[name]!)));

    if (sizes.reduce((total, size) => total + size, 0) <= DEFER_TOOLS_ABOVE_TOKENS) {
        return { deferred: [], tools };
    }

    const deferred = names.map((name) => {
        const { description } = tools[name] as { description?: unknown };

        return { description: typeof description === "string" ? description.replaceAll(/\s+/gu, " ").slice(0, DESCRIPTION_CHARACTERS) : "", name };
    });
    const entries = Object.entries(tools);

    return {
        deferred,
        tools: {
            ...Object.fromEntries(entries.filter(([name]) => !serverTools.has(name))),
            [FIND_TOOLS]: findToolsTool(deferred, [...new Set(names.map((name) => serverTools.get(name)!))]),
            ...Object.fromEntries(entries.filter(([name]) => serverTools.has(name))),
        },
    };
};

/** The deferred tools `messages` show as loaded: the ones called, and the ones a `findTools` call found. */
const loadedTools = (messages: ReadonlyArray<{ content?: unknown }>, deferred: ReadonlyArray<DeferredTool>, loaded: Set<string>): void => {
    for (const { content } of messages) {
        if (!Array.isArray(content)) {
            continue;
        }

        for (const part of content as ReadonlyArray<{ input?: unknown; toolName?: unknown; type?: unknown }>) {
            if (part.type !== "tool-call" || typeof part.toolName !== "string") {
                continue;
            }

            if (part.toolName !== FIND_TOOLS) {
                loaded.add(part.toolName);
                continue;
            }

            const query = (part.input as { query?: unknown } | undefined)?.query;

            // Searched again from the call's input: the saved result may have been trimmed or compressed since.
            const found = typeof query === "string" ? searchDeferredTools(deferred, query) : [];

            for (const tool of found) {
                loaded.add(tool.name);
            }
        }
    }
};

/**
 * Offers each step the tools up front and the deferred ones loaded so far. Wrap LAST, after every other `prepareStep`
 * hook: it only removes from what they offer. A run that no longer has `findTools` (an allowlist) offers everything.
 */
export const offerLoadedToolsEachStep = (args: Record<string, unknown>, toolNames: ReadonlyArray<string>, deferred: ReadonlyArray<DeferredTool> = []): void => {
    if (deferred.length === 0 || !toolNames.includes(FIND_TOOLS)) {
        return;
    }

    const names = new Set(deferred.map((tool) => tool.name));
    // Kept for the run: a later step's history may have been compressed past the call that loaded a tool.
    const loaded = new Set<string>();
    const inner = args.prepareStep as ((step: unknown) => unknown) | undefined;

    args.prepareStep = async (step: { messages: ReadonlyArray<{ content?: unknown }> }) => {
        loadedTools(step.messages, deferred, loaded);

        const adjusted = (await inner?.(step)) as { activeTools?: ReadonlyArray<string> } | undefined;

        return { ...adjusted, activeTools: (adjusted?.activeTools ?? toolNames).filter((name) => !names.has(name) || loaded.has(name)) };
    };
};
