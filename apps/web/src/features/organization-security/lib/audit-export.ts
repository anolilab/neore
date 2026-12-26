import type { AuditEntry, AuditParty } from "./describe-audit";

export type AuditExportFormat = "csv" | "json";

const COLUMNS = [
    "time",
    "event",
    "actor_type",
    "actor_id",
    "actor_email",
    "actor_name",
    "subject_id",
    "subject_email",
    "subject_name",
    "from",
    "to",
    "item_id",
    "invited",
    "via_support",
];

/** A cell a spreadsheet would run as a formula. A person chooses their own name, so it can begin with one of these. */
const FORMULA_START = /^[=+\-@\t\r]/u;

const NEEDS_QUOTES = /[",\n\r]/u;

export const csvCell = (value: string): string => {
    const safe = FORMULA_START.test(value) ? `'${value}` : value;

    return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

const partyCells = (party: AuditParty | undefined): string[] => [party?.id ?? "", party?.email ?? "", party?.name ?? ""];

const rowOf = (entry: AuditEntry): string =>
    [
        new Date(entry.at).toISOString(),
        entry.kind,
        entry.actor.type,
        ...partyCells(entry.actor),
        ...partyCells(entry.subject),
        entry.from ?? "",
        entry.to ?? "",
        entry.itemId ?? "",
        entry.invited ?? "",
        entry.viaSupport === true ? "yes" : "",
    ]
        .map((cell) => csvCell(cell))
        .join(",");

/** The file's text. The kinds and words are the stored ones, not translated: a machine reads them, and they are the same in every language. */
export const auditExportText = (entries: ReadonlyArray<AuditEntry>, format: AuditExportFormat): string =>
    format === "csv"
        ? // The mark tells Excel the file is UTF-8, or it breaks every name that is not plain ASCII.
          `\u{FEFF}${[COLUMNS.join(","), ...entries.map((entry) => rowOf(entry))].join("\r\n")}\r\n`
        : `${JSON.stringify(
              entries.map(({ at, ...entry }) => {
                  return { time: new Date(at).toISOString(), ...entry };
              }),
              null,
              2,
          )}\n`;

/** Reads every page up to `before`, oldest last, as the log shows them. */
export const collectAuditEntries = async (
    readPage: (cursor: string | null) => Promise<{ continueCursor: string | null; page: AuditEntry[] }>,
): Promise<AuditEntry[]> => {
    const entries: AuditEntry[] = [];
    let cursor: string | null = null;

    do {
        const { continueCursor, page }: { continueCursor: string | null; page: AuditEntry[] } = await readPage(cursor);

        entries.push(...page);
        cursor = continueCursor;
    } while (cursor !== null);

    return entries;
};
