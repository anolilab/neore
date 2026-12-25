import { parseObjectSchema } from "@neore/backend/workflow/value-schema";
import { describe, expect, it } from "vitest";

import type { SchemaField } from "./schema-fields";
import { emptyField, fieldsOfSchema, schemaOfFields } from "./schema-fields";

const field = (name: string, overrides: Partial<SchemaField> = {}): SchemaField => {
    return { ...emptyField(), name, ...overrides };
};

describe("the rows of a declared type", () => {
    it("come back as they were, as a type the run accepts", () => {
        const fields = [
            field("topic", { description: "What about" }),
            field("count", { kind: "number", required: false }),
            field("done", { kind: "boolean" }),
            field("level", { choices: ["low", "high"], kind: "choice" }),
            field("tags", { kind: "list" }),
        ];
        const schema = schemaOfFields(fields);

        expect(parseObjectSchema(schema).ok).toBe(true);
        expect(fieldsOfSchema(schema)).toStrictEqual(fields);
    });

    it("leaves a row without a name out of the type", () => {
        expect(schemaOfFields([field(""), field("a")])).toStrictEqual({ properties: { a: { type: "string" } }, required: ["a"], type: "object" });
    });

    it("leaves a nested type to the JSON editor", () => {
        expect(fieldsOfSchema({ properties: { a: { properties: {}, type: "object" } }, type: "object" })).toBeUndefined();
        expect(fieldsOfSchema({ type: "string" })).toBeUndefined();
        expect(fieldsOfSchema(undefined)).toStrictEqual([]);
    });
});
