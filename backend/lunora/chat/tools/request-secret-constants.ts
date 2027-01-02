/**
 * The `requestSecret` tool's name, limits and types (`request-secret.ts`), apart
 * from the tools themselves so the run, claim and procedure code can import them
 * without loading the agent client.
 */
export const REQUEST_SECRET_TOOL_NAME = "requestSecret";

export const SAVE_SECRET_AS_PROVIDER_KEY_TOOL_NAME = "saveSecretAsProviderKey";

export const SET_MCP_SERVER_SECRET_TOOL_NAME = "setMcpServerSecret";

export const SECRET_LABEL_MAX = 120;

export const SECRET_PURPOSE_MAX = 300;

export const SECRET_SERVER_NAME_MAX = 200;

export const SECRET_HEADER_NAME_MAX = 100;

/** A provider key is capped like the settings page caps one (`MAX_LENGTH.short`); a header value like a stored MCP header (`MAX_LENGTH.long`). */
export const SECRET_PROVIDER_KEY_MAX = 500;

/** Marks the resume answer of a card with fields: the JSON of `{ name: reference }` follows it. A reference never starts with it. */
export const REFS_ANSWER_PREFIX = "refs:";

export const SECRET_HEADER_VALUE_MAX = 10_000;

/** How long a saved value waits for the agent to use it, at most: it is also dropped when the reply that received it ends. */
export const SECRET_TTL_MS = 24 * 60 * 60 * 1000;

/** The longest ref a consumer accepts; a ref is `sec_` plus 32 base64url characters. */
export const SECRET_REF_MAX = 64;

/** The providers the settings page takes a key for (`api-keys-settings.tsx`'s `AI_PROVIDERS`). */
export const SECRET_PROVIDERS = ["openrouter", "groq", "xai", "requesty", "anthropic", "openai"] as const;

/** Whose key it is, as the settings page names it. Not the model registry's display name, which is the maker of a model the provider serves. */
const SECRET_PROVIDER_NAMES: Record<string, string> = {
    anthropic: "Anthropic",
    groq: "Groq",
    openai: "OpenAI",
    openrouter: "OpenRouter",
    requesty: "Requesty",
    xai: "xAI",
} satisfies Record<(typeof SECRET_PROVIDERS)[number], string>;

export const secretProviderName = (provider: string): string => SECRET_PROVIDER_NAMES[provider] ?? provider;

