/** Ids one `in` read binds: D1 takes at most 100 parameters a statement, and the read binds others beside them. */
export const IDS_PER_READ = 90;

/** `ids` in runs of {@link IDS_PER_READ}, in their order: one run per `in` read. An empty list gives no run. */
export const inBatches = <T>(ids: ReadonlyArray<T>): T[][] => {
    const batches: T[][] = [];

    for (let start = 0; start < ids.length; start += IDS_PER_READ) {
        batches.push(ids.slice(start, start + IDS_PER_READ));
    }

    return batches;
};

/** The rows `readBatch` returns for the distinct `ids`, by `_id`: one read per {@link IDS_PER_READ} ids, none for no ids. */
export const rowsByIds = async <Id extends string, Row extends { _id: string }>(
    ids: ReadonlyArray<Id>,
    readBatch: (batch: Id[]) => Promise<{ page: ReadonlyArray<Row> }>,
): Promise<Map<string, Row>> => {
    const rows = new Map<string, Row>();
    const distinct = [...new Set(ids)];

    for (const batch of inBatches(distinct)) {
        const { page } = await readBatch(batch);

        for (const row of page) {
            rows.set(row._id, row);
        }
    }

    return rows;
};
