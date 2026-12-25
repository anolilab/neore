/**
 * The types a workflow declares for its inputs, a step's result and its own result: a small, closed subset of JSON Schema.
 *
 * Pure and dependency-free: the editor, the run, the public API and the CLI check a value with the same code. Any keyword outside
 * the subset is refused when the schema is saved, so nothing is silently ignored.
 */
import { resolveReference } from "./predicates";

export type ValueSchema =
    | { description?: string; enum?: string[]; type: "string" }
    | { description?: string; items: ValueSchema; type: "array" }
    | { description?: string; properties: Record<string, ValueSchema>; required?: string[]; type: "object" }
    | { description?: string; type: "boolean" }
    | { description?: string; type: "number" };

export type ObjectSchema = Extract<ValueSchema, { type: "object" }>;

/** Fields in the whole schema, whatever their level. */
export const MAX_SCHEMA_FIELDS = 20;
/** Levels of nesting: a list of objects is two. */
export const MAX_SCHEMA_DEPTH = 3;
const MAX_ENUM_VALUES = 50;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_ENUM_LENGTH = 200;

/** A field's name: what a placeholder path can name, and never a prototype key. */
const FIELD_NAME = /^[a-z][\w-]{0,63}$/i;

const KEYWORDS: Readonly<Record<ValueSchema["type"], ReadonlyArray<string>>> = {
    array: ["description", "items", "type"],
    boolean: ["description", "type"],
    number: ["description", "type"],
    object: ["description", "properties", "required", "type"],
    string: ["description", "enum", "type"],
};

export type Checked<T> = { error: string; ok: false } | { ok: true; value: T };

