/**
 * The account export's records: small per-person tables stored one object each under the run's prefix (`gdpr/records-section.ts`), as
 * the issue links and the learned procedures are, so no step result or dispatch body (Lunora's 1 MiB) carries them. The file step reads
 * the objects back into one `records` block (`gdpr/steps.ts#generateExportFile`). Pure: the workflow imports it and no query builder.
 *
 * A table joins by a name in {@link RECORD_SECTIONS}, a collector query in its own module's `gdpr.ts` (`collect<Table>ForExport`, which
 * names the fields it exports one by one, never the row minus a few), and a case of `collectorOf` in `records-section.ts`.
 */

/** Tables exported as records, in the order of the file. */
export const RECORD_SECTIONS = [
    "systemPromptPresets",
    "threadVariables",
    "userVariableDefaults",
    "apiKeys",
    "teamMemberships",
    "organizationInvitations",
    "signUpInvitations",
    "pageInvitesSent",
    "pageInvitesAccepted",
    "chatImportJobs",
    "memoryCleanups",
    "messengerResets",
    "skillInvocations",
    "auditLog",
    "projectNotesAccess",
    "unsentDrafts",
    // Last: a long history takes only what the others leave.
    "agentUsage",
] as const;

export type RecordSection = (typeof RECORD_SECTIONS)[number];

export const isRecordSection = (name: string): name is RecordSection => (RECORD_SECTIONS as ReadonlyArray<string>).includes(name);

/**
 * The fields of `row` named in `keys` that it has, and nothing else: an allow-list, so a column added to the table later never reaches the
 * export until someone names it here.
 */
export const pickFields = <T extends object, K extends keyof T>(row: T, keys: ReadonlyArray<K>): Partial<Pick<T, K>> => {
    const picked: Partial<Pick<T, K>> = {};

    for (const key of keys) {
        if (row[key] !== undefined) {
            picked[key] = row[key];
        }
    }

    return picked;
};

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
 * `text` cut, at a code point, to the longest prefix that takes at most `maxJsonBytes` as a JSON string (quotes and escapes counted: a
 * control character is six bytes, so counting the text alone could pass the page's limit). `cut` says it was.
 */
export const fitText = (text: string, maxJsonBytes: number): { cut: boolean; text: string } => {
    if (jsonBytes(text) <= maxJsonBytes) {
        return { cut: false, text };
    }

    const points = [...text];
    // The two quotes and at least one byte for each code point: no longer prefix can fit.
    let high = Math.min(points.length - 1, Math.max(0, maxJsonBytes - 2));
    let low = 0;

    while (low < high) {
        const middle = Math.ceil((low + high) / 2);

        if (jsonBytes(points.slice(0, middle).join("")) <= maxJsonBytes) {
            low = middle;
        } else {
            high = middle - 1;
        }
    }

    return { cut: true, text: jsonBytes(points.slice(0, low).join("")) <= maxJsonBytes ? points.slice(0, low).join("") : "" };
};

/**
 * A variable list as one row of the export. It is returned whole while it fits {@link RECORD_ROW_BYTES}: nothing that fits is left out.
 * Above that the longest values are cut to one common length, found so that the row just fits, so every value shorter than it stays whole;
 * entries are dropped from the end only when the names and the frame of the entries are already more than the row may take.
 */
export const fitVariables = (
    variables: ReadonlyArray<{ name: string; value: string }>,
): { truncated: boolean; variables: { name: string; value: string }[] } => {
    const whole = variables.map(({ name, value }) => {
        return { name, value };
    });

    if (jsonBytes(whole) <= RECORD_ROW_BYTES) {
        return { truncated: false, variables: whole };
    }

    // What an entry takes with an empty value (`{"name":"…","value":""}`), and what its value takes as JSON, quotes included.
    const entries = whole.map((entry) => {
        return { ...entry, fixed: jsonBytes({ name: entry.name, value: "" }), size: jsonBytes(entry.value) };
    });
    const kept: typeof entries = [];
    let used = 2;

    for (const entry of entries) {
        const next = used + entry.fixed + (kept.length > 0 ? 1 : 0);

        if (next > RECORD_ROW_BYTES) {
            break;
        }

        used = next;
        kept.push(entry);
    }

    // What the values may take beyond their quotes is shared out evenly among the long ones: short values take what they need first.
    const extras = kept.map((entry) => entry.size - 2).toSorted((a, b) => a - b);
    let left = RECORD_ROW_BYTES - used;
    let cap = Infinity;

    for (const [index, extra] of extras.entries()) {
        const share = Math.floor(left / (extras.length - index));

        if (extra > share) {
            cap = share;

            break;
        }

        left -= extra;
    }

    let truncated = kept.length < entries.length;
    const fitted = kept.map((entry) => {
        const value = fitText(entry.value, cap + 2);

        truncated ||= value.cut;

        return { name: entry.name, value: value.text };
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
        let { cut } = stored;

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
