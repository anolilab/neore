/**
 * What an imported MCP server's name and address must look like before they are saved as a draft.
 *
 * The page is untrusted, so the checks the computer already made (`packages/device-core/src/mcp_import/address.rs`) are made
 * again here, over the raw string and in the same order: a possible key anywhere in the address, a private or non-`https`
 * address, a name that could pass for a reserved one. Nothing in an address is expanded or resolved.
 */
import { cutText } from "../../lib/cut-text";
import { hostSpelling } from "../../lib/url-host";

/** Longest server name kept, in characters. */
const MAX_IMPORT_NAME_CHARS = 64;
const MAX_URL_BYTES = 2048;
const MAX_PORT = 65_535;
const MAX_PORT_DIGITS = 5;
const KEY_MIN_LENGTH = 20;

export type AddressRefusal = "bad_address" | "may_carry_key" | "needs_computer";

// Control, bidirectional-override, zero-width, tag, variation-selector and filler characters, which can make a name read as something it is not.
/* eslint-disable no-control-regex, no-misleading-character-class -- the point is to match control and combining characters */
const HIDDEN =
    /[\u{0}-\u{1F}\u{7F}-\u{9F}\u{AD}\u{34F}\u{61C}\u{115F}\u{1160}\u{180E}\u{200B}-\u{200F}\u{2028}-\u{202E}\u{2060}-\u{206F}\u{3164}\u{FE00}-\u{FE0F}\u{FEFF}\u{E0000}-\u{E007F}]/gu;