const refuse = (path: string, reason: string): { error: string; ok: false } => {
    return { error: path === "" ? reason : `${path}: ${reason}`, ok: false };
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const childPath = (path: string, key: string): string => (path === "" ? key : `${path}.${key}`);

const problemOf = (raw: unknown, path: string, depth: number, count: { fields: number }): string | undefined => {
    const say = (reason: string): string => refuse(path, reason).error;

    if (!isRecord(raw) || typeof raw.type !== "string" || !Object.hasOwn(KEYWORDS, raw.type)) {
        return say("the type must be one of string, number, boolean, object or array");
    }

    const type = raw.type as ValueSchema["type"];
    const unknown = Object.keys(raw).find((key) => !KEYWORDS[type].includes(key));

    if (unknown !== undefined) {
        return say(`"${unknown}" is not supported here`);
    }

    if (raw.description !== undefined && (typeof raw.description !== "string" || raw.description.length > MAX_DESCRIPTION_LENGTH)) {
        return say(`the description must be text of at most ${String(MAX_DESCRIPTION_LENGTH)} characters`);
    }

    if (type === "string" && raw.enum !== undefined) {
        const values: unknown = raw.enum;
        const valid =
            Array.isArray(values) &&
            values.length > 0 &&
            values.length <= MAX_ENUM_VALUES &&
            values.every((value) => typeof value === "string" && value !== "" && value.length <= MAX_ENUM_LENGTH) &&
            new Set(values).size === values.length;

        return valid ? undefined : say(`the choices must be 1 to ${String(MAX_ENUM_VALUES)} different texts`);
    }

    if (type !== "array" && type !== "object") {
        return undefined;
    }

    if (depth >= MAX_SCHEMA_DEPTH) {
        return say(`at most ${String(MAX_SCHEMA_DEPTH)} levels are allowed`);
    }

    if (type === "array") {
        return problemOf(raw.items, `${path}[]`, depth + 1, count);
    }

    if (!isRecord(raw.properties)) {
        return say("an object needs its fields under properties");
    }

    for (const [name, field] of Object.entries(raw.properties)) {
        count.fields += 1;

        if (count.fields > MAX_SCHEMA_FIELDS) {
            return `At most ${String(MAX_SCHEMA_FIELDS)} fields are allowed`;
        }

        if (!FIELD_NAME.test(name)) {
            return say(`"${name}" is not a valid field name: use letters, digits, - and _, starting with a letter`);
        }

        const problem = problemOf(field, childPath(path, name), depth + 1, count);

        if (problem !== undefined) {
            return problem;
        }
    }

    const { properties, required = [] } = raw;

    return Array.isArray(required) && required.every((name) => typeof name === "string" && Object.hasOwn(properties, name))
        ? undefined
        : say("required may only name the object's own fields");
};

/** `raw` as a schema, or why it is not one of ours. */
export const parseValueSchema = (raw: unknown): Checked<ValueSchema> => {
    const error = problemOf(raw, "", 0, { fields: 0 });

    return error === undefined ? { ok: true, value: raw as ValueSchema } : { error, ok: false };
};

/** The same, for a workflow's inputs: an object at the top. */
export const parseObjectSchema = (raw: unknown): Checked<ObjectSchema> => {
    const parsed = parseValueSchema(raw);

    if (parsed.ok && parsed.value.type !== "object") {
        return { error: "The inputs must be an object with fields", ok: false };
    }

    return parsed as Checked<ObjectSchema>;
};

export interface CheckOptions {
    /** Reads a text as the number, yes/no or JSON its field wants: a form, a command line and a webhook hold texts. */
    coerce?: boolean;
    /** What a field the schema does not name does: a caller's typo is refused, a model's extra field is dropped. */
    extraFields: "drop" | "refuse";
}

const JSON_TYPES = new Set(["array", "object"]);

const coerced = (schema: ValueSchema, value: unknown): unknown => {
    if (typeof value !== "string" || schema.type === "string") {
        return value;
    }

    const text = value.trim();

    if (schema.type === "number") {
        return text === "" ? value : Number(text);
    }

    if (schema.type === "boolean") {
        return text === "true" || text === "false" ? text === "true" : value;
    }

    if (JSON_TYPES.has(schema.type)) {
        try {
            return JSON.parse(text) as unknown;
        } catch {
            return value;
        }
    }

    return value;
};

/** `value` as `schema` types it, or the first place it does not fit. Errors name fields, never values. */
export const checkValue = (schema: ValueSchema, raw: unknown, options: CheckOptions, path = ""): Checked<unknown> => {
    const value = options.coerce ? coerced(schema, raw) : raw;

    switch (schema.type) {
        case "array": {
            if (!Array.isArray(value)) {
                return refuse(path, "must be a list");
            }

            const items: unknown[] = [];

            for (const [index, item] of value.entries()) {
                const checked = checkValue(schema.items, item, options, childPath(path, String(index)));

                if (!checked.ok) {
                    return checked;
                }

                items.push(checked.value);
            }

            return { ok: true, value: items };
        }
        case "boolean": {
            return typeof value === "boolean" ? { ok: true, value } : refuse(path, "must be true or false");
        }
        case "number": {
            return typeof value === "number" && Number.isFinite(value) ? { ok: true, value } : refuse(path, "must be a number");
        }
        case "object": {
            if (!isRecord(value)) {
                return refuse(path, "must be an object");
            }

            const extra = options.extraFields === "refuse" ? Object.keys(value).find((name) => !Object.hasOwn(schema.properties, name)) : undefined;

            if (extra !== undefined) {
                return refuse(childPath(path, extra), "is not a known field");
            }

            const result: Record<string, unknown> = {};

            for (const [name, field] of Object.entries(schema.properties)) {
                const given = Object.hasOwn(value, name) ? value[name] : undefined;

                if (given === undefined || (given === null && !schema.required?.includes(name))) {
                    if (schema.required?.includes(name)) {
                        return refuse(childPath(path, name), "is required");
                    }

                    continue;
                }

                const checked = checkValue(field, given, options, childPath(path, name));

                if (!checked.ok) {
                    return checked;
                }

                result[name] = checked.value;
            }

            return { ok: true, value: result };
        }
        default: {
            if (typeof value !== "string") {
                return refuse(path, "must be text");
            }

            return schema.enum && !schema.enum.includes(value) ? refuse(path, `must be one of: ${schema.enum.join(", ")}`) : { ok: true, value };
        }
    }
};

const FENCE = "```";

/** The JSON a model's answer holds: the whole answer, or the one fenced block it consists of. `undefined` when neither parses. */
export const jsonInAnswer = (answer: string): unknown => {
    const text = answer.trim();
    const fenced = text.startsWith(FENCE) && text.endsWith(FENCE) && text.includes("\n");

    try {
        // The first line of a fence names its language.
        return JSON.parse(fenced ? text.slice(text.indexOf("\n"), -FENCE.length) : text) as unknown;
    } catch {
        return undefined;
    }
};

/**
 * `{{reference}}`, the closed syntax of a step's texts: `input`, `inputs.<field>` or `<step id>`, then a path. A reference is looked
 * up, never evaluated, and what it resolves to is not read for further placeholders. Other braces stay as they are.
 */
const PLACEHOLDER = /\{\{\s*([\w-]+(?:\.[\w-]+)*)\s*\}\}/g;

/** The references `template` holds, each once. */
export const placeholdersIn = (template: string): string[] => [...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1] ?? ""))];

export const textOf = (value: unknown): string => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

/** `template` with every placeholder replaced by its value in `values`; an unknown reference refuses the whole text. */
export const fillPlaceholders = (
    template: string,
    values: Readonly<Record<string, unknown>>,
    render: (value: unknown, reference: string) => string = textOf,
): Checked<string> => {
    const missing = placeholdersIn(template).find((reference) => resolveReference(values, reference) === undefined);

    if (missing !== undefined) {
        return { error: `Nothing is known as {{${missing}}} when this step runs.`, ok: false };
    }

    return { ok: true, value: template.replaceAll(PLACEHOLDER, (_match, reference: string) => render(resolveReference(values, reference), reference)) };
};
