/**
 * The rule of a branch step: data, compared in plain code. Nothing a person writes is evaluated.
 *
 * Pure and dependency-free, so the editor reads and converts rules with the same code (`@neore/backend/workflow/predicates`).
 */

export const PREDICATE_OPS = ["eq", "ne", "gt", "lt", "contains", "exists"] as const;

export type PredicateOp = (typeof PREDICATE_OPS)[number];

/** `left` is a {@link INPUT_REFERENCE} or a node id, then a path into it: `input.count`, `fetch.items.0.title`. */
export interface BranchPredicate {
    left: string;
    op: PredicateOp;
    right?: boolean | number | string;
}

/** What names the step's own input (the output of the step wired into it) in a rule. */
export const INPUT_REFERENCE = "input";

export const UNSUPPORTED_CONDITION_MESSAGE = "This branch has a condition written as code, which no longer runs. Open the step and choose a rule instead.";

/** The value at `<root>.<path>` in `values`, or `undefined` when any step of the path is missing. Never reads the prototype chain. */
export const resolveReference = (values: Readonly<Record<string, unknown>>, reference: string): unknown => {
    let value: unknown = values;

    for (const key of reference.split(".")) {
        // A text's length is the one property of a primitive a rule may ask for.
        if (typeof value === "string" && key === "length") {
            value = value.length;
            continue;
        }

        if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) {
            return undefined;
        }

        value = (value as Record<string, unknown>)[key];
    }

    return value;
};

/** The order of two numbers or two strings, `undefined` for any other pair. A numeric text (a model's answer) is ordered against a number as one. */
const compareOrdered = (left: unknown, right: unknown): number | undefined => {
    const comparable = typeof right === "number" && typeof left === "string" && left.trim() !== "" && Number.isFinite(Number(left)) ? Number(left) : left;

    if ((typeof comparable === "number" && typeof right === "number") || (typeof comparable === "string" && typeof right === "string")) {
        return comparable < right ? -1 : Number(comparable > right);
    }

    return undefined;
};

/** Whether the rule holds. A path that does not resolve makes every operator false, never an exception. */
export const evaluatePredicate = (predicate: BranchPredicate, values: Readonly<Record<string, unknown>>): boolean => {
    const left = resolveReference(values, predicate.left);

    if (left === undefined) {
        return false;
    }

    const { right } = predicate;

    switch (predicate.op) {
        case "contains": {
            if (typeof left === "string") {
                return typeof right === "string" && left.includes(right);
            }

            return Array.isArray(left) && left.includes(right);
        }
        case "eq": {
            return left === right;
        }
        case "exists": {
            return true;
        }
        case "gt": {
            return (compareOrdered(left, right) ?? 0) > 0;
        }
        case "lt": {
            return (compareOrdered(left, right) ?? 0) < 0;
        }
        case "ne": {
            return left !== right;
        }
        default: {
            return false;
        }
    }
};

const IDENTIFIER_PATH = String.raw`(?:\.[A-Za-z_$][\w$]*|\[\d{1,6}\])*`;
const REFERENCE = String.raw`(input${IDENTIFIER_PATH}|nodeOutputs(?:\.[A-Za-z_$][\w$]*|\["[^"\\]{1,200}"\]|\['[^'\\]{1,200}'\])${IDENTIFIER_PATH})`;
const LITERAL = String.raw`("[^"\\]*"|'[^'\\]*'|-?\d+(?:\.\d+)?|true|false)`;
const COMPARISON = new RegExp(String.raw`^${REFERENCE}\s*(===|!==|==|!=|>|<)\s*${LITERAL}$`);
const INCLUDES = new RegExp(String.raw`^${REFERENCE}\.includes\(\s*${LITERAL}\s*\)$`);

const literalOf = (text: string): boolean | number | string => {
    if (text === "true" || text === "false") {
        return text === "true";
    }

    return text.startsWith('"') || text.startsWith("'") ? text.slice(1, -1) : Number(text);
};

const BRACKETED_NODE = /^nodeOutputs\[["']([^"']+)["']\]/;
const NODE_PREFIX = /^nodeOutputs\./;
const INDEX = /\[(\d+)\]/g;

const referenceOf = (text: string): string | undefined => {
    // A key with a dot cannot be told from a path, so such a condition is left for the person to rebuild.
    if (BRACKETED_NODE.exec(text)?.[1]?.includes(".")) {
        return undefined;
    }

    return text.replace(BRACKETED_NODE, "$1").replace(NODE_PREFIX, "").replaceAll(INDEX, ".$1");
};

const TRAILING_SEMICOLON = /;$/;

const COMPARISON_OPS: Record<string, PredicateOp> = { "!=": "ne", "!==": "ne", "<": "lt", "==": "eq", "===": "eq", ">": "gt" };

/**
 * The rule an old expression-text condition means, when it is one simple comparison of `input` or `nodeOutputs` with a
 * literal; `undefined` otherwise. A loose `==` converts only against a text: against anything else it also matched other types.
 */
export const convertCondition = (condition: string): BranchPredicate | undefined => {
    const text = condition.trim().replace(TRAILING_SEMICOLON, "").trim();
    const match = INCLUDES.exec(text) ?? COMPARISON.exec(text);
    const left = referenceOf(match?.[1] ?? "");

    if (!match || !left) {
        return undefined;
    }

    const right = literalOf(match.at(-1) ?? "");

    // `includes` has two groups, a comparison three: the operator is between the reference and the literal.
    if (match.length === 3) {
        return { left, op: "contains", right };
    }

    const operator = match[2] ?? "";
    const op = COMPARISON_OPS[operator];

    if (op === undefined || (typeof right !== "string" && (operator === "==" || operator === "!="))) {
        return undefined;
    }

    // In code a missing field "is not" the value; in a rule nothing holds for a field that is not there.
    if (op === "ne" && left !== INPUT_REFERENCE) {
        return undefined;
    }

    return { left, op, right };
};

export interface BranchRules {
    branches: { condition?: string; id: string; label?: string; predicate?: BranchPredicate }[];
    condition?: string;
}

/**
 * The rule of the branch at `index`: its own predicate, or its old condition text converted (the node-level `condition` is the
 * first branch's). `{}` for a branch with no rule (the else branch); `unsupported` for condition text that does not convert.
 */
export const branchRuleOf = (data: BranchRules, index: number): { predicate?: BranchPredicate; unsupported?: string } => {
    const branch = data.branches[index];

    if (branch?.predicate) {
        return { predicate: branch.predicate };
    }

    const condition = (branch?.condition || (index === 0 ? data.condition : undefined))?.trim();

    if (!condition) {
        return {};
    }

    const predicate = convertCondition(condition);

    return predicate ? { predicate } : { unsupported: condition };
};
