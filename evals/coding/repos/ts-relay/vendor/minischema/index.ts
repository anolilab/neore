// minischema 1.2.0: small runtime validators with static types. Vendored; do not edit.
//
//   const schema = v.object({ name: v.string(), age: v.optional(v.number()) });
//   const value = parse(schema, input);   // throws SchemaError with every problem, or returns the typed value

export class SchemaError extends Error {
    readonly issues: string[];

    constructor(issues: string[]) {
        super(issues.join("; "));
        this.name = "SchemaError";
        this.issues = issues;
    }
}

export interface Schema<T> {
    readonly kind: string;
    check(input: unknown, path: string, issues: string[]): T | undefined;
}

export type Shape<S extends Record<string, Schema<unknown>>> = { [K in keyof S]: S[K] extends Schema<infer T> ? T : never };

const make = <T>(kind: string, check: Schema<T>["check"]): Schema<T> => ({ kind, check });

export const v = {
    string: (): Schema<string> =>
        make("string", (input, path, issues) => {
            if (typeof input !== "string") {
                issues.push(`${path}: expected a string`);
                return undefined;
            }
            return input;
        }),
    number: (): Schema<number> =>
        make("number", (input, path, issues) => {
            if (typeof input !== "number" || Number.isNaN(input)) {
                issues.push(`${path}: expected a number`);
                return undefined;
            }
            return input;
        }),
    boolean: (): Schema<boolean> =>
        make("boolean", (input, path, issues) => {
            if (typeof input !== "boolean") {
                issues.push(`${path}: expected a boolean`);
                return undefined;
            }
            return input;
        }),
    literal: <const L extends string>(...options: L[]): Schema<L> =>
        make("literal", (input, path, issues) => {
            if (typeof input !== "string" || !options.includes(input as L)) {
                issues.push(`${path}: expected one of ${options.join(", ")}`);
                return undefined;
            }
            return input as L;
        }),
    array: <T>(item: Schema<T>): Schema<T[]> =>
        make("array", (input, path, issues) => {
            if (!Array.isArray(input)) {
                issues.push(`${path}: expected an array`);
                return undefined;
            }
            const out: T[] = [];
            input.forEach((entry, index) => {
                const checked = item.check(entry, `${path}[${index}]`, issues);
                if (checked !== undefined) {
                    out.push(checked);
                }
            });
            return out;
        }),
    object: <S extends Record<string, Schema<unknown>>>(shape: S): Schema<Shape<S>> =>
        make<Shape<S>>("object", (input, path, issues) => {
            if (typeof input !== "object" || input === null || Array.isArray(input)) {
                issues.push(`${path}: expected an object`);
                return undefined;
            }
            const record = input as Record<string, unknown>;
            const out: Record<string, unknown> = {};
            for (const key of Object.keys(shape)) {
                const field = shape[key] as Schema<unknown>;
                const checked = field.check(record[key], path === "" ? key : `${path}.${key}`, issues);
                if (checked !== undefined) {
                    out[key] = checked;
                }
            }
            for (const key of Object.keys(record)) {
                if (!(key in shape)) {
                    issues.push(`${path === "" ? key : `${path}.${key}`}: unknown key`);
                }
            }
            return out as never;
        }),
    optional: <T>(inner: Schema<T>): Schema<T | undefined> =>
        make("optional", (input, path, issues) => (input === undefined ? undefined : inner.check(input, path, issues))),
    withDefault: <T>(inner: Schema<T>, fallback: T): Schema<T> =>
        make("default", (input, path, issues) => (input === undefined ? fallback : (inner.check(input, path, issues) ?? fallback))),
};

export const parse = <T>(schema: Schema<T>, input: unknown): T => {
    const issues: string[] = [];
    const value = schema.check(input, "", issues);
    if (issues.length > 0) {
        throw new SchemaError(issues);
    }
    return value as T;
};
