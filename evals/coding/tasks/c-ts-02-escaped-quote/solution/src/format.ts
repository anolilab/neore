// Output templates: `{level} {msg} from {host|"an unknown host"}`.
//
// `{name}` is replaced by `level`, `ts`, `msg` or a field of the entry; `{name|"text"}` uses text when the entry has no such field (the text may contain \" and \\).
// A name that is not there and has no default renders as an empty string.
import type { LogEntry } from "./parser.ts";

const readDefault = (text: string, start: number): { value: string; next: number } | undefined => {
    let value = "";
    for (let index = start + 1; index < text.length; index += 1) {
        const char = text[index];
        if (char === "\\" && index + 1 < text.length) {
            value += text[index + 1] ?? "";
            index += 1;
        } else if (char === '"') {
            return { value, next: index + 1 };
        } else {
            value += char;
        }
    }
    return undefined;
};

const lookup = (entry: LogEntry, name: string): string | undefined => {
    if (name === "level" || name === "ts" || name === "msg") {
        return entry[name];
    }
    return entry.fields[name];
};

export const render = (template: string, entry: LogEntry): string => {
    let out = "";
    let index = 0;
    while (index < template.length) {
        const open = template.indexOf("{", index);
        if (open === -1) {
            return out + template.slice(index);
        }
        out += template.slice(index, open);
        const bar = template.indexOf("|", open);
        const close = template.indexOf("}", open);
        if (close === -1) {
            return out + template.slice(open);
        }
        if (bar !== -1 && bar < close && template[bar + 1] === '"') {
            const name = template.slice(open + 1, bar);
            const fallback = readDefault(template, bar + 1);
            if (fallback === undefined || template[fallback.next] !== "}") {
                return out + template.slice(open);
            }
            out += lookup(entry, name) ?? fallback.value;
            index = fallback.next + 1;
        } else {
            out += lookup(entry, template.slice(open + 1, close)) ?? "";
            index = close + 1;
        }
    }
    return out;
};

export const DEFAULT_TEMPLATE = "{ts} {level} {msg}";
