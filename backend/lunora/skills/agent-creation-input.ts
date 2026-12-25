/**
 * What an agent the chat proposes must look like, checked by the tool's input schema (a call that fails never reaches an approval
 * card) and again by the write, which does not trust the tool. The text on the card is the text that is stored, byte for byte, so
 * text that would change when stored (hidden characters) or holds a secret is refused rather than cleaned.
 */
import { BUILTIN_TOOLS_PRIVATE_CHAT_ONLY } from "../chat/lib/person-tools";
import { storedFieldProblem } from "../chat/lib/stored-text";
import { getToolRegistry } from "./jit-tool-loader";
import { validateSlug } from "./validators";

export const CREATE_AGENT_TOOL_NAME = "createAgent";

export const AGENT_INPUT_LIMITS = {
    additionalTools: 20,
    category: 40,
    description: 500,
    instructions: 10_000,
    name: 100,
    slug: 50,
    tag: 40,
    tags: 10,
} as const;

export interface AgentInput {
    additionalTools?: string[];
    category?: string;
    description: string;
    instructions: string;
    name: string;
    slug: string;
    tags?: string[];
}

const listProblem = (input: AgentInput): string | undefined => {
    const tags = input.tags ?? [];
    const tools = input.additionalTools ?? [];

    if (tags.length > AGENT_INPUT_LIMITS.tags || tools.length > AGENT_INPUT_LIMITS.additionalTools) {
        return `At most ${String(AGENT_INPUT_LIMITS.tags)} tags and ${String(AGENT_INPUT_LIMITS.additionalTools)} extra tools`;
    }

    // The tools of the owner's own chat are never an agent's to bring: each run offers them by its own check, or not at all.
    const ownerChatOnly: ReadonlySet<string> = new Set(BUILTIN_TOOLS_PRIVATE_CHAT_ONLY);
    const known = new Set(getToolRegistry().flatMap((tool) => (ownerChatOnly.has(tool.name) ? [] : [tool.name])));
    const unknown = tools.find((tool) => !known.has(tool));

    if (unknown !== undefined) {
        return `Unknown tool: ${unknown.slice(0, AGENT_INPUT_LIMITS.name)}. Available: ${[...known].join(", ")}`;
    }

    return tags.map((tag) => storedFieldProblem("A tag", tag, AGENT_INPUT_LIMITS.tag)).find((problem) => problem !== undefined);
};

/** Why a proposed agent cannot be stored as written, or `undefined` when it can. */
export const agentInputProblem = (input: AgentInput): string | undefined => {
    // The editor's slug rules: a reserved slug (a composer command such as `/clear`) would run the command, not the skill.
    const slug = validateSlug(input.slug);

    if (!slug.valid) {
        return slug.errors.join(". ");
    }

    return (
        storedFieldProblem("The name", input.name, AGENT_INPUT_LIMITS.name) ??
        storedFieldProblem("The description", input.description, AGENT_INPUT_LIMITS.description) ??
        storedFieldProblem("The instructions", input.instructions, AGENT_INPUT_LIMITS.instructions, true) ??
        (input.category === undefined ? undefined : storedFieldProblem("The category", input.category, AGENT_INPUT_LIMITS.category)) ??
        listProblem(input)
    );
};
