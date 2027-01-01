/**
 * `convex-helpers/server/stream` — the merged/ordered index streams.
 *
 * lunora-handover/GAPS.md #6 called this the one convex-helpers subpath with no mapping,
 * and the shim in `lib/convexCompat.ts` threw. Nine call sites depend on it,
 * including the thread/message merge reads on the hot path, so throwing is not a
 * position we can ship from.
 *
 * The Convex helper was LAZY: it walked several index ranges as async iterators
 * and pulled only as far as the consumer asked. Lunora's `ctx.db.query(...)`
 * terminates with `collect` / `take` / `first` / `paginate` and exposes no
 * iterator, so laziness cannot be reproduced.
 *
 * **What this does instead, and what it costs.** Each branch is materialised with
 * a bounded `take()` before merging: as many rows as the consumer takes, and never
 * more than `MERGE_FETCH_LIMIT`. The merge itself is exact — order is preserved and
 * the result is identical. The bound is explicit rather than unbounded: an unbounded
 * materialisation would turn a lazy bounded read into a full table scan, which is
 * the failure the original shim refused to hide.
 *
 * Revisit if Lunora grows an async-iterable query, or if a branch here ever needs
 * to see more than `MERGE_FETCH_LIMIT` rows.
 */

/**
 * Rows fetched per branch before merging.
 *
 * 1,024 is chosen against the call sites: the largest consumer takes 100 and the
 * rest take fewer or call `.first()`, so every current use is satisfied from the
 * first page with an order of magnitude to spare.
 */
const MERGE_FETCH_LIMIT = 1024;

/**
 * A document, structurally.
 *
 * Deliberately `object` rather than `Record<string, unknown>`: as a CONSTRAINT the
 * latter rejects every concrete document interface, because an interface has no
 * index signature. Field reads go through {@link at}, which takes `unknown`.
 */
type Row = object;

/** Read a nested path (`"state.kind"`) — merge keys are sometimes nested. */
const at = (row: Row, path: string): unknown => {
    let value: unknown = row;

    for (const key of path.split(".")) {
        if (value == null) {
            return undefined;
        }

        value = (value as Record<string, unknown>)[key];
    }

    return value;
};

/** Convex's ordering: undefined first, then by natural `<`. */
const compare = (a: unknown, b: unknown): number => {
    if (a === b) {
        return 0;
    }

    if (a === undefined || a === null) {
        return -1;
    }

    if (b === undefined || b === null) {
        return 1;
    }

    return (a as number) < (b as number) ? -1 : 1;
};

/**
 * A materialised, ordered stream of rows.
 *
 * The terminal operations mirror Lunora's `TableReader` so a stream can be used
 * wherever a query was, and `mergedStream` can take either.
 */
export class DocumentStream<T extends Row = Row> {
    readonly #rows: Promise<T[]>;

    /** Field names the stream is ordered by — what {@link narrow}'s tuples index into. */
    readonly #indexFields: string[];

    public constructor(rows: Promise<T[]> | T[], indexFields: string[] = []) {
        this.#rows = Promise.resolve(rows);
        this.#indexFields = indexFields;
    }

    /** Post-filter. Named `filterWith` upstream to avoid clashing with the index filter. */
    public filterWith(predicate: (document: T) => boolean): DocumentStream<T> {
        return new DocumentStream(this.#rows.then((rows) => rows.filter((row) => predicate(row))));
    }

    /**
     * Restrict to rows whose `[order, stepOrder]`-style tuple falls within the
     * given bounds.
     *
     * convex-helpers narrowed the underlying index RANGE, which is cheaper. Lunora's
     * range builder cannot express a dynamic compound bound, so this filters the
     * materialised page instead — correct, and bounded by the same
     * `MERGE_FETCH_LIMIT` as everything else here.
     *
     * A missing bound means unbounded on that side, matching the original.
     */
    public narrow(bounds: {
        lowerBound?: (number | string)[];
        lowerBoundInclusive?: boolean;
        upperBound?: (number | string)[];
        upperBoundInclusive?: boolean;
    }): DocumentStream<T> {
        const compareTuple = (row: T, tuple: (number | string)[], fields: string[]): number => {
            for (const [index, field] of fields.entries()) {
                const order = compare(at(row, field), tuple[index]);

                if (order !== 0) {
                    return order;
                }
            }

            return 0;
        };

        return new DocumentStream(
            this.#rows.then((rows) =>
                rows.filter((row) => {
                    // The tuple's own length names the fields it covers, so a
                    // one-element bound compares only the first.
                    const fields = this.#indexFields;

                    if (bounds.lowerBound) {
                        const order = compareTuple(row, bounds.lowerBound, fields);

                        if (order < 0 || (order === 0 && bounds.lowerBoundInclusive === false)) {
                            return false;
                        }
                    }

                    if (bounds.upperBound) {
                        const order = compareTuple(row, bounds.upperBound, fields);

                        if (order > 0 || (order === 0 && bounds.upperBoundInclusive === false)) {
                            return false;
                        }
                    }

                    return true;
                }),
            ),
            this.#indexFields,
        );
    }

