/**
 * The time a memory question asks about, read from its words without a model call: "last week", "tomorrow", "in May",
 * "im Dezember", "in 2023", "on 3 December", "2026-12-03", "between 2026-12-03 and 2026-12-10", "since May", "bis
 * Dezember", "the last week of December", "Anfang Juni". Pure: the phrase is read from the text alone, and resolved
 * against the user's local day (`YYYY-MM-DD`), never the clock. A text naming no time it knows has no window, and the
 * ranking is unchanged.
 *
 * English and German. Each language is one `Lexicon`; another is one more entry in `LEXICONS`. Words are compared
 * lowercased (the retrieval cache lowercases the text), so a month that is also a word (`may`, `march`) counts only
 * beside a preposition, a day number or a year. Weeks start on Monday.
 */

/**
 * Local days `YYYY-MM-DD`, both inclusive. A range open at one side ("before December", "after May") has `OPEN_START`
 * or `OPEN_END` there: compared as text they lie before and after every day, and the span is far wider than any
 * date-only grant allows.
 */
export interface Span {
    end: string;
    start: string;
}

/** The start of a range open towards the past ("before December"). */
export const OPEN_START = "0000-01-01";

/** The end of a range open towards the future ("after December"). */
export const OPEN_END = "9999-12-31";

/** The asked times, one span per phrase ("3 December or 5 December" is two days, not three), and the day they were read on. */
export interface TimeWindow {
    /** The question asks about the time alone ("what is coming up tomorrow"): it has no word the lexicons do not know. */
    onlyTime?: boolean;
    spans: Span[];
    today: string;
}

type Shift = -1 | 0 | 1;
type Unit = "month" | "week" | "year";
type Tense = "future" | "past" | undefined;
/** A range word before a time: the days before it, after it, from it to today, or from today to its end. */
type Bound = "after" | "before" | "since" | "until";
/** Part of a month: days 1–10, 11–20, 21 to the end (`Anfang`, `Mitte`, `Ende`), or its first or last seven days. */
type Part = "early" | "firstWeek" | "lastWeek" | "late" | "mid";

/** A time phrase before it is resolved against a day. */
export type TimePhrase =
    /**
     * `yearShift`: a relative year beside the month ("in May last year"), counted from today's year. `nearest`: a shift
     * word before it ("next May", "letzten Mai"), the first such month after today or the last before it. `part`: the
     * part of the month asked ("Ende Mai"), of the month the other fields name. `bound`: a range word before a month, a
     * day or a year ("since May"). `between`: the days from one time to another (`between` two ISO dates, `from X
     * until Y`).
     */
    {
        /** The question's other phrases ("today or tomorrow"), each a span of its own. */
        also?: TimePhrase[];
        onlyTime?: boolean;
    } & (
        | { bound: Bound; kind: "bound"; of: TimePhrase }
        | { day?: number; kind: "date"; month: number; nearest?: Shift; part?: Part; tense: Tense; year?: number; yearShift?: Shift }
        | { days: number; kind: "offset" }
        | { from: TimePhrase; kind: "between"; to: TimePhrase }
        | { kind: "relative"; shift: Shift; unit: Unit }
        | { kind: "year"; year: number }
    );

interface Lexicon {
    /** Words after a number of days that count back (`3 days ago`). */
    agoAfter: string[];
    /** Words before a number of days that count back (`vor 3 Tagen`). */
    agoBefore: string[];
    /** Words before a number of days that count ahead (`in 3 days`). */
    ahead: string[];
    /** Question and agenda words: a question of only these and time words asks about the time alone. */
    asking: string[];
    /** The word before the first of two ISO dates that reads the days from one to the other (`between X and Y`). */
    between: string[];
    /** Range words before a month, a day or a year (`since May`, `bis Dezember`); each also a lead. */
    bounds: Record<string, Bound>;
    /**
     * A day word, and the words right before it that make it something else (`guten Morgen` is no tomorrow), or an
     * adjective of `adjectives` (by its stem: `früh` is `frühen`, `ganz` is `den ganzen`) right before it.
     */
    days: Record<string, { adjectives?: string[]; blockedAfter?: string[]; offset: number }>;
    dayUnits: string[];
    /** Words of a question about what will be (a month without a year is then the next one). */
    future: string[];
    /** A future form no list can hold, the word at `index` of the question. */
    futureForm?: (index: number, words: ReadonlyArray<string>) => boolean;
    /** Words that mark the next word as a month or a year: a preposition. */
    leads: string[];
    months: string[][];
    numbers: Record<string, number>;
    /** The words before a month that ask for part of it (`last week of`, `Anfang`), spaced as one key. */
    parts: Record<string, Part>;
    /** Words of a question about what was (a month without a year is then the latest one). */
    past: string[];
    /** A past cue no list can hold (a regular `-ed` verb after `I`, `last` before a time), the word at `index` of the question. */
    pastForm?: (index: number, words: ReadonlyArray<string>) => boolean;
    /** The words that end a range a word of `rangeStarts` opened: `from X until Y`, `vom 3. bis 10. Dezember`. */
    rangeEnds: string[];
    /** The words that open a range from one time to another: `from`, `vom`. */
    rangeStarts: string[];
    shifts: Record<string, Shift>;
    /** Three words for two days off: `day after tomorrow`, `day before yesterday`. */
    twoDays?: Record<string, number>;
    units: Record<string, Unit>;
    /** Words that mark the next number as a year (`in 2023`); fewer than `leads`, so `an essay of 2050 words` is no year. */
    yearLeads: string[];
}

/** German adjectives in each of their endings: `letzte`, `letzten`, `letzter`, `letztes`, `letztem`. */
const inflected = (stems: [string, Shift][]): Record<string, Shift> =>
    Object.fromEntries(stems.flatMap(([stem, shift]) => ["e", "en", "er", "es", "em"].map((ending) => [`${stem}${ending}`, shift])));

/** Month names, a space between months and a comma between the names of one: `januar,jänner februar …`. */
const monthsOf = (names: string): string[][] => names.split(" ").map((month) => month.split(","));

const ENGLISH_MONTHS = monthsOf("january february march april may june july august september october november december");
const GERMAN_MONTHS = monthsOf("januar,jänner februar märz,maerz april mai juni juli august september oktober november dezember");

/**
 * `last` and `letzte` mark the past only right before a time (`last week`, `letzten Dezember`, `letzte Nacht`): `the
 * last meeting in December` and `die letzte Veranstaltung im Dezember` are the final ones, still ahead.
 */
const LAST_BEFORE_TIME = {
    english: new Set([
        ..."week weekend month year night spring summer autumn fall winter monday tuesday wednesday thursday friday saturday sunday".split(" "),
        ...ENGLISH_MONTHS.flat(),
    ]),
    german: new Set([
        ..."woche wochenende monat monats jahr jahres nacht frühling frühjahr sommer herbst winter montag dienstag mittwoch donnerstag freitag samstag sonnabend sonntag".split(
            " ",
        ),
        ...GERMAN_MONTHS.flat(),
    ]),
};

