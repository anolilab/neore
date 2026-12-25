// minischema 2.0.0: small runtime validators with static types. Vendored; do not edit.
//
//   const schema = s.object({ name: s.string(), age: s.number().optional(), role: s.enum(["admin", "user"]).default("user") });
//   const result = schema.safeParse(input);   // { ok: true, value } or { ok: false, issues }
//
// Changes from version 1: the namespace `v` is `s`; `v.optional(x)` is `x.optional()` and `v.withDefault(x, d)` is `x.default(d)`; `v.literal("a", "b")` is
// `s.enum(["a", "b"])`; `parse(schema, input)` (which threw `SchemaError`) is `schema.safeParse(input)`, which returns the issues instead of throwing.
// The text of every issue is the same as in version 1.

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly issues: string[] };

export interface Schema<T> {
    readonly kind: string;
    check(input: unknown, path: string, issues: string[]): T | undefined;
    optional(): Schema<T | undefined>;
    default(fallback: T): Schema<T>;
    safeParse(input: unknown): Result<T>;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

export type Shape<S extends Record<string, Schema<unknown>>> = { [K in keyof S]: Infer<S[K]> };

const make = <T>(kind: string, check: (input: unknown, path: string, issues: string[]) => T | undefined): Schema<T> => {
    const schema: Schema<T> = {
        kind,
        check,
        optional: () => make<T | undefined>("optional", (input, path, issues) => (input === undefined ? undefined : check(input, path, issues))),
        default: (fallback) => make<T>("default", (input, path, issues) => (input === undefined ? fallback : (check(input, path, issues) ?? fallback))),
        safeParse: (input) => {
            const issues: string[] = [];
            const value = check(input, "", issues);
            return issues.length > 0 ? { ok: false, issues } : { ok: true, value: value as T };
        },
    };
    return schema;
};

export const s = {
    string: (): Schema<string> =>
        make<string>("string", (input, path, issues) => {
            if (typeof input !== "string") {
                issues.push(`${path}: expected a string`);
                return undefined;
            }
            return input;
        }),
    number: (): Schema<number> =>
        make<number>("number", (input, path, issues) => {
            if (typeof input !== "number" || Number.isNaN(input)) {
                issues.push(`${path}: expected a number`);
                return undefined;
            }
            return input;
        }),
    boolean: (): Schema<boolean> =>
        make<boolean>("boolean", (input, path, issues) => {
            if (typeof input !== "boolean") {
                issues.push(`${path}: expected a boolean`);
                return undefined;
            }
            return input;
        }),
    enum: <const L extends string>(options: readonly L[]): Schema<L> =>
        make<L>("enum", (input, path, issues) => {
            if (typeof input !== "string" || !options.includes(input as L)) {
                issues.push(`${path}: expected one of ${options.join(", ")}`);
                return undefined;
            }
            return input as L;
        }),
    array: <T>(item: Schema<T>): Schema<T[]> =>
        make<T[]>("array", (input, path, issues) => {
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
};