    /** First row per distinct value of `fields`, preserving order. */
    public distinct(fields: string[]): DocumentStream<T> {
        return new DocumentStream(
            this.#rows.then((rows) => {
                const seen = new Set<string>();

                return rows.filter((row) => {
                    const key = fields.map((field) => JSON.stringify(at(row, field))).join("\u{0}");

                    if (seen.has(key)) {
                        return false;
                    }

                    seen.add(key);

                    return true;
                });
            }),
        );
    }

    public map<R>(transform: (document: T) => R): DocumentStream<R extends Row ? R : Row> {
        return new DocumentStream(this.#rows.then((rows) => rows.map((row) => transform(row) as never)));
    }

    public async collect(): Promise<T[]> {
        return await this.#rows;
    }

    public async take(limit: number): Promise<T[]> {
        const rows = await this.#rows;

        return rows.slice(0, limit);
    }

    public async first(): Promise<null | T> {
        const rows = await this.#rows;

        return rows[0] ?? null;
    }

    public async unique(): Promise<null | T> {
        const rows = await this.#rows;

        if (rows.length > 1) {
            throw new Error(`Expected at most one document, found ${rows.length}`);
        }

        return rows[0] ?? null;
    }

    /** In-memory pagination over the materialised rows, in Lunora's page shape. */
    public async paginate(options: { cursor?: null | string; numItems: number }): Promise<{
        continueCursor: string;
        isDone: boolean;
        page: T[];
    }> {
        const rows = await this.#rows;
        const offset = options.cursor ? Number(options.cursor) : 0;
        const page = rows.slice(offset, offset + options.numItems);
        const next = offset + page.length;

        return { continueCursor: String(next), isDone: next >= rows.length, page };
    }
}

/** Anything with a `take` — a Lunora `TableReader` or a {@link DocumentStream}. */
interface Takeable<T> {
    take: (limit: number) => Promise<T[]>;
}

/** The reader methods that return another reader rather than a promise. */
type Chainable = "filter" | "order" | "withGeoIndex" | "withIndex" | "withSearchIndex";

/** The reader methods that hand back documents rather than another reader. */
type Terminal = "collect" | "first" | "paginate" | "take" | "unique";

/**
 * The terminal methods, re-typed to a known row.
 *
 * `stream(db).query(t)` is typed against a STRUCTURAL `db` (`query: (table: never)
 * => unknown`), and that constraint is where the per-table row type is lost:
 * `ctx.db.query("messages").paginate()` gives `Doc<"messages">[]`, but the same
 * call through the Proxy gave `Record<string, unknown>[]`. So a caller that cares
 * names the row the same way `mergedStream` already requires —
 * `.query<Doc<"messages">>("messages")`.
 */
type Documents<T extends Row> = {
    collect: () => Promise<T[]>;
    first: () => Promise<null | T>;
    // `null | string`, matching Lunora — the native reader returns null once the
    // table is exhausted. (`DocumentStream.paginate` always has a string, but this
    // type re-describes the NATIVE reader, so it takes the wider shape.)
    paginate: (options: { cursor?: null | string; numItems: number }) => Promise<{ continueCursor: null | string; isDone: boolean; page: T[] }>;
    take: (limit: number) => Promise<T[]>;
    unique: () => Promise<null | T>;
};

/**
 * A Lunora table reader plus the two operations the Convex helper added.
 *
 * The chainable methods are re-typed to return `StreamableReader` again — their
 * PARAMETERS still come from `R`, so `withIndex` keeps validating the index name
 * and typing its range callback. Without this, `.query(t).withIndex(…).distinct(…)`
 * failed: `withIndex` returned the plain reader and the augmentation was gone
 * after one link.
 */
type StreamableReader<R, T extends Row | undefined = undefined> = Omit<R, Chainable | (T extends Row ? Terminal : never)> & {
    [K in Chainable & keyof R]: R[K] extends (...arguments_: infer P) => unknown ? (...arguments_: P) => StreamableReader<R, T> : R[K];
} & (T extends Row ? Documents<T> : unknown) & {
        distinct: <innerT extends Row = Row>(fields: string[]) => DocumentStream<innerT>;
        filterWith: <innerT extends Row = Row>(predicate: (document: innerT) => boolean) => DocumentStream<innerT>;
        narrow: <innerT extends Row = Row>(bounds: {
            lowerBound?: (number | string)[];
            lowerBoundInclusive?: boolean;
            upperBound?: (number | string)[];
            upperBoundInclusive?: boolean;
        }) => DocumentStream<innerT>;
    };

