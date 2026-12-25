import { type ExecutionContext, getLastOutput } from "./core";
import { ancestorsOf, type RunGraph } from "./graph";
import { INPUT_REFERENCE } from "./predicates";
import { placeholdersIn } from "./value-schema";

/** The run's own inputs, in a placeholder. */
export const INPUTS_REFERENCE = "inputs";

/** What a placeholder may name when a step runs. A step's own name wins over the two reserved ones. */
export const placeholderValues = (context: ExecutionContext, inputs: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> => {
    return { [INPUT_REFERENCE]: getLastOutput(context), [INPUTS_REFERENCE]: inputs ?? {}, ...context.nodeOutputs };
};

/** The field of each step type whose text takes placeholders. */
const TEMPLATE_FIELDS: Readonly<Record<string, string>> = { agent: "prompt", ask: "question" };

/** Placeholders that name nothing a step can know when it runs, found before the first step runs. */
export const placeholderErrors = (graph: RunGraph): string[] =>
    graph.nodes.flatMap((node) => {
        const template = Object.hasOwn(TEMPLATE_FIELDS, node.type) ? node.data[TEMPLATE_FIELDS[node.type] ?? ""] : undefined;

        if (typeof template !== "string") {
            return [];
        }

        const known = new Set([...ancestorsOf(node.id, graph.edges), INPUT_REFERENCE, INPUTS_REFERENCE]);
        const unknown = placeholdersIn(template).find((reference) => !known.has(reference.split(".", 1)[0] ?? ""));

        return unknown === undefined ? [] : [`"${String(node.data.label ?? node.id)}" uses {{${unknown}}}, which is not a step before it`];
    });