/* eslint-enable no-control-regex, no-misleading-character-class */
const NOT_NAME_CHARACTER = /[^a-z0-9]/gi;
const KEY_CHARACTERS = /^[\w-]+$/;
const LETTER = /[a-z]/i;
const DIGIT = /\d/;
const OUTSIDE_TOKEN = /[^\w-]/g;
const PRINTABLE_ASCII = /^[\u{21}-\u{7E}]*$/u;
const NOT_A_PORT = /\D/;
const HOST_CHARACTERS = /^[\da-z.-]+$/;
const ALL_DIGITS = /^\d+$/;
const MAX_OCTET_DIGITS = 3;
const DELIMITER = /[/?#]/;
const QUERY_OR_FRAGMENT = /[?#]/;
const REFERENCE = /\$[{A-Z_]/i;
const PRIVATE_SUFFIXES = ["localhost", "local", "internal", "lan", "home", "corp", "intranet", "private", "home.arpa", "localdomain"];

/** `raw` without hidden characters and surrounding blanks, at most {@link MAX_IMPORT_NAME_CHARS} characters. */
export const cleanImportName = (raw: string): string => [...raw.replaceAll(HIDDEN, "").trim()].slice(0, MAX_IMPORT_NAME_CHARS).join("").trim();

/**
 * The form two names are compared in: every character outside `a-z0-9` replaced as a run does when it names a server's tools
 * (`mcpRuntimeToolName`), then lowercased and cut, which is stricter than the run so two names that differ only in case or
 * punctuation cannot both be saved.
 */
export const importNameKey = (name: string): string => cutText(name.replaceAll(NOT_NAME_CHARACTER, "_").toLowerCase(), MAX_IMPORT_NAME_CHARS);

const PROTOTYPE_PROPERTIES = new Set([
    "__proto__",
    "constructor",
    "hasownproperty",
    "isprototypeof",
    "propertyisenumerable",
    "prototype",
    "tolocalestring",
    "tostring",
    "valueof",
]);

/** Names the plugin servers use (`p_<slug>`), and the properties every object has, which later code keys by name. */
export const isReservedImportName = (name: string): boolean => {
    const lower = name.toLowerCase();

    return lower.startsWith("p_") || PROTOTYPE_PROPERTIES.has(lower);
};

/** A path segment or host label that may be a key: 20 or more of `A-Z a-z 0-9 _ -`, at least one letter and one digit. */
export const keyLike = (part: string): boolean => part.length >= KEY_MIN_LENGTH && KEY_CHARACTERS.test(part) && LETTER.test(part) && DIGIT.test(part);

const privateName = (host: string): boolean => !host.includes(".") || PRIVATE_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));

const privateV4 = ([a = 0, b = 0, c = 0]: ReadonlyArray<number>): boolean =>
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224;

/** The host and port of an authority without userinfo; `host` is undefined for an IPv6 literal, which is only ever for this computer. */
const splitHostPort = (hostPort: string, refusals: Set<AddressRefusal>): { host?: string; port?: string } => {
    if (hostPort.startsWith("[")) {
        refusals.add("needs_computer");

        const close = hostPort.indexOf("]");
        const after = close === -1 ? undefined : hostPort.slice(close + 1);

        if (after === undefined || (after !== "" && !after.startsWith(":"))) {
            refusals.add("bad_address");

            return {};
        }

        return after === "" ? {} : { port: after.slice(1) };
    }

    const colon = hostPort.lastIndexOf(":");

    return colon === -1 ? { host: hostPort } : { host: hostPort.slice(0, colon), port: hostPort.slice(colon + 1) };
};

/** Judges a lowercased host: its form, whether it is an address of a private network, and whether a label may be a key. */
const judgeHost = (host: string, refusals: Set<AddressRefusal>): void => {
    const labels = host.split(".");
    const last = labels.at(-1) ?? "";

    if (host === "" || labels.includes("") || !HOST_CHARACTERS.test(host)) {
        refusals.add("bad_address");
    } else if (ALL_DIGITS.test(last) || last.startsWith("0x")) {
        // Numeric forms (`2130706433`, `0x7f.1`) are read by some stacks as an address: only the plain dotted form is accepted.
        const octets = labels.every((label) => label.length <= MAX_OCTET_DIGITS && ALL_DIGITS.test(label) && (label === "0" || !label.startsWith("0")))
            ? labels.map(Number)
            : [];

        if (octets.length !== 4 || octets.some((octet) => octet > 255)) {
            refusals.add("bad_address");
        } else if (privateV4(octets)) {
            refusals.add("needs_computer");
        }
    } else if (privateName(host)) {
        refusals.add("needs_computer");
    }

    if (labels.some((label) => keyLike(label))) {
        refusals.add("may_carry_key");
    }
};

/** Whether `raw` holds a reference a tool would expand, a character outside printable ASCII, a backslash, or is too long. */
const unreadable = (raw: string): boolean => REFERENCE.test(raw) || !PRINTABLE_ASCII.test(raw) || raw.length > MAX_URL_BYTES || raw.includes("\\");

/** `text` cut at its first character matching `delimiter`: what comes before, and the rest (empty when there is none). */
const splitAt = (text: string, delimiter: RegExp): [string, string] => {
    const at = text.search(delimiter);

    return at === -1 ? [text, ""] : [text.slice(0, at), text.slice(at)];
};

const badPort = (port: string): boolean => port === "" || port.length > MAX_PORT_DIGITS || NOT_A_PORT.test(port) || Number(port) > MAX_PORT;

/**
 * Sorts an address. `ok` carries the normalised address of a public `https` server with nothing in it that could be a key;
 * otherwise the reason, the first that applies in the order bad address, may carry a key, needs the computer.
 */
export const classifyImportUrl = (raw: string): { ok: true; url: string } | { code: AddressRefusal; ok: false } => {
    const separator = raw.indexOf("://");
    const scheme = raw.slice(0, Math.max(separator, 0)).toLowerCase();

    if (separator === -1 || (scheme !== "https" && scheme !== "http") || unreadable(raw)) {
        return { code: "bad_address", ok: false };
    }

    const refusals = new Set<AddressRefusal>();
    const rest = raw.slice(separator + 3);
    const [authority, tail] = splitAt(rest, DELIMITER);

    if (scheme === "http") {
        refusals.add("needs_computer");
    }

    if (authority.includes("@")) {
        refusals.add("may_carry_key");
    }

    const { host, port } = splitHostPort(authority.slice(authority.lastIndexOf("@") + 1), refusals);
    const lowered = host === undefined ? undefined : hostSpelling(host);

    if (port !== undefined && badPort(port)) {
        refusals.add("bad_address");
    }

    if (lowered !== undefined) {
        judgeHost(lowered, refusals);
    }

    const [path, afterPath] = splitAt(tail, QUERY_OR_FRAGMENT);

    if (afterPath !== "") {
        refusals.add("may_carry_key");
    }

    // A segment without the characters a key can hide behind (`.`, `=`, `%`, `;`, `:`), so `a1b2.c3d4...` reads as the one string it is.
    if (path.split("/").some((segment) => keyLike(segment.replaceAll(OUTSIDE_TOKEN, "")))) {
        refusals.add("may_carry_key");
    }

    for (const code of ["bad_address", "may_carry_key", "needs_computer"] as const) {
        if (refusals.has(code)) {
            return { code, ok: false };
        }
    }

    return { ok: true, url: `https://${lowered ?? ""}${port ? `:${port}` : ""}${path}` };
};

/**
 * An address spelt for comparison with another: scheme, host, port, path and query, the host lowercased and without a trailing dot. Never
 * throws, because a saved address can be anything an older version accepted.
 */
export const comparableUrl = (url: string): string => {
    try {
        const parsed = new URL(url);

        return `${parsed.protocol}//${hostSpelling(parsed.hostname)}${parsed.port ? `:${parsed.port}` : ""}${parsed.pathname}${parsed.search}`;
    } catch {
        return url;
    }
};