/** An HTTP header field name (RFC 9110 token). */
export const SECRET_HEADER_NAME_RE = /^[\w!#$%&'*+.^`|~-]+$/u;

/** Headers the transport owns: a secret must not set them (they would redirect the request, smuggle a cookie or break its framing). */
const FORBIDDEN_HEADERS = new Set(["connection", "content-length", "cookie", "host", "transfer-encoding", "upgrade"]);

/** Whether `name` is a header the transport owns — `Host`, `Cookie`, `Connection`, `Transfer-Encoding`, `Content-Length`, `Upgrade` and every `Proxy-*`. */
export const isForbiddenSecretHeader = (name: string): boolean => {
    const lower = name.toLowerCase();

    return FORBIDDEN_HEADERS.has(lower) || lower.startsWith("proxy-");
};

/** A header value that could end the header and start another (CR, LF), that no server accepts (NUL), or that is not a ByteString (above U+00FF, which the `Headers` constructor throws on). */
export const SECRET_HEADER_VALUE_FORBIDDEN_RE = /[\0\n\r\u{100}-\u{10FFFF}]/u;

const isLineBreak = (character: string | undefined): boolean => character === "\n" || character === "\r";

/**
 * A secret as the person typed it: every client and the server take it through this and nothing else, because a password can start or end
 * with a space. Only line breaks at its ends go, which nobody can type in a one-line field: they come along with a paste.
 */
export const asTypedSecret = (value: string): string => {
    let start = 0;
    let end = value.length;

    while (start < end && isLineBreak(value[start])) {
        start += 1;
    }

    while (end > start && isLineBreak(value[end - 1])) {
        end -= 1;
    }

    return value.slice(start, end);
};

/** What the model is told when the user declines to give the secret. */
export const SECRET_DECLINED_REASON =
    "The user declined to provide the secret. Do not ask again unless they bring it up; continue without it or suggest they add it in Settings.";

/**
 * Where a secret goes. A header's `url` is not part of the model's call: it is the address of the named server
 * when the user answered, recorded so the value goes to that server and not to another that took the name later.
 */
export type SecretUse = { header: string; kind: "mcp_header"; server: string; url?: string } | { kind: "provider_key"; provider: string };

/** The most fields one card asks for. */
export const SECRET_FIELDS_MAX = 5;

/** A field's key in the result the model reads (`{ refs: { username: "sec_…" } }`). */
export const SECRET_FIELD_NAME_RE = /^[A-Za-z][\w-]{0,39}$/u;

export const SECRET_FORMAT_PREFIX_MAX = 64;

/** `error.data.code` of the refusal when a value does not fit the format the request declared; `error.data.field` is the field's index. */
export const SECRET_FORMAT_INVALID = "SECRET_FORMAT_INVALID";

/** `error.data.code` of the refusal of a header's value that could not be kept from a coding agent (`lib/header-secret.ts`); `error.data.field` as above, on a card. */
export const SECRET_HEADER_WEAK = "SECRET_HEADER_WEAK";

/** What a value must look like before it is stored. Declared by the tool, checked on the card and again on the server. */
export interface SecretFormat {
    minLength?: number;
    prefix?: string;
}

/** One secret of a card that asks for several; each is stored as its own secret, behind its own reference. */
export interface SecretField {
    format?: SecretFormat;
    label: string;
    name: string;
    use: SecretUse;
}

/** A single request names its destination in `use`; one that asks for several secrets lists `fields` instead. */
export interface RequestSecretInput {
    fields?: SecretField[];
    format?: SecretFormat;
    label: string;
    purpose?: string;
    use?: SecretUse;
}

/** Why a value does not fit its format, or `undefined` when it does. The value is never part of the answer. */
export const secretFormatProblem = (value: string, format: SecretFormat | undefined): "min_length" | "prefix" | undefined => {
    if (format?.prefix !== undefined && !value.startsWith(format.prefix)) {
        return "prefix";
    }

    return format?.minLength !== undefined && value.length < format.minLength ? "min_length" : undefined;
};

/** What the model reads: references and a status, never the value. A card with `fields` answers with `refs` keyed by field name. */
export type RequestSecretOutput =
    | { message: string; status: "unavailable" }
    | { ref: string; status: "saved" }
    | { refs: Record<string, string>; status: "saved" };

/** Why a reference could not be used. */
export type SecretFailure = "abandoned" | "destination_missing" | "expired" | "not_found" | "unreadable" | "used" | "wrong_run" | "wrong_use";

export const SECRET_FAILURE_MESSAGES: Record<SecretFailure, string> = {
    abandoned: "The user moved on from the pause that held that reference, so it was dropped. Ask the user again with requestSecret.",
    destination_missing:
        "The destination the user approved no longer exists as they approved it. Tell the user; the reference stays valid until this reply ends.",
    expired: "That reference has expired. Ask the user again with requestSecret.",
    not_found: "No such reference. Ask the user with requestSecret.",
    unreadable: "The stored value could not be read. Ask the user again with requestSecret.",
    used: "That reference was already used, or its reply has ended. Ask the user again with requestSecret.",
    wrong_run: "That reference can only be used in a reply the owner of the chat started. Ask the owner.",
    wrong_use: "That reference was requested for a different destination.",
};

/** `error.data.code` of the refusal when the saved MCP server's address is no longer the one the card showed; the card words it and reloads the address. */
export const SECRET_SERVER_MOVED = "SECRET_SERVER_MOVED";