/** The words before a participle that make it the perfect (`have I booked`) or the passive (`am I booked`). */
const ENGLISH_AUXILIARIES = new Set(["am", "are", "had", "has", "have", "is", "was", "were"]);

const ENGLISH: Lexicon = {
    agoAfter: ["ago"],
    agoBefore: [],
    ahead: ["in"],
    asking: "what whats s is are am was were i me my do did does doing have has had on up at the a for to be there anything any and or happening happen going scheduled schedule agenda appointment appointments meeting meetings event events".split(
        " ",
    ),
    between: ["between"],
    bounds: { after: "after", before: "before", since: "since", until: "until" },
    days: { today: { offset: 0 }, tomorrow: { offset: 1 }, tonight: { offset: 0 }, yesterday: { offset: -1 } },
    dayUnits: ["day", "days"],
    future: ["will", "plan", "plans", "planned", "planning", "upcoming", "coming", "next", "scheduled", "schedule", "agenda"],
    // `going to`, never `what was going on`.
    futureForm: (index, words) => words[index] === "going" && words[index + 1] === "to",
    leads: ["in", "on", "during", "for", "of", "since", "until", "by", "from", "before", "after"],
    months: ENGLISH_MONTHS,
    numbers: { a: 1, eight: 8, five: 5, four: 4, nine: 9, one: 1, seven: 7, six: 6, ten: 10, three: 3, two: 2 },
    parts: { "first week in": "firstWeek", "first week of": "firstWeek", "last week in": "lastWeek", "last week of": "lastWeek" },
    past: ["did", "was", "were", "had", "went", "ago", "saw"],
    // `last` before a time (`LAST_BEFORE_TIME`), and the simple past only: `I booked`, `where I lived`, `what happened`. A participle after have/has/had is the perfect
    // (`what have I booked for December` asks of a booking ahead), one after am/is/are/was/were the passive (`am I
    // booked for December`); neither sets a tense. `I need` is no `-ed` verb.
    pastForm: (index, words) => {
        const [word, before, beforeThat] = [words[index]!, words[index - 1], words[index - 2]];

        if (word === "last") {
            return LAST_BEFORE_TIME.english.has(words[index + 1] ?? "");
        }

        if ([before, beforeThat].some((auxiliary) => auxiliary !== undefined && ENGLISH_AUXILIARIES.has(auxiliary))) {
            return false;
        }

        const regular = (before === "i" || before === "we") && word.length >= 4 && word.endsWith("ed") && !word.endsWith("eed");

        return regular || ["bought", "happened", "lived", "met"].includes(word);
    },
    rangeEnds: ["till", "to", "until"],
    rangeStarts: ["from"],
    shifts: { coming: 1, last: -1, next: 1, this: 0 },
    twoDays: { "day after tomorrow": 2, "day before yesterday": -2 },
    units: { month: "month", week: "week", year: "year" },
    yearLeads: ["in", "during", "since", "until"],
};

/** `letzte`, `letzten`, `letzter`, `letztes`, `letztem`. */
const LAST_GERMAN = inflected([["letzt", -1]]);

const GERMAN: Lexicon = {
    agoAfter: [],
    agoBefore: ["vor"],
    ahead: ["in"],
    asking: "was wann ist sind steht stehen an los habe hast hat haben ich mein meine meinen mir gibt es termin termine verabredung verabredungen da denn noch alles etwas mache machen der die das den dem und oder".split(
        " ",
    ),
    between: ["zwischen"],
    bounds: { bis: "until", nach: "after", seit: "since", vor: "before" },
    days: {
        gestern: { offset: -1 },
        heute: { offset: 0 },
        // `am Morgen`, `heute Morgen`, `jeden Morgen`, `für den Morgen`, `am frühen Morgen`, `den ganzen Morgen` are
        // mornings; `mit der Schwester morgen` is tomorrow. `guten Morgen` greets, and `gestern Morgen` is yesterday's.
        morgen: {
            adjectives: ["früh", "spät", "ganz", "gleich", "selb", "nächst", "jed"],
            blockedAfter: ["am", "heute", "gestern", "jeden", "guten", "den", "dem", "der"],
            offset: 1,
        },
        übermorgen: { offset: 2 },
        vorgestern: { offset: -2 },
    },
    dayUnits: ["tag", "tage", "tagen"],
    future: ["werde", "wird", "werden", "plane", "planen", "geplant", "pläne", "plan", "bevorstehend", "ansteht", "kommenden", "nächsten"],
    // `vor` of `vorhaben` and `an` of `anstehen` end their clause ("was habe ich am 3. April vor", "was steht im Januar
    // an"); "vor der Reise" and "vor drei Tagen" are before.
    futureForm: (index, words) =>
        index === words.length - 1 && (words[index] === "vor" || (words[index] === "an" && words.some((word) => word === "steht" || word === "stehen"))),
    leads: ["im", "in", "am", "seit", "bis", "vor", "nach", "für", "ab", "vom", "von", "zum", "anfang", "ende", "mitte", "jahr"],
    months: GERMAN_MONTHS,
    numbers: { acht: 8, drei: 3, ein: 1, einem: 1, einen: 1, fünf: 5, neun: 9, sechs: 6, sieben: 7, vier: 4, zehn: 10, zwei: 2 },
    parts: {
        anfang: "early",
        ende: "late",
        "ersten woche im": "firstWeek",
        "erste woche im": "firstWeek",
        "letzten woche im": "lastWeek",
        "letzte woche im": "lastWeek",
        mitte: "mid",
    },
    // The simple past (`war`, `hatte`), and the participles of what happened (`gemacht`, `gewesen`, `passiert`): spoken
    // German asks of the past in the perfect. Any other participle beside `habe` sets no tense: `was habe ich im
    // Dezember gebucht` asks of a booking ahead.
    past: ["war", "waren", "warst", "hatte", "hatten", "gemacht", "gewesen", "gestern", "passiert"],
    // `letzte`, `letzten`, … before a time (`LAST_BEFORE_TIME`).
    pastForm: (index, words) => Object.hasOwn(LAST_GERMAN, words[index] ?? "") && LAST_BEFORE_TIME.german.has(words[index + 1] ?? ""),
    rangeEnds: ["bis"],
    rangeStarts: ["vom", "von"],
    shifts: inflected([
        ["dies", 0],
        ["letzt", -1],
        ["vorig", -1],
        ["vergangen", -1],
        ["nächst", 1],
        ["naechst", 1],
        ["kommend", 1],
    ]),
    units: { jahr: "year", jahres: "year", monat: "month", monats: "month", woche: "week" },
    yearLeads: ["im", "in", "jahr", "seit", "bis"],
};

