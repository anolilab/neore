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
const ONLY_PADDING = /^=*$/u;
const FIELD_NAME = /^[\w.-]+$/u;
/** Fields that say something about the caller and hold no secret (`Token="…", Client="cli", Version="1"`). */
const SETTING = /^(?:account|algorithm|email|lang|locale|org|project|realm|region|tenant|theme|type|user(?:name)?|workspace)$/iu;
/** When it ends and who made it, as in an Azure signature, and a mark that somebody is signed in. */
const SETTING_OF_TOKEN = /^(?:exp|expires|logged_in|se|skn)$/iu;
/** `sentry_version`, `DeviceId`. */
const SETTING_ENDING = /(?:^|[_-])(?:client|device|timestamp|version)$|^(?:client|device|key|project|tenant|user)[_-]?id$/iu;
/** What stands after the colon where the key is before it: a word in place of a password, or a mark of the key's kind (`<key>:fx`). */
const NO_PASSWORD = /^(?:-|api(?:_?key)?|fx|ignored|none|random|unused|x+)?$/iu;
const NUMBER_BEFORE = /^\d{1,19}\|/u;
/** The checksum some keys end in, after a `=`. Only after a name no field has: those of cookies hold digits and are up to some 60 characters long. */
const CHECKSUM = /^[\da-f]{8}$/iu;
const MIN_CHECKED_KEY_CHARS = 100;
const NAME_END = /[&=]/u;
const NOT_HEX = /[^\P{L}a-f]/iu;
/** As long as a short key. */
const MIN_KEY_CHARS = 16;
/** One short word at most, at an end: an agent can know it (`pin:82641937`). */
const WORD_AT_AN_END = /^(?:\p{L}{0,7}\P{L}*|\P{L}*\p{L}{0,7})$/u;
const LETTERS = /\p{L}/gu;
const DIGITS = /\p{Nd}/gu;
/** A value in double quotes is one, with the commas in it. */
const FIELDS = /(?:"[^"]*"|[^",;])+/gu;
const NO_PLAIN_TEXT = /[\P{ASCII}\p{Cc}]/u;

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
        return [{ isSecret: true, text: login.trim() }];
    }

    const password = login.slice(colon + 1).trim();
    // `<key>:` and `<key>:x`: the key is the user name.
    const isKeyFirst = NO_PASSWORD.test(password);

    return [
        { isSecret: true, text: login.trim() },
        { isSecret: isKeyFirst, text: login.slice(0, colon).trim() },
        { isSecret: !isKeyFirst, text: password },
    ];
};

const isSetting = (name: string): boolean => SETTING.test(name) || SETTING_OF_TOKEN.test(name) || SETTING_ENDING.test(name);

/** What stands after a `=`. After something that is no name it is a part only if it is blanked, and then it is held to the rule too: no part is blanked unjudged. */
const partAfter = (field: string, equals: number): HeaderPart[] => {
    const text = field
        .slice(equals + 1)
        .trim()
        .replaceAll('"', "");

    // `abc==` is a value in base64 and no field.
    if (ONLY_PADDING.test(text)) {
        return [];
    }

    const name = field.slice(0, equals).trim().split(SPACES).at(-1)?.split(NAME_END).at(-1) ?? "";

    if (!FIELD_NAME.test(name)) {
        return [{ isSecret: text.length >= MIN_SECRET_CHARS, text }];
    }

    const isChecksum = name.length >= MIN_CHECKED_KEY_CHARS && CHECKSUM.test(text);

    return [{ isSecret: !isChecksum && !isSetting(name), text }];
};

/** The value of a field, and what stands after the last `=` in it where that is long enough to be blanked (`PVEAPIToken=<user>=<key>`). */
const partsOfField = (field: string): HeaderPart[] => {
    const first = field.indexOf("=");
    const last = field.lastIndexOf("=");

    return [
        ...(first === -1 ? [] : partAfter(field, first)),
        ...(last === first ? [] : partAfter(field, last).filter(({ text }) => text.length >= MIN_SECRET_CHARS)),
    ];
};

/** Tokens in a row (`FlyV1 <token>,<token>`), those long enough to be blanked, and one after its number (`12|<token>`). */
const partsOfList = (credential: string, fields: string[]): HeaderPart[] =>
    [
        ...(fields.length > 1 ? fields.map((field) => field.trim().split(SPACES).at(-1) ?? "").filter((text) => text.length >= MIN_SECRET_CHARS) : []),
        credential.replace(NUMBER_BEFORE, ""),
    ]
        .filter((text) => !withoutPadding(text).includes("="))
        .map((text) => {
            return { isSecret: true, text };
        });

/** A login in base64. Without the word `Basic` only one that can be nothing else. */
const loginsOf = (credential: string, isBasic: boolean): string[] => {
    const login = bytesOfBase64(credential);

    if (login === undefined || (!isBasic && (!login.includes(":") || NO_PLAIN_TEXT.test(login)))) {
        return [];
    }

    return [...new Set([login, textOfBytes(login) ?? login])];
};

/** The credentials a header's value carries: whole, without its scheme, without quotes, a login and its parts, and each cookie's or field's value. */
export const partsOfHeader = (value: string): HeaderPart[] => {
    const [scheme = "", ...rest] = value.trim().split(SPACES);
    const credential = rest.join(" ");
    // With the spaces in it as they were typed.
    const asTyped = value.trim().slice(scheme.length).trim();
    const whole = credential === "" ? scheme : asTyped;
    const fields: string[] = value.match(FIELDS) ?? [];

    return [
        ...[value.trim(), asTyped, credential]
            .flatMap((text) => [text, text.replaceAll('"', "").trim()])
            .map((text) => {
                return { isSecret: true, text };
            }),
        ...loginsOf(whole, scheme.toLowerCase() === "basic").flatMap((text) => partsOfLogin(text)),
        // `sso-key <key>:<secret>`.
        ...(whole.includes(":") ? partsOfLogin(whole) : []),
        ...fields.flatMap((field) => partsOfField(field)),
        ...partsOfList(whole, fields),
    ].filter(({ text }) => text !== "");
};

const countOf = (text: string, form: RegExp): number => text.match(form)?.length ?? 0;

/** Whether a text is a number, whatever stands between its digits and whatever short word beside it. Not a key in hex whose few letters happen to stand at one end. */
const isNumberWithWord = (text: string): boolean => {
    const letters = countOf(text, LETTERS);

    return WORD_AT_AN_END.test(text) && countOf(text, DIGITS) > letters && (letters === 0 || text.length < MIN_KEY_CHARS || NOT_HEX.test(text));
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

    return isNumberWithWord(text) || new Set(folded).size < 5 || jumps < 4 || repeatsItself(folded);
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
