import { describe, expect, it } from "vitest";

import { checkValue, fillPlaceholders, jsonInAnswer, MAX_SCHEMA_FIELDS, parseObjectSchema, parseValueSchema, type ValueSchema } from "./value-schema";

const REPORT: ValueSchema = {
    properties: {
        level: { enum: ["low", "high"], type: "string" },
        ok: { type: "boolean" },
        rows: { items: { properties: { count: { type: "number" }, name: { type: "string" } }, required: ["name"], type: "object" }, type: "array" },
        score: { type: "number" },
    },
    required: ["level"],
    type: "object",
};

const fieldsOf = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${String(index)}`, { type: "string" }]));

describe(parseValueSchema, () => {
    it("takes the subset as it is", () => {
        expect(parseValueSchema(REPORT)).toStrictEqual({ ok: true, value: REPORT });
        expect(parseValueSchema({ properties: fieldsOf(MAX_SCHEMA_FIELDS), type: "object" }).ok).toBe(true);
    });

    it.each([
        ["a keyword it would have to ignore", { pattern: "^a", type: "string" }],
        ["an unknown type", { type: "null" }],
        ["a type from the prototype", { type: "constructor" }],
        ["too many fields", { properties: fieldsOf(MAX_SCHEMA_FIELDS + 1), type: "object" }],
        ["too many fields spread over levels", { properties: { ...fieldsOf(19), nested: { properties: fieldsOf(1), type: "object" } }, type: "object" }],
        ["a fourth level", { items: { items: { items: { items: { type: "string" }, type: "array" }, type: "array" }, type: "array" }, type: "array" }],
        ["a prototype key as a field", JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}')],
        ["a required field that is not there", { properties: {}, required: ["a"], type: "object" }],
        ["empty choices", { enum: [], type: "string" }],
        ["a list with no item type", { type: "array" }],
        ["no object at all", "string"],
    ])("refuses %s", (_case, schema) => {
        expect(parseValueSchema(schema).ok).toBe(false);
    });

    it("wants an object for inputs", () => {
        expect(parseObjectSchema({ type: "string" }).ok).toBe(false);
        expect(parseObjectSchema(REPORT).ok).toBe(true);
    });
});

describe(checkValue, () => {
    const drop = { extraFields: "drop" } as const;
    const refuse = { extraFields: "refuse" } as const;

    it("keeps the declared fields, dropping or refusing the rest", () => {
        const value = { extra: 1, level: "low", rows: [{ count: 2, name: "a" }], score: null };

        expect(checkValue(REPORT, value, drop)).toStrictEqual({ ok: true, value: { level: "low", rows: [{ count: 2, name: "a" }] } });
        expect(checkValue(REPORT, value, refuse)).toStrictEqual({ error: "extra: is not a known field", ok: false });
    });

    it.each([
        [{}, "level: is required"],
        [{ level: "mid" }, "level: must be one of: low, high"],
        [{ level: "low", ok: "true" }, "ok: must be true or false"],
        [{ level: "low", score: NaN }, "score: must be a number"],
        [{ level: "low", rows: [{ name: "a" }, { count: 1 }] }, "rows.1.name: is required"],
        ["low", "must be an object"],
    ])("says where %j does not fit", (value, error) => {
        expect(checkValue(REPORT, value, drop)).toStrictEqual({ error, ok: false });
    });

    it("reads texts as the types they stand for, only when asked to", () => {
        const texts = { level: "low", ok: "false", rows: '[{"name":"a"}]', score: " 1.5 " };

        expect(checkValue(REPORT, texts, { coerce: true, extraFields: "refuse" })).toStrictEqual({
            ok: true,
            value: { level: "low", ok: false, rows: [{ name: "a" }], score: 1.5 },
        });
        expect(checkValue(REPORT, { level: "low", score: "" }, { coerce: true, extraFields: "refuse" }).ok).toBe(false);
        expect(checkValue(REPORT, { level: "low", score: "abc" }, { coerce: true, extraFields: "refuse" }).ok).toBe(false);
    });
});

describe(jsonInAnswer, () => {
    it("reads a bare or fenced answer, and nothing out of prose", () => {
        expect(jsonInAnswer(' {"a":1} ')).toStrictEqual({ a: 1 });
        expect(jsonInAnswer('```json\n{"a":1}\n```')).toStrictEqual({ a: 1 });
        expect(jsonInAnswer('Here it is: {"a":1}')).toBeUndefined();
    });
});

describe(fillPlaceholders, () => {
    const values = { fetch: { items: [{ title: "First" }], text: "{{inputs.secret}}" }, inputs: { secret: "s", topic: "tides" }, "node-1": "hello" };

    it("fills references from the stored values", () => {
        expect(fillPlaceholders("{{ node-1 }} on {{inputs.topic}}: {{fetch.items.0.title}} {{fetch.items}}", values)).toStrictEqual({
            ok: true,
            value: 'hello on tides: First [{"title":"First"}]',
        });
    });

    it("does not read a filled value for further placeholders, and leaves other braces alone", () => {
        expect(fillPlaceholders("{{fetch.text}} {{ a b }} {x} {{constructor()}}", values)).toStrictEqual({
            ok: true,
            value: "{{inputs.secret}} {{ a b }} {x} {{constructor()}}",
        });
    });

    it.each(["{{nobody}}", "{{fetch.missing}}", "{{constructor}}", "{{node-1.constructor}}"])("refuses %s", (template) => {
        expect(fillPlaceholders(template, values).ok).toBe(false);
    });
});
