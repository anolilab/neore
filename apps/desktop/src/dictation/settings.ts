import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { writeFileAtomicSync } from "../atomic-file";

/** What the recogniser may be told to listen for: the nine languages the speech benchmark covers (Appendix A), and detection. */
export const LANGUAGES = ["auto", "en", "de", "es", "fr", "it", "pl", "pt", "ja", "zh"] as const;

export type Language = (typeof LANGUAGES)[number];

export const isLanguage = (value: unknown): value is Language => LANGUAGES.includes(value as Language);

/** At most this many words, each at most this long (letters), and the prompt they make at most this long: bounds what the helper is primed with. */
export const MAX_WORDS = 50;
export const MAX_WORD_LENGTH = 40;
export const MAX_PROMPT_LENGTH = 400;

/** A comma or a line break ends a word; the same set of characters is what separates them in the prompt (`, `). */
const WORD_SEPARATORS = /[\n\r,\u{2028}\u{2029}]+/u;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const WHITESPACE_RUNS = /\s+/gu;

/**
 * The person's own words, cleaned: split on commas and line breaks, control characters turned into spaces, spaces collapsed, empty and
 * overlong words and repeats dropped, and the list cut at the word limit and at the prompt's total length. Anything that is not a list of
 * strings yields an empty list. The stored list is exactly the list that is used, so what the settings window shows is what the helper hears.
 */
export const normalizeWords = (input: unknown): string[] => {
    if (!Array.isArray(input)) {
        return [];
    }

    const words: string[] = [];
    const seen = new Set<string>();
    let promptLength = 0;
    const pieces = input.filter((entry): entry is string => typeof entry === "string").flatMap((entry) => entry.split(WORD_SEPARATORS));

    for (const piece of pieces) {
        const word = piece.replaceAll(CONTROL_CHARACTERS, " ").replaceAll(WHITESPACE_RUNS, " ").trim();

        if (word !== "" && !seen.has(word) && [...word].length <= MAX_WORD_LENGTH) {
            const next = promptLength + (words.length === 0 ? 0 : ", ".length) + word.length;

            if (words.length >= MAX_WORDS || next > MAX_PROMPT_LENGTH) {
                return words;
            }

            words.push(word);
            seen.add(word);
            promptLength = next;
        }
    }

    return words;
};

export interface DictationSettings {
    /** Opt-in: absent or anything but `true` means off. */
    enabled: boolean;
    language: Language;
    /** The chosen model id, or `undefined` for this machine's default. */
    model: string | undefined;
    /** Names and terms the recogniser is primed with so it spells them right. Local only: they live in this file and nowhere else. */
    words: ReadonlyArray<string>;
}

export const DEFAULT_SETTINGS: DictationSettings = { enabled: false, language: "auto", model: undefined, words: [] };

/** What a caller may change. Every field is checked; a bad one is a refusal, never a stored value. */
export type SettingsUpdate = Partial<DictationSettings>;

/** Anything but a plain object yields the defaults, and each field falls back on its own: one bad value never turns the switch on. */
export const parseSettings = (raw: string | undefined, knownModels: ReadonlySet<string>): DictationSettings => {
    let data: unknown;

    try {
        data = raw === undefined ? undefined : JSON.parse(raw);
    } catch {
        return DEFAULT_SETTINGS;
    }

    if (typeof data !== "object" || data === null) {
        return DEFAULT_SETTINGS;
    }

    const { enabled, language, model, words } = data as Record<string, unknown>;

    return {
        enabled: enabled === true,
        language: isLanguage(language) ? language : DEFAULT_SETTINGS.language,
        model: typeof model === "string" && knownModels.has(model) ? model : undefined,
        words: normalizeWords(words),
    };
};

/** The one validation of an update that came over IPC. Throws on anything unexpected, so nothing half-valid is applied. */
export const parseUpdate = (payload: unknown, knownModels: ReadonlySet<string>): SettingsUpdate => {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw new TypeError("dictation settings: an update must be an object");
    }

    const update: SettingsUpdate = {};

    for (const [key, value] of Object.entries(payload)) {
        if (key === "enabled" && typeof value === "boolean") {
            update.enabled = value;
        } else if (key === "language" && isLanguage(value)) {
            update.language = value;
        } else if (key === "model" && typeof value === "string" && knownModels.has(value)) {
            update.model = value;
        } else if (key === "words" && Array.isArray(value) && value.every((word) => typeof word === "string")) {
            update.words = normalizeWords(value);
        } else {
            throw new TypeError(`dictation settings: unexpected ${key}`);
        }
    }

    return update;
};

export interface SettingsStore {
    get: () => DictationSettings;
    update: (update: SettingsUpdate) => DictationSettings;
}

/**
 * The settings file under app data, read once and kept; every change is written at once (temp file, then rename, like the window state).
 * Local only: nothing here goes to the backend.
 */
export const createSettingsStore = (file: string, knownModels: ReadonlySet<string>): SettingsStore => {
    let current: DictationSettings;

    try {
        current = parseSettings(readFileSync(file, "utf8"), knownModels);
    } catch {
        current = DEFAULT_SETTINGS;
    }

    return {
        get: () => current,
        update: (update) => {
            const next = { ...current, ...update, words: normalizeWords(update.words ?? current.words) };

            mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
            writeFileAtomicSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
            current = next;

            return current;
        },
    };
};
