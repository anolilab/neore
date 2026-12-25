// Rule expressions: a list of tests that must all hold, separated by spaces.
//
//   level=error            the level is exactly this
//   level>=warn            the level is this or more severe (debug < info < warn < error)
//   msg~"timed out"        the message contains this text (case-insensitive); \" and \\ stand for a quote and a backslash
//   host=a1                a field is exactly this
//   host!=a1               a field is anything else (or missing)
//
// The empty expression matches every entry.
import { v } from "../vendor/minischema/index.ts";
import { isLevel, LEVELS, type LogEntry } from "./parser.ts";

/** The shape of one rule in the configuration file. */
export const ruleSchema = v.object({
    when: v.withDefault(v.string(), ""),
    to: v.array(v.string()),
    template: v.optional(v.string()),
    sample: v.optional(v.number()),
});

export type Test = (entry: LogEntry) => boolean;

const readQuotedText = (text: string, start: number): { value: string; next: number } | undefined => {
    let value = "";
    for (let index = start + 1; index < text.length; index += 1) {
        const char = text[index];
        if (char === "\\" && index + 1 < text.length) {
            value += text[index + 1] ?? "";
            index += 1;
        } else if (char === '"') {
            return { value, next: index + 1 };
        } else {
            value += char;
        }
    }
    return undefined;
};

const severity = (level: string): number => LEVELS.indexOf(level as (typeof LEVELS)[number]);

const OPERATORS = [">=", "!=", "~", "="] as const;

/** Splits an expression into its words, keeping a quoted text whole. */
export const words = (expression: string): string[] => {
    const out: string[] = [];
    let index = 0;
    while (index < expression.length) {
        if (expression[index] === " ") {
            index += 1;
            continue;
        }
        let end = index;
        while (end < expression.length && expression[end] !== " ") {
            if (expression[end] === '"') {
                const quoted = readQuotedText(expression, end);
                if (quoted === undefined) {
                    throw new Error(`rule "${expression}": a quote is never closed`);
                }
                end = quoted.next;
            } else {
                end += 1;
            }
        }
        out.push(expression.slice(index, end));
        index = end;
    }
    return out;
};

const operand = (text: string): string => {
    if (text.startsWith('"')) {
        const quoted = readQuotedText(text, 0);
        if (quoted === undefined || quoted.next !== text.length) {
            throw new Error(`a quoted value is not closed properly: ${text}`);
        }
        return quoted.value;
    }
    return text;
};

const compile = (word: string): Test => {
    for (const operator of OPERATORS) {
        const at = word.indexOf(operator);
        if (at <= 0) {
            continue;
        }
        const name = word.slice(0, at);
        const value = operand(word.slice(at + operator.length));
        if (operator === ">=") {
            if (name !== "level" || !isLevel(value)) {
                throw new Error(`>= works on level with a level: ${word}`);
            }
            return (entry) => severity(entry.level) >= severity(value);
        }
        const read = (entry: LogEntry): string | undefined => (name === "level" || name === "msg" || name === "ts" ? entry[name] : entry.fields[name]);
        if (operator === "~") {
            return (entry) => (read(entry) ?? "").toLowerCase().includes(value.toLowerCase());
        }
        return operator === "=" ? (entry) => read(entry) === value : (entry) => read(entry) !== value;
    }
    throw new Error(`not a test: ${word}`);
};

export const compileRule = (expression: string): Test => {
    const tests = words(expression).map(compile);
    return (entry) => tests.every((test) => test(entry));
};
