// A log line is `key=value` pairs separated by spaces. A value is a bare word or a double-quoted string in which \" is a quote, \\ a backslash and \n a line break:
//
//   ts=2026-03-04T05:06:07Z level=warn msg="disk \"/data\" is 91% full" host=a1

export interface LogEntry {
    readonly ts: string;
    readonly level: Level;
    readonly msg: string;
    readonly fields: Readonly<Record<string, string>>;
}

export const LEVELS = ["debug", "info", "warn", "error"] as const;
export type Level = (typeof LEVELS)[number];

export const isLevel = (text: string): text is Level => (LEVELS as readonly string[]).includes(text);

/** Reads a quoted string that starts at `start` (the opening quote). Returns the text and the index after the closing quote, or undefined when it never closes. */
export const readQuoted = (text: string, start: number): { value: string; next: number } | undefined => {
    let value = "";
    for (let index = start + 1; index < text.length; index += 1) {
        const char = text[index];
        if (char === "\\" && index + 1 < text.length) {
            const escaped = text[index + 1];
            value += escaped === "n" ? "\n" : (escaped ?? "");
            index += 1;
        } else if (char === '"') {
            return { value, next: index + 1 };
        } else {
            value += char;
        }
    }
    return undefined;
};

/** Splits a line into its pairs. A word without `=` is ignored. */
export const pairsOf = (line: string): [string, string][] => {
    const pairs: [string, string][] = [];
    let index = 0;
    while (index < line.length) {
        while (line[index] === " ") {
            index += 1;
        }
        const equals = line.indexOf("=", index);
        const space = line.indexOf(" ", index);
        if (equals === -1 || (space !== -1 && space < equals)) {
            index = space === -1 ? line.length : space + 1;
            continue;
        }
        const key = line.slice(index, equals);
        index = equals + 1;
        if (line[index] === '"') {
            const quoted = readQuoted(line, index);
            if (quoted === undefined) {
                return pairs;
            }
            pairs.push([key, quoted.value]);
            index = quoted.next;
        } else {
            const end = line.indexOf(" ", index);
            const stop = end === -1 ? line.length : end;
            pairs.push([key, line.slice(index, stop)]);
            index = stop;
        }
    }
    return pairs;
};

/** Parses a line; undefined when it has no `level` or no `msg`. */
export const parseLine = (line: string): LogEntry | undefined => {
    const fields: Record<string, string> = {};
    for (const [key, value] of pairsOf(line.trim())) {
        fields[key] = value;
    }
    const { ts = "", level = "", msg, ...rest } = fields;
    if (msg === undefined || !isLevel(level)) {
        return undefined;
    }
    return { ts, level, msg, fields: rest };
};
