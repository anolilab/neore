/**
 * The account export's records: small per-person tables stored one object each under the run's prefix (`gdpr/records-section.ts`), as
 * the issue links and the learned procedures are, so no step result or dispatch body (Lunora's 1 MiB) carries them. The file step reads
 * the objects back into one `records` block (`gdpr/steps.ts#generateExportFile`). Pure: the workflow imports it and no query builder.
 *
 * A table joins by a name in {@link RECORD_SECTIONS}, a collector query in its own module's `gdpr.ts` (`collect<Table>ForExport`, which
 * names the fields it exports one by one, never the row minus a few), and a case of `collectorOf` in `records-section.ts`.
 */

/** Tables exported as records, in the order of the file. */
export const RECORD_SECTIONS = ["systemPromptPresets", "threadVariables", "userVariableDefaults"] as const;

export type RecordSection = (typeof RECORD_SECTIONS)[number];

export const isRecordSection = (name: string): name is RecordSection => (RECORD_SECTIONS as ReadonlyArray<string>).includes(name);

/** Where a run's section is stored: under the run's browser prefix, so the run's cleanup, the sweep of a dead run and account erasure delete it with the browser pages. */
export const recordsExportKey = (prefix: string, section: RecordSection): string => `${prefix}records-${section}.json`;

/**
 * Rows one collector query returns, and the most one row may take in JSON: a query result must stay under 1 MiB, so six rows of 128 KiB
 * (768 KiB) leave room. A long text is cut to its share and the row says so (`truncated`), as the browser export does.
 */
export const RECORD_PAGE_ROWS = 6;
export const RECORD_ROW_BYTES = 128 * 1024;

/** What one section may take in the file, and all of them together: past it the section is cut and says so, and the rest of the export is written. */
export const RECORDS_SECTION_BYTES = 2 * 1024 * 1024;
export const RECORDS_TOTAL_BYTES = 6 * 1024 * 1024;

/** The most collector queries one stored section makes: the bytes share is reached long before this, and it bounds the action. */
export const RECORDS_MAX_QUERIES = 200;

/** What a section is stored as. */
export interface StoredRecords {
    cut: boolean;
    rows: unknown[];
}

const ENCODER = new TextEncoder();

/** The bytes a value takes as JSON, escapes included. */
export const jsonBytes = (value: unknown): number => ENCODER.encode(JSON.stringify(value) ?? "").byteLength;

/**
 * `text` cut, at a code point, until it takes at most `maxJsonBytes` as a JSON string (quotes and escapes counted: a control character
 * is six bytes, so counting the text alone could pass the page's limit). `cut` says it was.
 */
export const fitText = (text: string, maxJsonBytes: number): { cut: boolean; text: string } => {
    let size = jsonBytes(text);

    if (size <= maxJsonBytes) {
        return { cut: false, text };
    }

    let points = [...text];

    for (let attempt = 0; attempt < 30 && size > maxJsonBytes; attempt += 1) {
        points = points.slice(0, Math.max(0, Math.floor(points.length * (maxJsonBytes / size) * 0.95)));
        size = jsonBytes(points.join(""));
    }

    return { cut: true, text: size <= maxJsonBytes ? points.join("") : "" };
};

/** The most entries of one variable list a row exports, and the longest a name is: the rest of the row's bytes are the values'. */
const MAX_VARIABLES_PER_ROW = 100;
const VARIABLE_NAME_BYTES = 1024;

/** A variable list cut to the row's bytes: each value gets an equal share, and the list stops at {@link MAX_VARIABLES_PER_ROW}. */
export const fitVariables = (
    variables: ReadonlyArray<{ name: string; value: string }>,
): { truncated: boolean; variables: { name: string; value: string }[] } => {
    const kept = variables.slice(0, MAX_VARIABLES_PER_ROW);
    const share = Math.floor((RECORD_ROW_BYTES - kept.length * (VARIABLE_NAME_BYTES + 64)) / Math.max(1, kept.length));
    let truncated = kept.length < variables.length;

    const fitted = kept.map((variable) => {
        const name = fitText(variable.name, VARIABLE_NAME_BYTES);
        const value = fitText(variable.value, Math.max(256, share));

        truncated = truncated || name.cut || value.cut;

        return { name: name.text, value: value.text };
    });

    return { truncated, variables: fitted };
};

/** Where each row sits in the file: `records.<section>.rows[i]`, so every line of it is indented 8 spaces. */
const ROW_INDENT = 8;

/** What a row takes in the export file (written with a 2-space indent): its indented JSON, and the comma and line break after it. */
export const recordRowFileBytes = (row: unknown): number => {
    const text = JSON.stringify(row, null, 2) ?? "null";

    return ENCODER.encode(text).byteLength + text.split("\n").length * ROW_INDENT + 2;
};

/**
 * The stored sections held to what the file may give them: each to {@link RECORDS_SECTION_BYTES}, all together to the smaller of
 * {@link RECORDS_TOTAL_BYTES} and `budget`. The first row past a limit, and every one after it in that section, is left out and the section
 * says so; a section that was cut already stays cut. Earlier sections take their share first, in the order of {@link RECORD_SECTIONS}.
 */
export const capRecordsToFile = (read: Partial<Record<RecordSection, StoredRecords>>, budget: number): Partial<Record<RecordSection, StoredRecords>> => {
    const capped: Partial<Record<RecordSection, StoredRecords>> = {};
    let left = Math.min(RECORDS_TOTAL_BYTES, Math.max(0, budget));

    for (const section of RECORD_SECTIONS) {
        const stored = read[section];

        if (stored === undefined) {
            continue;
        }

        const rows: unknown[] = [];
        let sectionBytes = 0;
        let cut = stored.cut;

        for (const row of stored.rows) {
            const bytes = recordRowFileBytes(row);

            if (sectionBytes + bytes > RECORDS_SECTION_BYTES || bytes > left) {
                cut = true;

                break;
            }

            rows.push(row);
            sectionBytes += bytes;
            left -= bytes;
        }

        capped[section] = { cut, rows };
    }

    return capped;
};