/** The languages read, in order. A new one is a `Lexicon` added here, with its rows in `time-window.test.ts`. */
const LEXICONS: ReadonlyArray<Lexicon> = [ENGLISH, GERMAN];

/** The most of a question read: a time phrase sits near the words that ask. */
const MAX_TEXT_LENGTH = 1000;

const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const YEAR_RE = /^(?:19|20|21)\d{2}$/u;
const DAY_NUMBER_RE = /^(\d{1,2})(?:st|nd|rd|th)?$/u;
const SMALL_NUMBER_RE = /^\d{1,3}$/u;
const ISO_DAY_RE = /^\d{1,2}$/u;
/** The day of an ISO date, a time after it or none: `03`, `3`, `03t10` of a pasted `2026-12-03T10:00`. */
const ISO_DAY_TIME_RE = /^(\d{1,2})(?:t\d{1,2})?$/u;
/** A part of a timestamp's time after its hour: `00` of `T10:00`, `00z` of `:00Z`, `000z` of `.000Z`, `01` of `+01:00`. */
const ISO_TIME_PART_RE = /^\d{1,3}z?$/u;
/** What joins the parts of a timestamp's time: `:`, fractions `.`, and an offset's `+` or `-`. */
const ISO_TIME_JOINERS = new Set(["+", "-", ".", ":"]);
const ISO_MONTH_RE = /^(?:0[1-9]|1[0-2])$/u;
/** Marks that part two times ("May; June 2024"): a semicolon, a question or exclamation mark, a full stop. */
const PARTING_MARK_RE = /[!.;?]/u;

/** A lexicon entry by its own key only: `constructor` is no day word. */
const entryOf = <T>(record: Record<string, T> | undefined, key: string | undefined): T | undefined =>
    record !== undefined && key !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;

interface Token {
    end: number;
    start: number;
    word: string;
}

const tokensOf = (text: string): Token[] =>
    [...text.matchAll(TOKEN_RE)].map((match) => {
        return { end: match.index + match[0].length, start: match.index, word: match[0] };
    });

const dayNumberOf = (word: string | undefined): number | undefined => {
    const match = word === undefined ? null : DAY_NUMBER_RE.exec(word);
    const day = match ? Number(match[1]) : 0;

    return day >= 1 && day <= 31 ? day : undefined;
};

const yearOf = (word: string | undefined): number | undefined => (word !== undefined && YEAR_RE.test(word) ? Number(word) : undefined);

const countOf = (word: string | undefined, lexicon: Lexicon): number | undefined => {
    if (word === undefined) {
        return undefined;
    }

    return SMALL_NUMBER_RE.test(word) ? Number(word) : entryOf(lexicon.numbers, word);
};

const monthIndexOf = (word: string | undefined, lexicon: Lexicon): number | undefined => {
    const index = word === undefined ? -1 : lexicon.months.findIndex((names) => names.includes(word));

    return index === -1 ? undefined : index + 1;
};

/** `2026-12-03` or `2026-12`, spelled with hyphens, of digits only and a month 1 to 12 (`2026-QA`, `2026-12-QA` are none). */
const isoAt = (text: string, tokens: Token[], at: number): Read | undefined => {
    const [year, month, day] = [tokens[at], tokens[at + 1], tokens[at + 2]];
    const joined = (a: Token | undefined, b: Token | undefined): boolean => a !== undefined && b !== undefined && text.slice(a.end, b.start) === "-";

    if (yearOf(year?.word) === undefined || !joined(year, month) || !ISO_MONTH_RE.test(month!.word)) {
        return undefined;
    }

    // `2026-12-03` and `2026-12-3` alike; a third part of letters (`2026-12-QA`) makes it no date at all.
    const withDay = joined(month, day);
    const dayDigits = withDay ? ISO_DAY_TIME_RE.exec(day!.word)?.[1] : undefined;

    if (withDay && dayDigits === undefined) {
        return undefined;
    }

    // A pasted timestamp's time is part of the date (`2026-12-03T10:00:00Z`), so a range reads past it to its other end.
    let size = withDay ? 3 : 2;

    while (
        withDay &&
        day!.word.includes("t") &&
        tokens[at + size] !== undefined &&
        ISO_TIME_JOINERS.has(text.slice(tokens[at + size - 1]!.end, tokens[at + size]!.start)) &&
        ISO_TIME_PART_RE.test(tokens[at + size]!.word)
    ) {
        size += 1;
    }

    return {
        phrase: {
            ...(dayDigits !== undefined && { day: Number(dayDigits) }),
            kind: "date",
            month: Number(month!.word),
            tense: undefined,
            year: Number(year!.word),
        },
        size,
    };
};

/** A phrase read at a token, and how many tokens it took. */
interface Read {
    /** The other months of a group the phrase leads ("May and June last year"), each a span of its own. */
    more?: TimePhrase[];
    phrase: TimePhrase;
    size: number;
}

