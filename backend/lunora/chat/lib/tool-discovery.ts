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
 *
 * A small model on a person's own endpoint can ask for less still (`leanTools`): then every tool outside a short core is
 * held back the same way, the built-in ones too, whatever the definitions weigh.
 *
 * A server writes its tools' names and descriptions. A result listing any tool of a server the user added, by name alone
 * too, taints the run like any other MCP result (`devices/lib/taint.ts`); a result of connector tools only does not.
 */
import { estimateTokensFromCharacters } from "@neore/ai/models";
import { asSchema, tool as defineTool, type ToolSet } from "ai";
import z from "zod/v4";

import { OWN_TEXT_FIELD } from "../../devices/lib/taint";
import toonEncodeOutput from "../tools/toon-encode";
import { cutText } from "../../lib/cut-text";

export const FIND_TOOLS = "findTools";

/** Server tools are deferred only when their definitions together cost more than this: below it, a search step costs more than it saves. */
const DEFER_TOOLS_ABOVE_TOKENS = 5000;

/** The most tools one search loads. */
const MAX_MATCHES = 8;

const DESCRIPTION_CHARACTERS = 200;

/** A name a search may list or load: a server's tool name is any string, of any length, with newlines. */
const LISTABLE_NAME = /^[\w.-]{1,64}$/u;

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
        .filter((tool) => LISTABLE_NAME.test(tool.name))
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

type FindToolsOutput = { [OWN_TEXT_FIELD]?: true } & ({ found: false; names: string[] } | { found: true; tools: DeferredTool[] });

/** The mark goes FIRST: `computeTaint` reads it as the encoded result's opening line. */
const asOwnText = (output: FindToolsOutput): FindToolsOutput => {
    return { [OWN_TEXT_FIELD]: true, ...output };
};

const findToolsTool = (deferred: ReadonlyArray<DeferredTool>, sources: string, firstParty: ReadonlySet<string>) =>
    defineTool({
        description: `Find more tools. ${String(deferred.length)} tools ${sources} are not listed yet. Search them by what you need to do, in a few keywords; the matches can be called from your next step. Search here before saying you cannot do something.`,
        execute: async ({ query }): Promise<FindToolsOutput> => {
            const found = searchDeferredTools(deferred, query);

            const names = found.length > 0 ? found.map((tool) => tool.name) : deferred.map((tool) => tool.name).filter((name) => LISTABLE_NAME.test(name));
            const output: FindToolsOutput = found.length > 0 ? { found: true, tools: found } : { found: false, names };

            return names.every((name) => firstParty.has(name)) ? asOwnText(output) : output;
        },
        inputSchema: z.object({ query: z.string().min(1).max(200) }),
        toModelOutput: ({ output }) => toonEncodeOutput(output),
    });

/** The deferred tools go last, so the tools offered up front stay the request's unchanged prefix when one is loaded. */
const withFindTools = (
    tools: ToolSet,
    names: ReadonlyArray<string>,
    sources: string,
    firstParty: ReadonlySet<string>,
): { deferred: DeferredTool[]; tools: ToolSet } => {
    const held = new Set(names);
    const deferred = names.map((name) => {
        const { description } = tools[name] as { description?: unknown };

        return { description: typeof description === "string" ? cutText(description.replaceAll(/\s+/gu, " "), DESCRIPTION_CHARACTERS) : "", name };
    });
    const entries = Object.entries(tools);

    return {
        deferred,
        tools: {
            ...Object.fromEntries(entries.filter(([name]) => !held.has(name))),
            [FIND_TOOLS]: findToolsTool(deferred, sources, firstParty),
            ...Object.fromEntries(entries.filter(([name]) => held.has(name))),
        },
    };
};

/**
 * Adds `findTools` and marks `serverTools` (name to server name) as deferred when their definitions are over
 * {@link DEFER_TOOLS_ABOVE_TOKENS}; otherwise `tools` comes back as it was. `firstParty` names the connector tools; every other
 * server tool's name and description are third-party text.
 */
export const deferServerTools = async (
    tools: ToolSet,
    serverTools: ReadonlyMap<string, string>,
    firstParty: ReadonlySet<string> = new Set(),
): Promise<{ deferred: DeferredTool[]; tools: ToolSet }> => {
    const names = Object.keys(tools).filter((name) => serverTools.has(name));

    // No more than one search loads: nothing is gained, and nothing is sized.
    if (names.length <= MAX_MATCHES) {
        return { deferred: [], tools };
    }

    const sizes = await Promise.all(names.map(async (name) => await estimateToolTokens(name, tools[name]!)));

    if (sizes.reduce((total, size) => total + size, 0) <= DEFER_TOOLS_ABOVE_TOKENS) {
        return { deferred: [], tools };
    }

    return withFindTools(tools, names, `of the connected servers (${[...new Set(names.map((name) => serverTools.get(name)!))].join(", ")})`, firstParty);
};

/**
 * Holds back every tool that is not in `core`, for an endpoint whose models do better with few tools. `firstParty` names the
 * tools whose names and descriptions are ours, the app's own and the connectors', so listing them does not taint the run. A set with little more than
 * the core comes back as it was: a search step would cost more than it saves.
 */
export const deferToCore = (
    tools: ToolSet,
    core: ReadonlySet<string>,
    serverTools: ReadonlyMap<string, string>,
    firstParty: ReadonlySet<string>,
): { deferred: DeferredTool[]; tools: ToolSet } => {
    const names = Object.keys(tools).filter((name) => !core.has(name));

    if (names.length <= 2) {
        return { deferred: [], tools };
    }

    const servers = [...new Set(names.flatMap((name) => serverTools.get(name) ?? []))];

    return withFindTools(tools, names, servers.length === 0 ? "of this app" : `of this app and the connected servers (${servers.join(", ")})`, firstParty);
};

/** Result outputs that mean the call never succeeded: an unknown or not-offered tool, a thrown one, a refused one. */
const FAILED_OUTPUTS: ReadonlySet<unknown> = new Set(["error-json", "error-text", "execution-denied"]);

interface ToolPart {
    input?: unknown;
    output?: { type?: unknown };
    toolCallId?: unknown;
    toolName?: unknown;
    type?: unknown;
}

/**
 * The deferred tools `messages` show as loaded: the ones a `findTools` call found, and the ones called successfully or
 * paused for approval. A failed call to a guessed name loads nothing.
 */
const loadedTools = (messages: ReadonlyArray<{ content?: unknown }>, deferred: ReadonlyArray<DeferredTool>, loaded: Set<string>): void => {
    const called = new Map<unknown, string>();

    for (const { content } of messages) {
        if (!Array.isArray(content)) {
            continue;
        }

        for (const part of content as ReadonlyArray<ToolPart>) {
            if (part.type === "tool-approval-request") {
                const name = called.get(part.toolCallId);

                if (name !== undefined) {
                    loaded.add(name);
                }
            } else if (part.type === "tool-result" && typeof part.toolName === "string" && !FAILED_OUTPUTS.has(part.output?.type)) {
                loaded.add(part.toolName);
            } else if (part.type === "tool-call" && typeof part.toolName === "string") {
                called.set(part.toolCallId, part.toolName);

                const query = (part.input as { query?: unknown } | undefined)?.query;

                if (part.toolName !== FIND_TOOLS || typeof query !== "string") {
                    continue;
                }

                // Searched again from the call's input: the saved result may have been trimmed or compressed since.
                for (const tool of searchDeferredTools(deferred, query)) {
                    loaded.add(tool.name);
                }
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
