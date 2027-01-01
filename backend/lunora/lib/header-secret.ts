/**
 * What of a header's value is a credential, and whether it can be kept from a coding agent that reads the server's answers. Both are decided on the same parts: the
 * proxy blanks each of them (`acp/mcp-proxy.ts#withoutCredentials`), and a secret of which one could not be blanked, or could be guessed, is not taken
 * (`chat/lib/request-secret-claim.ts`, `chat/composer-secret.ts`).
 */

/**
 * A part shorter than this is not blanked. Blanking it could garble a result, and would tell it: an agent that has a tool repeat every number of four digits sees which
 * one is gone.
 */
export const MIN_SECRET_CHARS = 8;

/** One part of a header's value. `isSecret` is false for what stands beside a secret, such as the user name of a login: it is blanked when it is long enough. */
export interface HeaderPart {
    isSecret: boolean;
    text: string;
}

const SPACES = /\s+/u;
const FIELD_END = /[,;]/u;
const ONLY_PADDING = /^=*$/u;
const FIELD_NAME = /^[\w-]+$/u;
/** Fields that say something about the caller and hold no secret (`Token="…", Client="cli", Version="1"`). */
const SETTING = /^(?:algorithm|email|lang|realm|region|tenant|timestamp|user(?:name)?)$/iu;
/** `sentry_version`, `keyId`. */
const SETTING_ENDING = /(?:^|[_-])(?:client|device|version)$|^(?:client|key|tenant|user)[_-]?id$/iu;
/** What services that take the key as the user name have people type as the password. */
const NO_PASSWORD = /^(?:none|unused|x)?$/iu;
/** No letter but those of one short word at an end, which an agent can know: `82641937`, `12,345,678`, `pin:82641937`. */
const NUMBER_WITH_WORD = /^(?:\p{L}{0,7}\P{L}*|\P{L}*\p{L}{0,7})$/u;

/** The bytes of a text in base64, one character each; undefined where it is none. Takes the URL alphabet too. */
export const bytesOfBase64 = (text: string): string | undefined => {
    try {
        return atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    } catch {
        return undefined;
    }
};

/** Bytes, one character each, read as UTF-8; undefined where they are none. */
const textOfBytes = (bytes: string): string | undefined => {
    try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes, (byte) => byte.codePointAt(0) ?? 0));
    } catch {
        return undefined;
    }
};

export const withoutPadding = (text: string): string => {
    let end = text.length;

    while (end > 0 && text[end - 1] === "=") {
        end -= 1;
    }

    return text.slice(0, end);
};

const partsOfLogin = (login: string): HeaderPart[] => {
    const colon = login.indexOf(":");

    if (colon === -1) {
        return [{ isSecret: true, text: login }];
    }

    const password = login.slice(colon + 1);
    // `<key>:` and `<key>:x`: the key is the user name.
    const isKeyFirst = NO_PASSWORD.test(password);

    return [
        { isSecret: true, text: login },
        { isSecret: isKeyFirst, text: login.slice(0, colon) },
        { isSecret: !isKeyFirst, text: password },
    ];
};

/** What stands after a `=`. After something that is no name it is a part only if it is blanked, and then it is held to the rule too: no part is blanked unjudged. */
const partsOfField = (field: string): HeaderPart[] => {
    const equals = field.indexOf("=");
    const text = field
        .slice(equals + 1)
        .trim()
        .replaceAll('"', "");

    // `abc==` is a value in base64 and no field.
    if (equals === -1 || ONLY_PADDING.test(text)) {
        return [];
    }

    const name = field.slice(0, equals).trim().split(SPACES).at(-1) ?? "";

    return [{ isSecret: FIELD_NAME.test(name) ? !SETTING.test(name) && !SETTING_ENDING.test(name) : text.length >= MIN_SECRET_CHARS, text }];
};

/** The credentials a header's value carries: whole, without its scheme, a `Basic` login and its parts, and each cookie's or field's value. */
export const partsOfHeader = (value: string): HeaderPart[] => {
    const [scheme = "", ...rest] = value.trim().split(SPACES);
    const credential = rest.join(" ");
    const login = scheme.toLowerCase() === "basic" ? bytesOfBase64(credential) : undefined;
    const logins = login === undefined ? [] : new Set([login, textOfBytes(login) ?? login]);

    return [
        { isSecret: true, text: value.trim() },
        { isSecret: true, text: credential },
        ...[...logins].flatMap((text) => partsOfLogin(text)),
        ...value.split(FIELD_END).flatMap((field) => partsOfField(field)),
    ].filter(({ text }) => text !== "");
};

/** Whether a text is one short piece over and over. */
const repeatsItself = (text: string): boolean => {
    for (let length = 1; length < MIN_SECRET_CHARS && length * 2 <= text.length; length += 1) {
        if (text.startsWith(text.slice(0, -length), length)) {
            return true;
        }
    }

    return false;
};

/**
 * Whether an agent could find a text by having a tool repeat guesses, of which the right one comes back blanked: a hundred answers hold every number of eight digits.
 * Digits with no more than a short word beside them, fewer than five different characters, a short piece over and over, or runs such as `abcd1234`. It knows no words: `password` passes.
 */
const isGuessable = (text: string): boolean => {
    const folded = text.toLowerCase();
    let jumps = 0;

    for (let index = 1; index < folded.length; index += 1) {
        jumps += Math.abs((folded.codePointAt(index) ?? 0) - (folded.codePointAt(index - 1) ?? 0)) > 1 ? 1 : 0;
    }

    return NUMBER_WITH_WORD.test(text) || new Set(folded).size < 5 || jumps < 4 || repeatsItself(folded);
};

/** Whether a header's value has a secret part that could not be kept from a coding agent: too short to blank, or one it could guess. */
export const isWeakHeaderSecret = (value: string): boolean => {
    const secrets = partsOfHeader(value).filter(({ isSecret }) => isSecret);

    return (
        secrets.length === 0 ||
        secrets.some(({ text }) => {
            const measured = withoutPadding(text);

            return measured.length < MIN_SECRET_CHARS || isGuessable(measured);
        })
    );
};