/** A phrase starting at token `at`, in one language. */
const phraseAt = (words: string[], at: number, lexicon: Lexicon, tense: Tense): Read | undefined => {
    const [word, next, after] = [words[at]!, words[at + 1], words[at + 2]];
    const twoDays = entryOf(lexicon.twoDays, `${word} ${next ?? ""} ${after ?? ""}`);

    if (twoDays !== undefined) {
        return { phrase: { days: twoDays, kind: "offset" }, size: 3 };
    }

    const day = entryOf(lexicon.days, word);
    const previous = words[at - 1] ?? "";
    const blocked =
        day?.blockedAfter?.includes(previous) === true ||
        day?.adjectives?.some((stem) => ADJECTIVE_ENDINGS.some((ending) => previous === `${stem}${ending}`)) === true;

    if (day !== undefined && !blocked) {
        return { phrase: { days: day.offset, kind: "offset" }, size: 1 };
    }

    const shift = entryOf(lexicon.shifts, word);
    const unit = entryOf(lexicon.units, next);

    if (shift !== undefined && unit !== undefined) {
        return { phrase: { kind: "relative", shift, unit }, size: 2 };
    }

    // `next May`, `letzten Mai`, `next May 3`; a year after it wins over the shift (`last May 2023`). `this May` is left
    // to the rest (`this may take long` is no month).
    const shiftedMonth = shift === undefined || shift === 0 ? undefined : monthIndexOf(next, lexicon);

    if (shift !== undefined && shiftedMonth !== undefined) {
        const shiftedDay = dayNumberOf(after);
        const shiftedYear = yearOf(shiftedDay === undefined ? after : words[at + 3]);

        return {
            phrase: {
                kind: "date",
                month: shiftedMonth,
                tense,
                ...(shiftedDay !== undefined && { day: shiftedDay }),
                ...(shiftedYear === undefined ? { nearest: shift } : { year: shiftedYear }),
            },
            size: 2 + (shiftedDay === undefined ? 0 : 1) + (shiftedYear === undefined ? 0 : 1),
        };
    }

    const count = countOf(next, lexicon);
    const isDays = after !== undefined && lexicon.dayUnits.includes(after);

    if (count !== undefined && isDays && lexicon.ahead.includes(word)) {
        return { phrase: { days: count, kind: "offset" }, size: 3 };
    }

    if (count !== undefined && isDays && lexicon.agoBefore.includes(word)) {
        return { phrase: { days: -count, kind: "offset" }, size: 3 };
    }

    const leadingCount = countOf(word, lexicon);

    if (leadingCount !== undefined && next !== undefined && lexicon.dayUnits.includes(next) && after !== undefined && lexicon.agoAfter.includes(after)) {
        return { phrase: { days: -leadingCount, kind: "offset" }, size: 3 };
    }

    // `3 December`, `3rd of December`, `am 3. Dezember`, with a year after or without.
    const dayFirst = dayNumberOf(word);
    const ofMonth = monthIndexOf(next === "of" ? after : next, lexicon);

    if (dayFirst !== undefined && ofMonth !== undefined) {
        const monthSize = next === "of" ? 3 : 2;
        const year = yearOf(words[at + monthSize]);

        return {
            phrase: { day: dayFirst, kind: "date", month: ofMonth, tense, ...(year !== undefined && { year }) },
            size: monthSize + (year === undefined ? 0 : 1),
        };
    }

    // A month beside a preposition, a day number or a year: `in May`, `December 3`, `May 2023`.
    const month = monthIndexOf(word, lexicon);
    const dayAfter = dayNumberOf(next);
    const yearAfter = yearOf(dayAfter === undefined ? next : after);

    if (month !== undefined && (lexicon.leads.includes(words[at - 1] ?? "") || dayAfter !== undefined || yearAfter !== undefined)) {
        return {
            phrase: { kind: "date", month, tense, ...(dayAfter !== undefined && { day: dayAfter }), ...(yearAfter !== undefined && { year: yearAfter }) },
            size: 1 + (dayAfter === undefined ? 0 : 1) + (yearAfter === undefined ? 0 : 1),
        };
    }

    const year = yearOf(next);

    return lexicon.yearLeads.includes(word) && year !== undefined ? { phrase: { kind: "year", year }, size: 2 } : undefined;
};

/**
 * Whether the question asks about what was or what will be, by the words of the language its phrase is in (English
 * `was` is German `what`); `undefined` when it says neither or both. The words at `skipped` give none: the `last` of
 * "the last week of December" is part of the month, not a past.
 */
const tenseOf = (words: string[], lexicon: Lexicon, skipped: ReadonlySet<number>): Tense => {
    const cue = (index: number, listed: string[], form: Lexicon["pastForm"]): boolean =>
        !skipped.has(index) && (listed.includes(words[index]!) || form?.(index, words) === true);
    const past = words.some((_word, index) => cue(index, lexicon.past, lexicon.pastForm));
    const future = words.some((_word, index) => cue(index, lexicon.future, lexicon.futureForm));

    if (past === future) {
        return undefined;
    }

    return past ? "past" : "future";
};

/** Every word a lexicon knows. */
const LEXICON_WORDS = new Map(
    LEXICONS.map((lexicon) => [
        lexicon,
        new Set(
            [
                lexicon.agoAfter,
                lexicon.agoBefore,
                lexicon.ahead,
                lexicon.asking,
                lexicon.between,
                lexicon.dayUnits,
                lexicon.future,
                lexicon.leads,
                lexicon.past,
                lexicon.rangeEnds,
                lexicon.rangeStarts,
                lexicon.yearLeads,
                ...lexicon.months,
                Object.keys(lexicon.bounds),
                Object.keys(lexicon.parts).flatMap((key) => key.split(" ")),
                Object.keys(lexicon.days),
                Object.keys(lexicon.numbers),
                Object.keys(lexicon.shifts),
                Object.keys(lexicon.units),
            ].flat(),
        ),
    ]),
);

const isNumber = (word: string): boolean => SMALL_NUMBER_RE.test(word) || DAY_NUMBER_RE.test(word) || YEAR_RE.test(word);

/** A German adjective's inflection: `früh` + `en` is `frühen`; `spätestens` and `Frühstück` are other words. */
const ADJECTIVE_ENDINGS = ["e", "em", "en", "er", "es"];

/** Words that join months into one group: a year after the last is every month's ("May and June last year"). */
const GROUP_WORDS = new Set(["and", "und"]);

/** Words before a day number of a group: `May and the 3rd of June`, `Mai und am 3. Juni`. */
const DAY_LEADS = new Set(["am", "the"]);

/** Words between a group of months and its year: `in 2024`, `of 2024`, `im Jahr 2024`. */
const YEAR_JOINERS = new Set(["im", "in", "jahr", "of"]);

/** Words that part two times: a relative year never joins a month across them ("in May or last year", "May and next year"). */
const PARTING_WORDS = new Set(["and", "oder", "or", "und"]);

/** The words that may join a month and a relative year: `in May last year`, `letztes Jahr im Mai`. */
const MAX_YEAR_GAP = 4;

/**
 * The most phrase reads one question may cost. Each token is read once (`readAt` keeps what it read), so a question of
 * `MAX_TEXT_LENGTH` stays far under it; a text that still reaches it names no time.
 */
const MAX_READS = 2000;

/** Most words a part of a month is named with (`last week of`). */
const MAX_PART_WORDS = 3;

/** Words before a time a range word reaches past: `before the 3rd of June`, `vor dem 3. Juni`, `bis zum 3. Juni`. */
const BOUND_ARTICLES = new Set(["dem", "the", "zum"]);

/** The tokens of every part of a month the text names before a month (`last week of December`, `Ende Mai`). */
const partWordsOf = (words: string[]): Set<number> =>
    new Set(
        words.flatMap((_word, index) =>
            LEXICONS.flatMap((lexicon) =>
                Object.keys(lexicon.parts)
                    .map((key) => key.split(" "))
                    .filter((part) => part.every((word, at) => words[index + at] === word) && monthIndexOf(words[index + part.length], lexicon) !== undefined)
                    .flatMap((part) => part.map((_part, at) => index + at)),
            ),
        ),
    );

/** A phrase read at a token, and where it starts. */
interface Found {
    read: Read;
    start: number;
}