/**
 * `stream(db, schema).query(table)` — a Lunora query with `distinct` /
 * `filterWith` bolted on.
 *
 * A Proxy rather than a rebuilt facade, so the REAL builder's types survive:
 * `withIndex` still validates the index name and types its range callback, and
 * `.order()` still returns something with the same document type. An earlier
 * version reconstructed the object method-by-method and erased all of that —
 * every `(q) => …` callback became `any` and every result became `Row`.
 *
 * `schema` is accepted and ignored: the Convex helper needed it to resolve index
 * field order, which Lunora's generated types already carry.
 */
const MATERIALISING_OPERATIONS = ["distinct", "filterWith", "narrow"] as const;

type MaterialisingOperation = (typeof MATERIALISING_OPERATIONS)[number];

const isMaterialisingOperation = (property: string | symbol): property is MaterialisingOperation =>
    (MATERIALISING_OPERATIONS as ReadonlyArray<string | symbol>).includes(property);

/**
 * Wrap a reader so the three stream-only operations resolve against a
 * materialised `DocumentStream`, and so chainable operations keep the wrapper
 * while terminal ones (which return promises) do not.
 *
 * Declared at module scope rather than inside `stream()` — it closes over
 * nothing from that call.
 */
const augment = (reader: object): object =>
    new Proxy(reader, {
        get(target, property, receiver) {
            if (isMaterialisingOperation(property)) {
                const materialised = new DocumentStream((target as Takeable<Row>).take(MERGE_FETCH_LIMIT));

                return (argument: never) => (materialised[property] as (a: never) => DocumentStream)(argument);
            }

            const value = Reflect.get(target, property, receiver) as unknown;

            if (typeof value !== "function") {
                return value;
            }

            return (...arguments_: never[]) => {
                const result = (value as (...a: never[]) => unknown).apply(target, arguments_);

                return result !== null && typeof result === "object" && !(result instanceof Promise) ? augment(result) : result;
            };
        },
    });

export const stream = <D extends { query: (table: never) => unknown }>(database: D, _schema?: unknown) => {
    return {
        query: <T extends Row | undefined = undefined>(table: Parameters<D["query"]>[0]): StreamableReader<ReturnType<D["query"]>, T> =>
            augment(database.query(table as never) as object) as StreamableReader<ReturnType<D["query"]>, T>,
    };
};

/** Several ordered streams read as one ({@link mergedStream}). */
export interface MergedStream<T extends Row> {
    /** Every merged row, up to {@link MERGE_FETCH_LIMIT} of each branch. */
    collect: () => Promise<T[]>;
    first: () => Promise<null | T>;
    /** The first `limit` merged rows. */
    take: (limit: number) => Promise<T[]>;
}

/**
 * Merge several ordered streams into one, ordered by the same `fields`.
 *
 * The element type is an explicit type argument rather than inferred from the
 * branches. Lunora's `ctx.db.query(table)` returns `TableReader<Record<string,
 * unknown>>` through the structural interface the `stream()` Proxy is typed
 * against, so inference would always land on `Row` — the caller knows the table
 * and says so: `mergedStream<Doc<"streamingMessages">>(...)`.
 *
 * The first `n` merged rows are among the first `n` of each branch, so a `take(n)`
 * reads that many per branch and no more. The merge is a standard k-way merge, so
 * the output order matches what a lazy walk would have produced. It has no cursor:
 * a list that must be paged reads `agent/filtered-page.ts`.
 */
export const mergedStream = <T extends Row = Row>(streams: Takeable<Row>[], fields: string[]): MergedStream<T> => {
    const merge = async (perBranch: number): Promise<T[]> => {
        const branches = await Promise.all(streams.map(async (branch) => await branch.take(perBranch)));
        const heads = branches.map(() => 0);
        const merged: Row[] = [];

        for (;;) {
            let pick = -1;

            for (const [index, branch] of branches.entries()) {
                const candidate = branch[heads[index]!];

                if (candidate === undefined) {
                    continue;
                }

                if (pick === -1) {
                    pick = index;
                    continue;
                }

                const incumbent = branches[pick]![heads[pick]!]!;

                for (const field of fields) {
                    const order = compare(at(candidate, field), at(incumbent, field));

                    if (order !== 0) {
                        if (order < 0) {
                            pick = index;
                        }

                        break;
                    }
                }
            }

            if (pick === -1) {
                return merged as T[];
            }

            merged.push(branches[pick]![heads[pick]!]!);
            heads[pick]! += 1;
        }
    };

    return {
        collect: async () => await merge(MERGE_FETCH_LIMIT),
        first: async () => {
            const [row] = await merge(1);

            return row ?? null;
        },
        take: async (limit) => {
            const rows = await merge(Math.min(limit, MERGE_FETCH_LIMIT));

            return rows.slice(0, limit);
        },
    };
};
