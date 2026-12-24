/**
 * Writing a row without tripping over `undefined`.
 *
 * `ctx.db.patch` refuses `undefined` as a field value at runtime ("Cannot patch
 * field 'x' to undefined") although its type accepts it. `null` on a
 * `v.optional(...)` column that does not accept `null` removes the field, which
 * is how {@link patchRow} does it.
 *
 * - {@link withoutUndefined}: `undefined` means "leave it unchanged" (a partial
 *   update whose absent fields keep their stored value).
 * - {@link patchRow} / {@link patchById}: `undefined` means "remove the field".
 *
 * `patch-undefined.guard.test.ts` type-checks every `db.patch` call and fails on
 * one that can still pass `undefined`.
 */
import type { Id, TableName } from "../_generated/dataModel";

/**
 * With `exactOptionalPropertyTypes` off, an optional key always reads as
 * `T | undefined`, so the type alone cannot say "stripped". The brand does: the
 * guard test trusts a value carrying it. It never exists at runtime.
 */
// A type alias, not an interface: only an alias gets the implicit index
// signature `ctx.db.patch`'s `Record<string, unknown>` parameter needs.

export type UndefinedStripped = { readonly __undefinedStripped?: never };

export type Defined<T> = UndefinedStripped & { [K in keyof T]?: Exclude<T[K], undefined> };

/** Drops the keys whose value is `undefined`; everything else, `null` included, is kept. */
export const withoutUndefined = <T extends object>(fields: T): Defined<T> =>
    Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Defined<T>;

// `never` parameters: the real writer's by-id methods are generic over the table, and a
// `never` target accepts any of them. `table` and `row._id` are tied together below.
interface RowWriter {
    get: (table: never, id: never) => Promise<unknown>;
    patch: (table: never, id: never, value: never, options?: never) => Promise<unknown>;
    replace: (table: never, id: never, value: never, options?: never) => Promise<unknown>;
    /** The columns of each table that a patch of `null` removes, published by the writer. */
    unsetOnNullFields?: ReadonlyMap<string, ReadonlySet<string>>;
}

/** A verdict the store takes on the row it reads, as the write happens: false refuses the write ("update denied by policy"). */
export type WriteGuard = (previous: Record<string, unknown>, next: Record<string, unknown>) => boolean;

/** System-managed keys (`_id`, `_creationTime`, …) are never written back. */
const isSystemKey = (key: string): boolean => key.startsWith("_");

/**
 * Applies `changes` to `row`, where a key set to `undefined` REMOVES that field.
 * It is a patch, so it writes only the changed keys and leaves a field another
 * write set since `row` was read. One case is not: a removed column that accepts
 * `null` (a `v.any()`) would store the `null`, so the row is replaced from `row`
 * minus the removed keys, and `row` must then be fresh. A `guard` is taken on the
 * stored row by that one write, so a row that changed since it was read is
 * refused instead of overwritten.
 */
export const patchRow = async <T extends TableName, R extends { _id: Id<T> }>(
    db: Pick<RowWriter, "patch" | "replace" | "unsetOnNullFields">,
    table: T,
    row: R,
    changes: object,
    guard?: WriteGuard,
): Promise<void> => {
    const options = guard === undefined ? undefined : { verify: guard };
    const entries = Object.entries(changes);
    const removed = new Set(entries.filter(([, value]) => value === undefined).map(([key]) => key));
    const unsetOnNull = db.unsetOnNullFields?.get(table);

    if ([...removed].every((key) => unsetOnNull?.has(key))) {
        const patch = Object.fromEntries(entries.map(([key, value]) => [key, value === undefined ? null : value]));

        await db.patch(table as never, row._id as never, patch as never, options as never);

        return;
    }

    const next = Object.fromEntries(
        Object.entries({ ...row, ...changes }).filter(([key, value]) => !isSystemKey(key) && !removed.has(key) && value !== undefined),
    );

    await db.replace(table as never, row._id as never, next as never, options as never);
};

/** The same as {@link patchRow}, for a row not loaded yet. Returns `false`, writing nothing, when the row is gone. */
export const patchById = async <T extends TableName>(db: RowWriter, table: T, id: Id<T>, changes: object): Promise<boolean> => {
    const row = (await db.get(table as never, id as never)) as { _id: Id<T> } | null;

    if (!row) {
        return false;
    }

    await patchRow(db, table, row, changes);

    return true;
};