/** The text's ISO dates if it has any (the most exact a question can be), else its time phrases in any language read. */
export const readTimePhrase = (text: string): TimePhrase | undefined => {
    // Offsets are of the lowercased text: lowercasing can change a string's length.
    const lowered = text.slice(0, MAX_TEXT_LENGTH).normalize("NFC").toLowerCase();
    const tokens = tokensOf(lowered);
    const words = tokens.map(({ word }) => word);
    const partWords = partWordsOf(words);
    // The language that knows most of the question's words reads first, and its own words give the tense: `am 3. April`
    // is German in "was habe ich am 3. April gemacht", whose `was` is no English past. A tie keeps `LEXICONS` order.
    const known = (lexicon: Lexicon): number => words.filter((word) => LEXICON_WORDS.get(lexicon)!.has(word)).length;
    const ranked = LEXICONS.toSorted((a, b) => known(b) - known(a)).map((lexicon) => {
        return { lexicon, tense: tenseOf(words, lexicon, partWords) };
    });
    const phraseFrom = (index: number): Read | undefined => ranked.map(({ lexicon, tense }) => phraseAt(words, index, lexicon, tense)).find(Boolean);
    // The tokens hold no punctuation, so the text between two is read: a semicolon, `?`, `!` or a full stop parts them, a
    // comma does not. A full stop after a day number is its ordinal (`am 3. Juni`).
    const partsAfter = (index: number): boolean => {
        const gap = lowered.slice(tokens[index]!.end, tokens[index + 1]?.start);

        return PARTING_MARK_RE.test(gap) && !(gap.trim() === "." && ISO_DAY_RE.test(words[index]!));
    };
    // Whether tokens `from` to `to` are one stretch of text, nothing parting them.
    const joinedThrough = (from: number, to: number): boolean => {
        for (let index = from; index < to; index += 1) {
            if (partsAfter(index)) {
                return false;
            }
        }

        return true;
    };
    // A month without a year and a relative year near it are one time: `in May last year` is May of 2025.
    // Never across `or` or `and`, a range's end word, nor a sentence end: "in May or last year" names two times, and in
    // "from May to June last year" the year is the range's.
    const firstNear = (from: number, wanted: (near: TimePhrase) => boolean): Found | undefined => {
        for (
            let index = from + 1;
            index <= from + MAX_YEAR_GAP &&
            index < tokens.length &&
            !PARTING_WORDS.has(words[index]!) &&
            ranked.every(({ lexicon }) => !lexicon.rangeEnds.includes(words[index]!)) &&
            !partsAfter(index - 1);
            index += 1
        ) {
            const near = phraseFrom(index);

            if (near !== undefined && wanted(near.phrase)) {
                return { read: near, start: index };
            }
        }

        return undefined;
    };
    const isRelativeYear = (near: TimePhrase): boolean => near.kind === "relative" && near.unit === "year";
    const isYearlessMonth = (near: TimePhrase): boolean => near.kind === "date" && near.year === undefined;
    const monthOf = (word: string | undefined): number | undefined =>
        ranked.map(({ lexicon }) => monthIndexOf(word, lexicon)).find((month) => month !== undefined);
    // One month of a group, with a day or without: `June`, `June 3`, `3 June`, `the 3rd of June`, `am 3. Juni`.
    const memberAt = (at: number): { day?: number; month: number; size: number } | undefined => {
        const month = monthOf(words[at]);

        if (month !== undefined) {
            const day = partsAfter(at) ? undefined : dayNumberOf(words[at + 1]);

            return { ...(day !== undefined && { day }), month, size: day === undefined ? 1 : 2 };
        }

        const lead = DAY_LEADS.has(words[at] ?? "") ? 1 : 0;
        const day = dayNumberOf(words[at + lead]);
        const size = lead + (words[at + lead + 1] === "of" ? 3 : 2);
        const dayMonth = monthOf(words[at + size - 1]);

        return day !== undefined && dayMonth !== undefined && joinedThrough(at, at + size - 1) ? { day, month: dayMonth, size } : undefined;
    };
    // The months right after a phrase's own, each after `and`/`und` or a comma, never across a semicolon or a sentence
    // end: `May, June and July`, `May and June 3`.
    const groupAfter = (from: number): { end: number; members: { day?: number; month: number }[] } => {
        const members: { day?: number; month: number }[] = [];
        let at = from;

        for (;;) {
            const joined = GROUP_WORDS.has(words[at] ?? "") ? at + 1 : at;
            const member = joinedThrough(at - 1, joined) ? memberAt(joined) : undefined;

            if (member === undefined) {
                return { end: at, members };
            }

            const { size, ...rest } = member;

            members.push(rest);
            at = joined + size;
        }
    };
    const withNearYear = ({ phrase, size }: Read, index: number): Read => {
        // The joined phrase runs to the end of the later one.
        const through = (near: Found): number => Math.max(size, near.start - index + near.read.size);

        if (phrase.kind === "date" && phrase.year === undefined) {
            // A year after the last month of a group is every month's, a dated day's too: "May and June last year", "Mai und
            // Juni 2023", "May and June 3, 2024", also through `in`, `of` or `im Jahr` ("May and June in 2024", and for one
            // month "May of 2023").
            const group = groupAfter(index + size);
            let yearAt = group.end;

            while (yearAt < group.end + 2 && YEAR_JOINERS.has(words[yearAt] ?? "")) {
                yearAt += 1;
            }

            // One month's bare year (`May 2023`) is the phrase's own; through a joiner it is read here.
            const reachesYear = (group.members.length > 0 || yearAt > group.end) && joinedThrough(group.end - 1, yearAt);
            const explicit = reachesYear ? yearOf(words[yearAt]) : undefined;
            const lastMonth = group.members.length > 0 ? group.end - 1 : index;
            const near = explicit === undefined ? firstNear(lastMonth, isRelativeYear) : undefined;
            let years: { year?: number; yearShift?: Shift } = {};
            let end = group.end - index;

            if (explicit !== undefined) {
                years = { year: explicit };
                end = yearAt + 1 - index;
            } else if (near?.read.phrase.kind === "relative") {
                years = { yearShift: near.read.phrase.shift };
                end = through(near);
            }

            const more = group.members.map(({ day, month }): TimePhrase => {
                return {
                    kind: "date",
                    month,
                    tense: phrase.tense,
                    ...(day !== undefined && { day }),
                    ...(phrase.nearest !== undefined && { nearest: phrase.nearest }),
                    ...years,
                };
            });

            return { ...(more.length > 0 && { more }), phrase: { ...phrase, ...years }, size: Math.max(size, end) };
        }

        if (phrase.kind !== "relative" || phrase.unit !== "year") {
            return { phrase, size };
        }

        const month = firstNear(index, isYearlessMonth);

        return month?.read.phrase.kind === "date" ? { phrase: { ...month.read.phrase, yearShift: phrase.shift }, size: through(month) } : { phrase, size };
    };
    // The words before a month asking for part of it at a token (`last week of`, `Anfang`), and how many there are.
    const partAt = (index: number): { part: Part; size: number } | undefined => {
        for (let size = MAX_PART_WORDS; size >= 1; size -= 1) {
            const key = words.slice(index, index + size).join(" ");
            const part = ranked.map(({ lexicon }) => entryOf(lexicon.parts, key)).find(Boolean);

            if (part !== undefined && index + size < tokens.length && joinedThrough(index, index + size)) {
                return { part, size };
            }
        }

        return undefined;
    };
    // `from X until Y`, `von Mai bis Juli`, `vom 3. bis 10. Dezember`: one span from X to Y, each read with the question's
    // tense, never reaching to today as `until` alone does.
    const rangeAt = (index: number): Read | undefined => {
        const lexicon = ranked.find(({ lexicon: { rangeStarts } }) => rangeStarts.includes(words[index] ?? ""))?.lexicon;

        if (lexicon === undefined) {
            return undefined;
        }

        const fromAt = index + (BOUND_ARTICLES.has(words[index + 1] ?? "") ? 2 : 1);
        const from = readAt(fromAt) ?? yearAt(fromAt);
        const endAt = fromAt + (from?.size ?? 1);
        const toAt = endAt + (BOUND_ARTICLES.has(words[endAt + 1] ?? "") ? 2 : 1);

        if (!lexicon.rangeEnds.includes(words[endAt] ?? "") || !joinedThrough(index, toAt)) {
            return undefined;
        }

        const isTime = (read: Read | undefined): read is Read =>
            read !== undefined && read.more === undefined && (read.phrase.kind === "date" || read.phrase.kind === "year");
        // After a time, the range's end word leads a month as a preposition does: `from May to June`. Without a time before
        // it, `to June` stays no month ("talk to June").
        const endMonth = isTime(from) ? monthOf(words[toAt]) : undefined;
        const to =
            readAt(toAt) ??
            yearAt(toAt) ??
            (endMonth === undefined
                ? undefined
                : withNearYear(
                      { phrase: { kind: "date", month: endMonth, tense: from?.phrase.kind === "date" ? from.phrase.tense : undefined }, size: 1 },
                      toAt,
                  ));

        if (isTime(from) && isTime(to)) {
            return { phrase: { from: from.phrase, kind: "between", to: to.phrase }, size: toAt - index + to.size };
        }

        // A bare day at one end takes the month and year of the other: `vom 3. bis 10. Dezember`, `from March 3 to 10`.
        const [fromDay, toDay] = [from === undefined ? dayNumberOf(words[fromAt]) : undefined, to === undefined ? dayNumberOf(words[toAt]) : undefined];

        if (fromDay !== undefined && isTime(to) && to.phrase.kind === "date") {
            return { phrase: { from: { ...to.phrase, day: fromDay, part: undefined }, kind: "between", to: to.phrase }, size: toAt - index + to.size };
        }

        if (toDay !== undefined && isTime(from) && from.phrase.kind === "date" && from.phrase.day !== undefined) {
            // A year after the end is the start's too, when it names none: `from March 3 to 10, 2024`.
            const endYear = joinedThrough(toAt, toAt + 1) ? yearOf(words[toAt + 1]) : undefined;
            const start = endYear !== undefined && from.phrase.year === undefined ? { ...from.phrase, year: endYear, yearShift: undefined } : from.phrase;

            return { phrase: { from: start, kind: "between", to: { ...start, day: toDay } }, size: toAt - index + (endYear === undefined ? 1 : 2) };
        }

        return undefined;
    };
    // A phrase at a token: a range word before a month, a day or a year (`since May`, `bis 2023`), the part of a month
    // asked (`Ende Mai`), else the time itself with its group and year. A range word before any other time (`vor drei
    // Tagen`, `bis morgen`) reads as before.
    const boundAt = (index: number): Bound | undefined => ranked.map(({ lexicon }) => entryOf(lexicon.bounds, words[index])).find(Boolean);
    // A bare year after a range word that is no year lead: `before 2023`, `nach 2023`.
    const yearAt = (index: number): Read | undefined => {
        const year = yearOf(words[index]);

        return year === undefined ? undefined : { phrase: { kind: "year", year }, size: 1 };
    };
    // What each token reads, kept: a range or a range word reads the tokens after it, which the walk reads again, and
    // nested range words would otherwise read them again for every way they nest.
    const reads = new Map<number, Read | undefined>();
    let budget = MAX_READS;
    const readAt = (index: number): Read | undefined => {
        if (!reads.has(index)) {
            budget -= 1;
            reads.set(index, budget < 0 ? undefined : readFresh(index));
        }

        return reads.get(index);
    };

    function readFresh(index: number): Read | undefined {
        const range = rangeAt(index);

        if (range !== undefined) {
            return range;
        }

        const bound = boundAt(index);

        if (bound !== undefined) {
            // A year is read at its lead (`since 2023`) or bare after the range word (`before 2023`); a month or a day after
            // it, past an article (`before the 3rd of June`).
            const own = phraseFrom(index);
            const at = index + (BOUND_ARTICLES.has(words[index + 1] ?? "") ? 2 : 1);
            const bounded = own?.phrase.kind === "year" ? own : (readAt(at) ?? yearAt(at));

            // A range around a group covers every month of it: `since May and June` is since May, `until May and June` until
            // June. Never across a semicolon or a sentence end: "before; May" is May.
            const covered = bound === "before" || bound === "since" ? bounded?.phrase : (bounded?.more?.at(-1) ?? bounded?.phrase);

            if (covered !== undefined && (covered.kind === "date" || covered.kind === "year") && joinedThrough(index, at)) {
                return { phrase: { bound, kind: "bound", of: covered }, size: (bounded === own ? 0 : at - index) + bounded!.size };
            }
        }

        const part = partAt(index);
        const month = part === undefined ? undefined : readAt(index + part.size);

        if (
            part !== undefined &&
            month?.phrase.kind === "date" &&
            month.more === undefined &&
            month.phrase.day === undefined &&
            month.phrase.part === undefined
        ) {
            return { phrase: { ...month.phrase, part: part.part }, size: part.size + month.size };
        }

        const near = phraseFrom(index);

        return near === undefined ? undefined : withNearYear(near, index);
    }

    // Every phrase in order, each read from where the one before it ends.
    const readAll = (read: (index: number) => Read | undefined): Found[] => {
        const found: Found[] = [];
        let index = 0;

        while (index < tokens.length) {
            const next = read(index);

            if (next === undefined) {
                index += 1;
            } else {
                found.push({ read: next, start: index });
                index += next.size;
            }
        }

        return found;
    };
    const isBetween = (word: string | undefined): boolean => word !== undefined && ranked.some(({ lexicon }) => lexicon.between.includes(word));
    // An ISO date after a range word is the range (`before 2026-12-03`, `seit 2026-11`), as a date in words is.
    const withBound = ({ read, start }: Found): Found => {
        const lead = start - (BOUND_ARTICLES.has(words[start - 1] ?? "") ? 2 : 1);
        const bound = boundAt(lead);

        if (bound === undefined || read.phrase.kind !== "date" || !joinedThrough(lead, start)) {
            return { read, start };
        }

        return { read: { phrase: { bound, kind: "bound", of: read.phrase }, size: start - lead + read.size }, start: lead };
    };
    // Every ISO date, each a span of its own; `between X and Y` is one span from the first to the second.
    const isoDates = (): Found[] => {
        const dates = readAll((index) => isoAt(lowered, tokens, index));
        const found: Found[] = [];

        for (let index = 0; index < dates.length; index += 1) {
            const from = dates[index]!;
            const to = dates[index + 1];
            const lead = from.start - 1;

            // `between X and Y`, `from X until Y`, `vom X bis Y`: one span, never an `until` from today.
            const [opener, joiner] = [words[lead] ?? "", words[to === undefined ? -1 : to.start - 1] ?? ""];
            const pairs =
                (isBetween(opener) && GROUP_WORDS.has(joiner)) ||
                ranked.some(({ lexicon }) => lexicon.rangeStarts.includes(opener) && lexicon.rangeEnds.includes(joiner));

            if (to !== undefined && pairs && to.start === from.start + from.read.size + 1 && joinedThrough(lead, to.start)) {
                found.push({
                    read: { phrase: { from: from.read.phrase, kind: "between", to: to.read.phrase }, size: to.start + to.read.size - lead },
                    start: lead,
                });
                index += 1;
            } else {
                found.push(withBound(from));
            }
        }

        return found;
    };

    // ISO dates are the most exact a question can be and are read alone; otherwise every phrase is, the first leading.
    const iso = isoDates();
    const phrases = iso.length > 0 ? iso : readAll(readAt);

    const [first, ...rest] = phrases.flatMap(({ read }) => [read.phrase, ...(read.more ?? [])]);

    // A text that spent every read is built to, not a question: it names no time.
    if (first === undefined || budget < 0) {
        return undefined;
    }

    // A question cut at `MAX_TEXT_LENGTH` may name a topic past the cut: it is never about the time alone. A number is a
    // time word only inside a phrase (`in 100 days`); `42` in "what is on 42 tomorrow" is something else.
    const whole = text.length <= MAX_TEXT_LENGTH;
    const inPhrase = (index: number): boolean => phrases.some(({ read, start }) => index >= start && index < start + read.size);
    const isTimeWord = (word: string, index: number): boolean =>
        isNumber(word) ? inPhrase(index) : LEXICONS.some((lexicon) => LEXICON_WORDS.get(lexicon)!.has(word));

    return {
        ...first,
        ...(rest.length > 0 && { also: rest }),
        onlyTime: whole && words.every((word, index) => isTimeWord(word, index)),
    };
};

