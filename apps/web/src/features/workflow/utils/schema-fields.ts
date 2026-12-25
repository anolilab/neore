import type { ObjectSchema, ValueSchema } from "@neore/backend/workflow/value-schema";

export type FieldKind = "boolean" | "choice" | "list" | "number" | "text";

/** One row of the type editor: a field that is not nested. */
export interface SchemaField {
    choices: string[];
    description: string;
    kind: FieldKind;
    name: string;
    required: boolean;
}

export const emptyField = (): SchemaField => {
    return { choices: [], description: "", kind: "text", name: "", required: true };
};

const kindOf = (schema: ValueSchema): FieldKind | undefined => {
    switch (schema.type) {
        case "array": {
            return schema.items.type === "string" && schema.items.enum === undefined ? "list" : undefined;
        }
        case "boolean":
        case "number": {
            return schema.type;
        }
        case "string": {
            return schema.enum ? "choice" : "text";
        }
        default: {
            return undefined;
        }
    }
};

/** The rows `schema` is made of, or `undefined` when it nests deeper than rows can show: it is then edited as JSON. */
export const fieldsOfSchema = (schema: unknown): SchemaField[] | undefined => {
    const { properties, required, type } = (schema ?? {}) as Partial<ObjectSchema>;

    if (type !== "object" || !properties) {
        return schema === undefined ? [] : undefined;
    }

    const fields: SchemaField[] = [];

    for (const [name, field] of Object.entries(properties)) {
        const kind = kindOf(field);

        if (kind === undefined) {
            return undefined;
        }

        fields.push({
            choices: field.type === "string" ? (field.enum ?? []) : [],
            description: field.description ?? "",
            kind,
            name,
            required: required?.includes(name) === true,
        });
    }

    return fields;
};

const schemaOfField = ({ choices, description, kind }: SchemaField): ValueSchema => {
    const described = description.trim() === "" ? {} : { description: description.trim() };

    switch (kind) {
        case "boolean":
        case "number": {
            return { ...described, type: kind };
        }
        case "choice": {
            return { ...described, enum: choices, type: "string" };
        }
        case "list": {
            return { ...described, items: { type: "string" }, type: "array" };
        }
        default: {
            return { ...described, type: "string" };
        }
    }
};

/** The schema the rows stand for. A row with no name yet is left out, and of two rows with one name the last counts. */
export const schemaOfFields = (fields: ReadonlyArray<SchemaField>): ObjectSchema => {
    const named = fields.filter((field) => field.name !== "");
    const required = named.filter((field) => field.required).map((field) => field.name);

    return {
        properties: Object.fromEntries(named.map((field) => [field.name, schemaOfField(field)])),
        ...(required.length > 0 && { required: [...new Set(required)] }),
        type: "object",
    };
};