const pad = (value: number): string => String(value).padStart(2, "0");

/** The day `Date.UTC` normalises the parts to (day 0 is the last of the month before, month 13 the January after). */
const dayOf = (year: number, month: number, day: number): string => {
    const date = new Date(Date.UTC(year, month - 1, day));

    return `${String(date.getUTCFullYear())}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
};

const isRealDay = (year: number, month: number, day: number): boolean =>
    month >= 1 && month <= 12 && dayOf(year, month, day) === `${String(year)}-${pad(month)}-${pad(day)}`;

/** A month, or one day of it, of `year`; `undefined` for a day the month does not have. */
const calendarSpan = (year: number, month: number, day: number | undefined): Span | undefined => {
    if (day !== undefined) {
        return isRealDay(year, month, day) ? { end: dayOf(year, month, day), start: dayOf(year, month, day) } : undefined;
    }

    return month >= 1 && month <= 12 ? { end: dayOf(year, month + 1, 0), start: dayOf(year, month, 1) } : undefined;
};

/**
 * The window a phrase names, read on `today` (the user's local day): its span, and one per other phrase of the question.
 * A month or day without a year is the latest one on or before today for a question about what was, the next one ending
 * on or after today for one about what will be, and this year's otherwise; a part of a month or a range asked of the
 * past is moved back as `pastReading` says, and a range asked of the future is moved on only once its end has passed
 * (`futureReading`). `undefined` when the first phrase names a day that does not exist (`31
 * February`, `29 February 2027`); such a day among the others is left out.
 */
export const windowOf = (phrase: TimePhrase, today: string): TimeWindow | undefined => {
    const span = askedSpanOf(phrase, today);

    if (span === undefined) {
        return undefined;
    }

    const spans = [span];

    // A time named twice ("today or tonight") is one span.
    const others = phrase.also ?? [];

    for (const also of others) {
        const other = askedSpanOf(also, today);

        if (other !== undefined && spans.every(({ end, start }) => start !== other.start || end !== other.end)) {
            spans.push(other);
        }
    }

    return { ...(phrase.onlyTime === true && { onlyTime: true }), spans, today };
};

/** The day `by` days after `day` (`YYYY-MM-DD`). */
const shiftDay = (day: string, by: number): string => {
    const [year, month, date] = day.split("-").map(Number) as [number, number, number];

    return dayOf(year, month, date + by);
};

/** Part of a month's span: days 1–10, 11–20, 21 to its end, or its first or last seven days. */
const partOfMonth = ({ end, start }: Span, part: Part): Span => {
    const spans: Record<Part, Span> = {
        early: { end: shiftDay(start, 9), start },
        firstWeek: { end: shiftDay(start, 6), start },
        lastWeek: { end, start: shiftDay(end, -6) },
        late: { end, start: shiftDay(start, 20) },
        mid: { end: shiftDay(start, 19), start: shiftDay(start, 10) },
    };

    return spans[part];
};

/**
 * The tense a range word reads its month with: `since` reads back to the last such month, `until` ahead to the next. A
 * past cue never moves `before` a month to last year: the days before this year's are past already.
 */
const boundTense = (bound: Bound, tense: Tense): Tense => {
    if (bound === "since") {
        return "past";
    }

    if (bound === "until") {
        return "future";
    }

    return bound === "before" && tense === "past" ? undefined : tense;
};

/**
 * The days a range word asks of a time: before it (open at the start), after it (open at the end), from its start to
 * today, or from today to its end. A time on the other side of today ("since 2027", "until May 2023") is open there
 * instead, so a span never ends before it starts.
 */
const boundSpan = (bound: Bound, of: TimePhrase, today: string): Span | undefined => {
    const span = spanOf(of.kind === "date" ? { ...of, tense: boundTense(bound, of.tense) } : of, today);

    if (span === undefined) {
        return undefined;
    }

    if (bound === "before") {
        return { end: shiftDay(span.start, -1), start: OPEN_START };
    }

    if (bound === "after") {
        return { end: OPEN_END, start: shiftDay(span.end, 1) };
    }

    if (bound === "since") {
        return { end: span.start <= today ? today : OPEN_END, start: span.start };
    }

    return { end: span.end, start: span.end >= today ? today : OPEN_START };
};

const dateSpanOf = (phrase: Extract<TimePhrase, { kind: "date" }>, today: string): Span | undefined => {
    const [year] = today.split("-").map(Number) as [number];

    if (phrase.year !== undefined || phrase.yearShift !== undefined) {
        return calendarSpan(phrase.year ?? year + phrase.yearShift!, phrase.month, phrase.day);
    }

    const current = calendarSpan(year, phrase.month, phrase.day);

    if (phrase.nearest === 1) {
        return current !== undefined && current.start > today ? current : calendarSpan(year + 1, phrase.month, phrase.day);
    }

    if (phrase.nearest === -1) {
        return current !== undefined && current.end < today ? current : calendarSpan(year - 1, phrase.month, phrase.day);
    }

    if (phrase.tense === "past" && current !== undefined && current.start > today) {
        return calendarSpan(year - 1, phrase.month, phrase.day);
    }

    return phrase.tense === "future" && current !== undefined && current.end < today ? calendarSpan(year + 1, phrase.month, phrase.day) : current;
};

/** A month or a day named without a year, a relative year or a shift word (`May`, `3 December`). */
const isYearless = (phrase: TimePhrase): phrase is Extract<TimePhrase, { kind: "date" }> =>
    phrase.kind === "date" && phrase.year === undefined && phrase.yearShift === undefined && phrase.nearest === undefined;

/**
 * A question about what was reads a time named without a year a year back when its plain reading lies wholly after
 * today ("what did I do at the end of November" asked on 15 November), or when it is a range from this year into the
 * next ("what did I do from November to February" asked in November is last winter). A month in progress keeps this
 * year: "what did I do in November" asked on 27 November is this month so far. The cue is the phrase's tense (`past`
 * and `pastForm` of its lexicon). Range words (`before`, `after`, `since`, `until`) keep their own rule (`boundTense`).
 */
const pastReading = (phrase: TimePhrase, today: string): TimePhrase => {
    const thisYear = Number(today.slice(0, 4));
    // The year before the plain reading's start, when that reading is after today or runs into next year.
    const lastYear = (span: Span | undefined): number | undefined => {
        const [start, end] = [Number(span?.start.slice(0, 4)), Number(span?.end.slice(0, 4))];

        return span !== undefined && (span.start > today || (start === thisYear && end === thisYear + 1)) ? start - 1 : undefined;
    };

    if (isYearless(phrase) && phrase.tense === "past") {
        const year = lastYear(spanOf(phrase, today));

        return year === undefined ? phrase : { ...phrase, year };
    }

    // Both ends without a year: the span starts in its start's year, and the end follows it (`spanOf`).
    if (phrase.kind === "between" && isYearless(phrase.from) && isYearless(phrase.to) && phrase.from.tense === "past") {
        const year = lastYear(spanOf(phrase, today));

        return year === undefined ? phrase : { ...phrase, from: { ...phrase.from, year } };
    }

    return phrase;
};

/**
 * A question about what will be reads a range named without a year as this year's while its end is still ahead, and as
 * next year's only once that end has passed: "what is planned from November 20 until January 5" asked on 27 November
 * is under way, 2026-11-20 to 2027-01-05, and "from March to May" is next spring. Each end is read without the tense
 * first, or a passed start alone would move the whole range a year on. A single month or day keeps `dateSpanOf`'s
 * future reading.
 */
const futureReading = (phrase: TimePhrase, today: string): TimePhrase => {
    if (phrase.kind !== "between" || !isYearless(phrase.from) || !isYearless(phrase.to) || phrase.from.tense !== "future") {
        return phrase;
    }

    const plain = { ...phrase, from: { ...phrase.from, tense: undefined }, to: { ...phrase.to, tense: undefined } };
    const span = spanOf(plain, today);

    return span === undefined || span.end >= today ? plain : { ...plain, from: { ...plain.from, year: Number(today.slice(0, 4)) + 1 } };
};

const askedSpanOf = (phrase: TimePhrase, today: string): Span | undefined => spanOf(futureReading(pastReading(phrase, today), today), today);

function spanOf(phrase: TimePhrase, today: string): Span | undefined {
    const [year, month, day] = today.split("-").map(Number) as [number, number, number];

    if (phrase.kind === "date") {
        // The year is the whole month's; the part is then taken of it.
        const span = dateSpanOf(phrase, today);

        return span === undefined || phrase.part === undefined ? span : partOfMonth(span, phrase.part);
    }

    if (phrase.kind === "bound") {
        return boundSpan(phrase.bound, phrase.of, today);
    }

    if (phrase.kind === "between") {
        const { from: start, to: end } = phrase;
        let to = spanOf(end, today);
        let from = spanOf(start, today);

        if (from === undefined || to === undefined) {
            return undefined;
        }

        // A month or day named without a year takes the year of the other end, the latest that keeps the range in order:
        // "from May to June 2024" is May 2024, "from May 2024 until June 3" ends in 2024, and "from December 20 to January
        // 5" runs into the January after. Asked of the past, a range from this year into the next is last year's
        // (`pastReading`); "from November 20 until December 5" stays in this one. Asked of the future, a range is next
        // year's only once its end has passed (`futureReading`).
        const endYear = Number(to.start.slice(0, 4));
        const startYear = Number(from.start.slice(0, 4));

        if (isYearless(start) && !isYearless(end)) {
            from =
                [endYear, endYear - 1].map((asked) => spanOf({ ...start, year: asked }, today)).find((span) => span !== undefined && span.start <= to!.end) ??
                from;
        } else if (isYearless(end) && (!isYearless(start) || to.end < from.start)) {
            to =
                [startYear, startYear + 1]
                    .map((asked) => spanOf({ ...end, year: asked }, today))
                    .find((span) => span !== undefined && span.end >= from!.start) ?? to;
        }

        // Days sort as text: the earliest start to the latest end, whichever was named first.
        const days = [from.start, from.end, to.start, to.end].toSorted((a, b) => a.localeCompare(b));

        return { end: days[3]!, start: days[0]! };
    }

    if (phrase.kind === "offset") {
        const at = dayOf(year, month, day + phrase.days);

        return { end: at, start: at };
    }

    if (phrase.kind === "year" || phrase.unit === "year") {
        const asked = phrase.kind === "year" ? phrase.year : year + phrase.shift;

        return { end: `${String(asked)}-12-31`, start: `${String(asked)}-01-01` };
    }

    if (phrase.unit === "month") {
        return { end: dayOf(year, month + phrase.shift + 1, 0), start: dayOf(year, month + phrase.shift, 1) };
    }

    // Monday-based: getUTCDay is 0 on Sunday.
    const monday = day - ((new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7) + phrase.shift * 7;

    return { end: dayOf(year, month, monday + 6), start: dayOf(year, month, monday) };
}

/** The window the text asks about, read on `today`, or `undefined` when it names none. */
export const timeWindowOf = (text: string, today: string): TimeWindow | undefined => {
    const phrase = readTimePhrase(text);

    return phrase === undefined ? undefined : windowOf(phrase, today);
};

/** Days in a window, both ends counted. */
export const windowDays = ({ end, start }: Span): number => (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
