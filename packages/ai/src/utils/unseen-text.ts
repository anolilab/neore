/**
 * Text a person approves must read as what runs. A command or a file can hold characters that draw nothing or turn the direction
 * of the text around them (a right-to-left override, a zero-width space, a byte order mark), so what is on the screen
 * is not what the shell reads. This module spells each of them out where it stands, as `<U+202E>`, and says whether the text
 * needs a warning. It is for DISPLAY ONLY: the text that runs, is quoted or is sent back is never the marked one.
 *
 * The Rust twin is `packages/device-core/src/unseen.rs`. Both read the ranges in `device-core/tests/common/unseen_text.json`,
 * and the tests of both check their own lists against it and run the same cases.
 *
 * What is marked: every control character but a newline and a tab (a carriage return too), every format character, the line
 * and paragraph separators and every other default-ignorable character (soft hyphen, tag characters, variation selectors,
 * fillers), and the look-alikes that draw nothing (the braille blank, two musical null noteheads, the object replacement
 * character, the Khitan filler), private use characters and
 * unpaired surrogates. A mark is either:
 * - an ALARM: nothing in the text explains it, so the person is warned; or
 * - QUIET: spelled out, no warning, because what is around it explains it. That is a joiner or non-joiner between two letters of a
 *   script that uses them (Arabic, Indic, Khmer, Myanmar, ...), an ideographic variation selector after an ideograph,
 *   the look-alikes and private use characters above and, in a file or prose, one such letter beside a joiner,
 *   a zero-width space beside a Thai, Lao, Burmese or Khmer letter, a direction mark beside a right-to-left letter or, away
 *   from a digit, on a line whose first letter is one, a Mongolian mark after its letter, and a byte order mark at the very start of a file.
 * A command or a path is read more strictly than a file or prose. There a look-alike space (no-break space, the wide and narrow
 * spaces, the ideographic space) and the invisible parts of an emoji are quiet marks, and the `\r` of a `\r\n` is an alarm. In a file
 * or prose these are left alone, since they draw what they should: a joiner between emoji, an emoji selector after an emoji (or
 * a keycap base), the tag letters of the three subdivision flags, a `\r\n`, and a look-alike space: French and Japanese need them.
 * A letter with an accent, or a letter of a right-to-left script, is never marked: only the controls that reorder them are.
 */

/**
 * What the text is: a command or a path (carriage returns and look-alike spaces matter), a file's content, prose (a plan, instructions), or
 * an `argument` of a tool that holds a command or a path: every mark a command shows is shown, and what warns is what warns in prose, but
 * a direction mark is explained only by what is right beside it, and a Mongolian mark by nothing.
 */
export type UnseenKind = "argument" | "command" | "file" | "prose";

/**
 * The expressions the rule reads and which kind of them is in use. `concealsText` also reads what a nonspacing or enclosing mark is
 * (one that takes the direction of what it follows; a spacing mark is left-to-right), what a letter of a right-to-left script is, and
 * what a letter, digit or mark of a word is.
 */
export type UnseenPatterns = { emoji: RegExp; hidden: RegExp; mark: RegExp; rtlLetter: RegExp; source: "fallback" | "properties"; word: RegExp };

type MakeRegExp = (source: string, flags: string) => RegExp;

/** The format characters that draw something stay unmarked (Arabic number signs and the marks above a number, end of ayah, Syriac abbreviation mark ...). */
const DRAWN_FORMAT = String.raw`\u{600}-\u{605}\u{6DD}\u{70F}\u{890}\u{891}\u{8E2}\u{110BD}\u{110CD}`;
/** The nonspacing marks that are strongly left-to-right all the same (Kannada vowel signs I and E, Zanabazar Square vowel signs AI and AU, the Bhaiksuki virama): a direction mark's search stops at them. */
const LEFT_TO_RIGHT_MARKS = String.raw`\u{CBF}\u{CC6}\u{11A07}\u{11A08}\u{11C3F}`;
/** The blocks of right-to-left scripts, whose letters a direction mark stands beside (`rtlLetter`). */
const RTL_SCRIPTS = String.raw`\u{590}-\u{8FF}\u{FB1D}-\u{FDFF}\u{FE70}-\u{FEFE}\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}`;
/** Characters marked quietly wherever they stand: look-alikes that draw nothing, private use, unpaired surrogates. */
const QUIET_CLASS = String.raw`\u{2800}\u{FFFC}\u{16FE4}\u{1D159}-\u{1D15A}\u{D800}-\u{DFFF}\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}`;

/** The emoji the property escapes below accept, written out: a wider list would let a joiner hide between two characters that are no emoji. */
const EMOJI_CLASS = [
    String.raw`\u{A9}\u{AE}\u{203C}\u{2049}\u{2122}\u{2139}\u{2194}-\u{2199}\u{21A9}-\u{21AA}\u{231A}-\u{231B}\u{2328}\u{23CF}`,
    String.raw`\u{23E9}-\u{23F3}\u{23F8}-\u{23FA}\u{24C2}\u{25AA}-\u{25AB}\u{25B6}\u{25C0}\u{25FB}-\u{25FE}\u{2600}-\u{2604}\u{260E}`,
    String.raw`\u{2611}\u{2614}-\u{2615}\u{2618}\u{261D}\u{2620}\u{2622}-\u{2623}\u{2626}\u{262A}\u{262E}-\u{262F}\u{2638}-\u{263A}`,
    String.raw`\u{2640}\u{2642}\u{2648}-\u{2653}\u{265F}-\u{2660}\u{2663}\u{2665}-\u{2666}\u{2668}\u{267B}\u{267E}-\u{267F}`,
    String.raw`\u{2692}-\u{2697}\u{2699}\u{269B}-\u{269C}\u{26A0}-\u{26A1}\u{26A7}\u{26AA}-\u{26AB}\u{26B0}-\u{26B1}\u{26BD}-\u{26BE}`,
    String.raw`\u{26C4}-\u{26C5}\u{26C8}\u{26CE}-\u{26CF}\u{26D1}\u{26D3}-\u{26D4}\u{26E9}-\u{26EA}\u{26F0}-\u{26F5}\u{26F7}-\u{26FA}`,
    String.raw`\u{26FD}\u{2702}\u{2705}\u{2708}-\u{270D}\u{270F}\u{2712}\u{2714}\u{2716}\u{271D}\u{2721}\u{2728}\u{2733}-\u{2734}`,
    String.raw`\u{2744}\u{2747}\u{274C}\u{274E}\u{2753}-\u{2755}\u{2757}\u{2763}-\u{2764}\u{2795}-\u{2797}\u{27A1}\u{27B0}\u{27BF}`,
    String.raw`\u{2934}-\u{2935}\u{2B05}-\u{2B07}\u{2B1B}-\u{2B1C}\u{2B50}\u{2B55}\u{3030}\u{303D}\u{3297}\u{3299}\u{1F004}`,
    String.raw`\u{1F02C}-\u{1F02F}\u{1F094}-\u{1F09F}\u{1F0AF}-\u{1F0B0}\u{1F0C0}\u{1F0CF}-\u{1F0D0}\u{1F0F6}-\u{1F0FF}`,
    String.raw`\u{1F170}-\u{1F171}\u{1F17E}-\u{1F17F}\u{1F18E}\u{1F191}-\u{1F19A}\u{1F1AE}-\u{1F1FF}\u{1F201}-\u{1F20F}\u{1F21A}`,
    String.raw`\u{1F22F}\u{1F232}-\u{1F23A}\u{1F23C}-\u{1F23F}\u{1F249}-\u{1F25F}\u{1F266}-\u{1F321}\u{1F324}-\u{1F393}`,
    String.raw`\u{1F396}-\u{1F397}\u{1F399}-\u{1F39B}\u{1F39E}-\u{1F3F0}\u{1F3F3}-\u{1F3F5}\u{1F3F7}-\u{1F4FD}\u{1F4FF}-\u{1F53D}`,
    String.raw`\u{1F549}-\u{1F54E}\u{1F550}-\u{1F567}\u{1F56F}-\u{1F570}\u{1F573}-\u{1F57A}\u{1F587}\u{1F58A}-\u{1F58D}\u{1F590}`,
    String.raw`\u{1F595}-\u{1F596}\u{1F5A4}-\u{1F5A5}\u{1F5A8}\u{1F5B1}-\u{1F5B2}\u{1F5BC}\u{1F5C2}-\u{1F5C4}\u{1F5D1}-\u{1F5D3}`,
    String.raw`\u{1F5DC}-\u{1F5DE}\u{1F5E1}\u{1F5E3}\u{1F5E8}\u{1F5EF}\u{1F5F3}\u{1F5FA}-\u{1F64F}\u{1F680}-\u{1F6C5}`,
    String.raw`\u{1F6CB}-\u{1F6D2}\u{1F6D5}-\u{1F6E5}\u{1F6E9}\u{1F6EB}-\u{1F6F0}\u{1F6F3}-\u{1F6FF}\u{1F7DA}-\u{1F7FF}`,
    String.raw`\u{1F80C}-\u{1F80F}\u{1F848}-\u{1F84F}\u{1F85A}-\u{1F85F}\u{1F888}-\u{1F88F}\u{1F8AE}-\u{1F8AF}\u{1F8BC}-\u{1F8BF}`,
    String.raw`\u{1F8C2}-\u{1F8CF}\u{1F8D9}-\u{1F8FF}\u{1F90C}-\u{1F93A}\u{1F93C}-\u{1F945}\u{1F947}-\u{1F9FF}\u{1FA58}-\u{1FA5F}`,
    String.raw`\u{1FA6E}-\u{1FAFF}\u{1FC00}-\u{1FFFD}`,
].join("");

/**
 * The expressions are built when the module loads, and a phone's JavaScript engine may refuse the Unicode property escapes of the
 * first attempt. Then explicit ranges of the characters that matter most (controls, the bidirectional controls, the zero-width
 * characters, the line separators, a few format characters) and of the emoji blocks stand in, so a failure there never takes
 * the screen that imports this module down with it.
 */
export const buildUnseenPatterns = (make: MakeRegExp = (source, flags) => new RegExp(source, flags)): UnseenPatterns => {
    try {
        return {
            emoji: make(String.raw`^[\p{Extended_Pictographic}\p{Emoji_Presentation}]$`, "u"),
            hidden: make(String.raw`(?![${DRAWN_FORMAT}])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u{2028}\u{2029}${QUIET_CLASS}]`, "u"),
            mark: make(String.raw`^(?![${LEFT_TO_RIGHT_MARKS}])[\p{Mn}\p{Me}]$`, "u"),
            rtlLetter: make(String.raw`^(?=\p{L})[${RTL_SCRIPTS}]$`, "u"),
            source: "properties",
            word: make(String.raw`^[\p{L}\p{M}\p{N}]$`, "u"),
        };
    } catch {
        const controls = String.raw`\u{0}-\u{8}\u{B}-\u{1F}\u{7F}-\u{9F}\u{AD}\u{34F}\u{61C}\u{115F}\u{1160}\u{17B4}\u{17B5}\u{180B}-\u{180F}`;
        const invisible = String.raw`\u{200B}-\u{200F}\u{2028}-\u{202E}\u{2060}-\u{206F}\u{3164}\u{FE00}-\u{FE0F}\u{FEFF}\u{FFA0}\u{FFF0}-\u{FFFB}\u{E0000}-\u{E0FFF}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}`;

        return {
            emoji: make(`^[${EMOJI_CLASS}]$`, "u"),
            hidden: make(`[${controls}${invisible}${QUIET_CLASS}]`, "u"),
            mark: make(
                String.raw`^[\u{300}-\u{36F}\u{483}-\u{489}\u{591}-\u{5BD}\u{5BF}\u{5C1}\u{5C2}\u{5C4}\u{5C5}\u{5C7}\u{610}-\u{61A}\u{64B}-\u{65F}\u{670}\u{6D6}-\u{6DC}\u{6DF}-\u{6E4}\u{6E7}\u{6E8}\u{6EA}-\u{6ED}\u{1AB0}-\u{1AFF}\u{1DC0}-\u{1DFF}\u{20D0}-\u{20FF}\u{FE20}-\u{FE2F}]$`,
                "u",
            ),
            rtlLetter: make(
                String.raw`^[\u{5D0}-\u{5EA}\u{5EF}-\u{5F2}\u{620}-\u{64A}\u{66E}\u{66F}\u{671}-\u{6D3}\u{6D5}\u{6EE}\u{6EF}\u{6FA}-\u{6FC}\u{6FF}\u{710}-\u{72F}\u{74D}-\u{7A5}\u{7B1}\u{7CA}-\u{7EA}\u{800}-\u{815}\u{840}-\u{858}\u{860}-\u{86A}\u{870}-\u{887}\u{889}-\u{88E}\u{8A0}-\u{8C9}\u{FB1D}\u{FB1F}-\u{FB28}\u{FB2A}-\u{FBB1}\u{FBD3}-\u{FD3D}\u{FD50}-\u{FD8F}\u{FD92}-\u{FDC7}\u{FDF0}-\u{FDFB}\u{FE70}-\u{FEFC}]$`,
                "u",
            ),
            source: "fallback",
            word: make(
                String.raw`^[\dA-Za-z\u{AA}\u{B2}\u{B3}\u{B5}\u{B9}\u{BA}\u{BC}-\u{BE}\u{C0}-\u{1FFF}\u{2070}-\u{209F}\u{2150}-\u{218F}\u{2C00}-\u{2DFF}\u{3040}-\u{9FFF}\u{A000}-\u{D7FF}\u{F900}-\u{FDFF}\u{FE20}-\u{FE2F}\u{FE70}-\u{FEFE}\u{FF10}-\u{FF19}\u{FF21}-\u{FF3A}\u{FF41}-\u{FF5A}\u{FF66}-\u{FFDC}\u{10000}-\u{1BC9F}\u{1D400}-\u{1D7FF}\u{1E000}-\u{1EFFF}\u{20000}-\u{3FFFF}]$`,
                "u",
            ),
        };
    }
};

const PATTERNS = buildUnseenPatterns();

const KEYCAP_BASE = /^[#*0-9]$/u;
const KEYCAP = 0x20_e3;
const ZWNJ = 0x20_0c;
const ZWJ = 0x20_0d;
const BLACK_FLAG = 0x1_f3_f4;
const CANCEL_TAG = 0xe_00_7f;
/** The tag letters of the three flags that are emoji sequences (England, Scotland, Wales). */
const SUBDIVISIONS = ["gbeng", "gbsct", "gbwls"];

/** Scripts that write a joiner or non-joiner between their own letters (Persian, Urdu, Indic scripts, Khmer, Myanmar, Mongolian). */
export const JOINER_SCRIPT_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x6_00, 0x6_ff],
    [0x7_00, 0x7_7f],
    [0x8_60, 0x8_ff],
    [0x9_00, 0xd_ff],
    [0x10_00, 0x10_9f],
    [0x17_80, 0x17_ff],
    [0x18_00, 0x18_af],
    [0xfb_50, 0xfd_ff],
    [0xfe_70, 0xfe_fe],
];

/** Scripts that are written without spaces and take a zero-width space between words (Thai, Lao, Burmese, Khmer). */
export const SPACE_SCRIPT_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0xe_00, 0xe_ff],
    [0x10_00, 0x10_9f],
    [0x17_80, 0x17_ff],
    [0xa9_e0, 0xa9_ff],
    [0xaa_60, 0xaa_7f],
];

/** Right-to-left scripts, which take a direction mark beside their letters (Hebrew, Arabic, Syriac, Thaana, and their presentation forms). */
export const RTL_SCRIPT_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x5_90, 0x8_ff],
    [0xfb_1d, 0xfd_3f],
    [0xfd_50, 0xfd_ff],
    [0xfe_70, 0xfe_fe],
];

/**
 * What says nothing about the direction of a line: controls, digits, spaces, punctuation, symbols, combining marks. The first character that
 * is not one of these (and not a hidden one) decides. A character missing here counts as a letter of no right-to-left script, so a line
 * is taken for a right-to-left one too seldom, never too often.
 */
export const DIRECTIONLESS_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x00, 0x40],
    [0x5b, 0x60],
    [0x7b, 0xa9],
    [0xab, 0xb4],
    [0xb6, 0xb9],
    [0xbb, 0xbf],
    [0xd7, 0xd7],
    [0xf7, 0xf7],
    [0x3_00, 0x3_6f],
    [0x5_91, 0x5_cf],
    [0x5_f3, 0x5_f4],
    [0x6_00, 0x6_1f],
    [0x6_4b, 0x6_6d],
    [0x6_70, 0x6_70],
    [0x6_d4, 0x6_d4],
    [0x6_d6, 0x6_e4],
    [0x6_e7, 0x6_ed],
    [0x6_f0, 0x6_f9],
    [0x6_fd, 0x6_fe],
    [0x7_00, 0x7_0f],
    [0x7_11, 0x7_11],
    [0x7_30, 0x7_4a],
    [0x7_a6, 0x7_b0],
    [0x7_c0, 0x7_c9],
    [0x7_eb, 0x7_f3],
    [0x7_f6, 0x7_f9],
    [0x7_fd, 0x7_ff],
    [0x8_16, 0x8_19],
    [0x8_1b, 0x8_23],
    [0x8_25, 0x8_27],
    [0x8_29, 0x8_3f],
    [0x8_59, 0x8_5f],
    [0x8_88, 0x8_88],
    [0x8_90, 0x8_9f],
    [0x8_ca, 0x8_ff],
    [0x16_80, 0x16_80],
    [0x20_00, 0x20_6f],
    [0x20_a0, 0x20_ff],
    [0x21_90, 0x2b_ff],
    [0x2e_00, 0x2e_2e],
    [0x2e_30, 0x2e_7f],
    [0x30_00, 0x30_04],
    [0x30_08, 0x30_20],
    [0xfb_1e, 0xfb_1e],
    [0xfb_29, 0xfb_29],
    [0xfb_b2, 0xfb_d2],
    [0xfd_3e, 0xfd_4f],
    [0xfd_90, 0xfd_91],
    [0xfd_c8, 0xfd_cf],
    [0xfd_fc, 0xfe_6f],
    [0xfe_ff, 0xfe_ff],
    [0xff_01, 0xff_20],
    [0xff_3b, 0xff_40],
    [0xff_5b, 0xff_65],
    [0x1_f0_00, 0x1_fa_ff],
];

/** Where ideographs are, which may take an ideographic variation selector (a name written in Japanese, for one). */
export const IDEOGRAPH_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x2e_80, 0x2f_df],
    [0x30_05, 0x30_07],
    [0x34_00, 0x4d_bf],
    [0x4e_00, 0x9f_ff],
    [0xf9_00, 0xfa_ff],
    [0x2_00_00, 0x3_ff_ff],
];

const within = (ranges: ReadonlyArray<readonly [number, number]>, codePoint: number | undefined): boolean =>
    codePoint !== undefined && ranges.some(([low, high]) => codePoint >= low && codePoint <= high);

/** One code point of the text and where it starts (UTF-16 offset). `written`: how the text to draw writes it, where that is not the character itself. */
type Unit = { at: number; character: string; code: number; written?: string };

const unitsOf = (text: string): Unit[] => {
    const units: Unit[] = [];
    let at = 0;

    for (const character of text) {
        units.push({ at, character, code: character.codePointAt(0) ?? 0 });
        at += character.length;
    }

    return units;
};

/** Characters that look like a space and are not one: no-break and wide and narrow spaces, the ideographic space. */
const SPACE_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0xa0, 0xa0],
    [0x16_80, 0x16_80],
    [0x20_00, 0x20_0a],
    [0x20_2f, 0x20_2f],
    [0x20_5f, 0x20_5f],
    [0x30_00, 0x30_00],
];

/** Marked quietly wherever they stand: look-alikes that draw nothing, private use, unpaired surrogates. */
const QUIET_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x28_00, 0x28_00],
    [0xff_fc, 0xff_fc],
    [0x1_6f_e4, 0x1_6f_e4],
    [0x1_d1_59, 0x1_d1_5a],
    [0xd8_00, 0xdf_ff],
    [0xe0_00, 0xf8_ff],
    [0xf_00_00, 0xf_ff_fd],
    [0x10_00_00, 0x10_ff_fd],
];

const isEmoji = (unit: Unit | undefined, emoji: RegExp): boolean => unit !== undefined && emoji.test(unit.character);

const isEmojiSelector = (code: number): boolean => code === 0xfe_0e || code === 0xfe_0f;

/** The tag characters of well-formed subdivision flags: the units after a black flag, up to and with the cancel tag. */
const flagTags = (units: Unit[]): Set<number> => {
    const inFlag = new Set<number>();

    for (const [index, unit] of units.entries()) {
        if (unit.code !== BLACK_FLAG) {
            continue;
        }

        for (const code of SUBDIVISIONS) {
            const tags = [...code].map((letter) => 0xe_00_00 + (letter.codePointAt(0) ?? 0));
            const run = units.slice(index + 1, index + 2 + tags.length);

            if (run.length === tags.length + 1 && tags.every((tag, offset) => run[offset]?.code === tag) && run.at(-1)?.code === CANCEL_TAG) {
                for (let offset = index + 1; offset <= index + 1 + tags.length; offset += 1) {
                    inFlag.add(offset);
                }
            }
        }
    }

    return inFlag;
};

/** A mark's own kind: the text stays as drawn, or it is spelled out and does or does not raise the warning. */
type Kind = "alarm" | "plain" | "quiet";

/** A ZWJ between emoji, where the first may carry its own emoji selector, joins them into one picture. */
const joinsEmoji = (units: Unit[], index: number, emoji: RegExp): boolean => {
    const before = units[index - 1];
    const base = before !== undefined && isEmojiSelector(before.code) && isEmoji(units[index - 2], emoji) ? units[index - 2] : before;

    return isEmoji(base, emoji) && isEmoji(units[index + 1], emoji);
};

/** An emoji selector after an emoji, or after a keycap base that is followed by the keycap, belongs where it stands. */
const selectsEmoji = (units: Unit[], index: number, emoji: RegExp): boolean => {
    const before = units[index - 1];

    return isEmoji(before, emoji) || (before !== undefined && KEYCAP_BASE.test(before.character) && units[index + 1]?.code === KEYCAP);
};

const isIdeographSelector = (code: number): boolean => (code >= 0xe_01_00 && code <= 0xe_01_ef) || (code >= 0xfe_00 && code <= 0xfe_0d);

const BYTE_ORDER_MARK = 0xfe_ff;
const ZERO_WIDTH_SPACE = 0x20_0b;
/** The left-to-right and right-to-left marks. The Arabic letter mark is ordinary nowhere. */
const DIRECTION_MARKS: ReadonlySet<number> = new Set([0x20_0e, 0x20_0f]);
const DIGIT = /^\d$/u;

/** What the rule reads about one text: the expressions, and what the text is. `isNarrow`: for {@link concealsText}, not for the card. */
type Reading = { inFlag: ReadonlySet<number>; inRtlLine: Uint8Array; isNarrow: boolean; kind: UnseenKind; patterns: UnseenPatterns };

/** A letter of `ranges` that is seen: the blocks hold a few marks of their own, and on the card one mark never explains another. */
const isLetterOf = (ranges: ReadonlyArray<readonly [number, number]>, unit: Unit | undefined, { isNarrow, patterns }: Reading): boolean =>
    unit !== undefined && within(ranges, unit.code) && (isNarrow || !patterns.hidden.test(unit.character));

/** 1 for each unit on a line whose first letter is one of a right-to-left script: that is how such a line starts, and a command line does not. */
const rightToLeftLines = (units: Unit[], { hidden }: UnseenPatterns): Uint8Array => {
    const inLine = new Uint8Array(units.length);
    let start = 0;
    let first: Unit | undefined;

    for (const [index, unit] of units.entries()) {
        if (first === undefined && !within(DIRECTIONLESS_RANGES, unit.code) && !hidden.test(unit.character)) {
            first = unit;
        }

        if (unit.character === "\n" || index === units.length - 1) {
            inLine.fill(within(RTL_SCRIPT_RANGES, first?.code) ? 1 : 0, start, index + 1);
            start = index + 1;
            first = undefined;
        }
    }

    return inLine;
};

/** The marks of Mongolian spelling, each right after its letter. */
const isMongolianMark = (units: Unit[], index: number): boolean => {
    const code = units[index]?.code ?? 0;

    return code >= 0x18_0b && code <= 0x18_0f && within([[0x18_20, 0x18_aa]], units[index - 1]?.code);
};

/** Whether a text of this kind shows every mark: two commands or paths that differ by one look the same. */
const showsAll = (kind: UnseenKind): boolean => kind === "argument" || kind === "command";

/** Marked quietly whatever is around: look-alikes and private use say nothing about what runs; a space that is not one only matters in a command or a path; a file that starts with a byte order mark is an ordinary file. */
const isQuietByItself = (code: number, index: number, kind: UnseenKind): boolean =>
    within(QUIET_RANGES, code) || (showsAll(kind) && within(SPACE_RANGES, code)) || (kind === "file" && index === 0 && code === BYTE_ORDER_MARK);

/**
 * Whether the direction mark at `index` is ordinary there: beside a right-to-left letter, or on a line that starts with one, but not right by
 * a digit, whose number it can reorder. In an argument that holds a command only what is beside it counts; in a command nothing does.
 */
const ordersWords = (units: Unit[], index: number, reading: Reading): boolean => {
    if (reading.kind === "command") {
        return false;
    }

    const sides = [units[index - 1], units[index + 1]];
    const isLineRead = reading.kind !== "argument" && reading.inRtlLine[index] === 1;

    return (
        sides.some((unit) => isLetterOf(RTL_SCRIPT_RANGES, unit, reading)) ||
        (isLineRead && sides.every((unit) => unit === undefined || !DIGIT.test(unit.character)))
    );
};

const kindOf = (units: Unit[], index: number, reading: Reading): Kind => {
    const { inFlag, kind, patterns } = reading;
    const code = units[index]?.code;

    if (code === undefined) {
        return "plain";
    }

    const isCommand = kind === "command";

    if (
        inFlag.has(index) ||
        (code === ZWJ && joinsEmoji(units, index, patterns.emoji)) ||
        (isEmojiSelector(code) && selectsEmoji(units, index, patterns.emoji))
    ) {
        return showsAll(kind) ? "quiet" : "plain";
    }

    const near = (ranges: ReadonlyArray<readonly [number, number]>): boolean[] => [
        isLetterOf(ranges, units[index - 1], reading),
        isLetterOf(ranges, units[index + 1], reading),
    ];

    if (code === ZWJ || code === ZWNJ) {
        // Between two letters of a script that uses them; outside a command one such letter is enough (a Persian suffix after a Latin
        // word, an old Malayalam joiner before a space).
        const sides = near(JOINER_SCRIPT_RANGES);

        return sides.every(Boolean) || (!isCommand && sides.includes(true)) ? "quiet" : "alarm";
    }

    const isWordSpace = !isCommand && code === ZERO_WIDTH_SPACE && near(SPACE_SCRIPT_RANGES).includes(true);

    if (
        isWordSpace ||
        (DIRECTION_MARKS.has(code) && ordersWords(units, index, reading)) ||
        (!showsAll(kind) && isMongolianMark(units, index)) ||
        isQuietByItself(code, index, kind)
    ) {
        return "quiet";
    }

    return isIdeographSelector(code) && within(IDEOGRAPH_RANGES, units[index - 1]?.code) ? "quiet" : "alarm";
};

export type UnseenOptions = {
    /** What the text is. A `\r\n` is plain layout in a file or prose, and marked in a command: the shell reads the `\r`. */
    kind: UnseenKind;
    /** The expressions to read with; the ones built when the module loaded by default. */
    patterns?: UnseenPatterns;
};

/** `folded`: the rest of a text with too many marks for an element each. They are written `<U+200B>` in it, and whoever draws it says so. */
export type UnseenPiece =
    | { alarm: boolean; character: string; codePoint: number; kind: "mark"; label: string }
    | { kind: "folded"; text: string }
    | { kind: "text"; text: string };

export type UnseenText = {
    /** At least one mark has no explanation: the person is told the text has hidden characters. */
    hasAlarm: boolean;
    /** Any mark at all, quiet or not. */
    hasMarks: boolean;
    pieces: UnseenPiece[];
    /** The same text as one string, with each mark spelled `<U+202E>`; a literal `<U+` is spelled so that it cannot pass for a mark. */
    plain: string;
};

/** `U+202E`: the code point as people write it, at least four digits. */
export const codePointLabel = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;

/** What a literal `<U+` becomes in a plain string: the `<` is itself spelled, as a mark never is. */
const ESCAPED_OPEN = `<${codePointLabel(0x3c)}>U+`;

const NAMES: Readonly<Record<number, string>> = {
    0x00_0d: "carriage return",
    0x00_a0: "no-break space",
    0x00_ad: "soft hyphen",
    0x20_0b: "zero width space",
    0x20_0c: "zero width non-joiner",
    0x20_0d: "zero width joiner",
    0x20_0e: "left-to-right mark",
    0x20_0f: "right-to-left mark",
    0x20_28: "line separator",
    0x20_29: "paragraph separator",
    0x20_2a: "left-to-right embedding",
    0x20_2b: "right-to-left embedding",
    0x20_2c: "pop directional formatting",
    0x20_2d: "left-to-right override",
    0x20_2e: "right-to-left override",
    0x20_2f: "narrow no-break space",
    0x20_5f: "medium mathematical space",
    0x20_60: "word joiner",
    0x20_66: "left-to-right isolate",
    0x20_67: "right-to-left isolate",
    0x20_68: "first strong isolate",
    0x20_69: "pop directional isolate",
    0x28_00: "braille pattern blank",
    0x30_00: "ideographic space",
    0xfe_ff: "byte order mark",
    0xff_fc: "object replacement character",
};

/** The name of a character that is spelled out, as a reader would say it. */
const nameOf = (codePoint: number): string => {
    const known = NAMES[codePoint];

    if (known !== undefined) {
        return known;
    }

    if (codePoint >= 0xe_00_00 && codePoint <= 0xe_00_7f) {
        return "tag character";
    }

    if ((codePoint >= 0xfe_00 && codePoint <= 0xfe_0f) || (codePoint >= 0xe_01_00 && codePoint <= 0xe_01_ef)) {
        return "variation selector";
    }

    if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
        return "control character";
    }

    if (codePoint >= 0xd8_00 && codePoint <= 0xdf_ff) {
        return "unpaired surrogate";
    }

    if ((codePoint >= 0xe0_00 && codePoint <= 0xf8_ff) || codePoint >= 0xf_00_00) {
        return "private use character";
    }

    if (within(SPACE_RANGES, codePoint)) {
        return "space that is not a plain space";
    }

    return "invisible character";
};

/** What a screen reader says for a mark: its code, then its name. */
export const unseenName = (codePoint: number): string => `${codePointLabel(codePoint)}, ${nameOf(codePoint)}`;

const isLayout = (character: string): boolean => character === "\n" || character === "\t";

/** The kind of the character at `index`, which is one that may be marked: a carriage return, or a hidden character. */
const kindAt = (units: Unit[], index: number, reading: Reading): Kind => {
    if (units[index]?.code !== 0x0d) {
        return kindOf(units, index, reading);
    }

    return reading.kind !== "command" && units[index + 1]?.character === "\n" ? "plain" : "alarm";
};

/** Whether a character may be marked at all: a carriage return, a hidden character, or in a command or a path a space that is not one. */
const isMarkable = ({ character, code }: Unit, { kind, patterns }: Reading): boolean =>
    code === 0x0d || (!isLayout(character) && (patterns.hidden.test(character) || (showsAll(kind) && within(SPACE_RANGES, code))));

/** The most pieces (runs of text and marks) a card draws as elements of its own: a text of a million hidden characters must not hang the page. */
export const MAX_UNSEEN_PIECES = 1000;

/** A text, or a part of one that is judged on its own. */
type UnseenPart = { kind: UnseenKind; units: Unit[] };

/** Marks the parts of a text, each judged as what it is. */
const markParts = (parts: ReadonlyArray<UnseenPart>, patterns: UnseenPatterns): UnseenText => {
    const pieces: UnseenPiece[] = [];
    let plain = "";
    let run = "";
    let folded = "";
    let hasAlarm = false;
    let hasMarks = false;

    const flush = (isLast: boolean): void => {
        if (run === "") {
            return;
        }

        const escaped = run.replaceAll("<U+", () => ESCAPED_OPEN);

        // A last run with nothing folded before it holds no mark: it is drawn as it is.
        if (pieces.length < MAX_UNSEEN_PIECES || (isLast && folded === "")) {
            pieces.push({ kind: "text", text: run });
        } else {
            folded += escaped;
        }

        plain += escaped;
        run = "";
    };

    for (const { kind, units } of parts) {
        const reading: Reading = { inFlag: flagTags(units), inRtlLine: rightToLeftLines(units, patterns), isNarrow: false, kind, patterns };

        for (const [index, unit] of units.entries()) {
            const { character, code } = unit;
            const mark: Kind = isMarkable(unit, reading) ? kindAt(units, index, reading) : "plain";

            if (mark === "plain") {
                run += unit.written ?? character;
                continue;
            }

            flush(false);

            const alarm = mark === "alarm";
            const label = codePointLabel(code);

            hasAlarm ||= alarm;
            hasMarks = true;
            plain += `<${label}>`;

            if (pieces.length < MAX_UNSEEN_PIECES) {
                pieces.push({ alarm, character, codePoint: code, kind: "mark", label });
            } else {
                folded += `<${label}>`;
            }
        }
    }

    flush(true);

    if (folded !== "") {
        pieces.push({ kind: "folded", text: folded });
    }

    return { hasAlarm, hasMarks, pieces, plain };
};

/** Bidirectional embeddings, overrides and isolates: they reorder what is drawn wherever they stand. */
const BIDI_CONTROL_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x20_2a, 0x20_2e],
    [0x20_66, 0x20_69],
];

/** Tag characters, which spell text nobody sees (a subdivision flag's own tags are never marked), and variation selectors, which carry a byte each after any character. */
const PAYLOAD_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0xfe_00, 0xfe_0f],
    [0xe_00_00, 0xe_00_7f],
    [0xe_01_00, 0xe_01_ef],
];

/** Direction marks (ALM, LRM, RLM): beside digits and neutrals they reorder what is drawn, beside right-to-left letters they are ordinary. */
const DIRECTION_MARK_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x6_1c, 0x6_1c],
    [0x20_0e, 0x20_0f],
];

/**
 * Characters that draw nothing and can split a word into one that looks like another, named here because a fallback expression may miss
 * them: the zero-width space, non-joiner and joiner, the combining grapheme joiner, the Hangul fillers, the Khmer and Mongolian blanks, the
 * word joiner and invisible operators, the deprecated format characters, a byte order mark, the interlinear annotation and shorthand format
 * controls. Any other hidden character splits a word too, unless {@link SEEN_OR_BREAKING_RANGES} names it.
 */
const WORD_SPLITTER_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x3_4f, 0x3_4f],
    [0x11_5f, 0x11_60],
    [0x17_b4, 0x17_b5],
    [0x18_0b, 0x18_0f],
    [0x20_0b, 0x20_0d],
    [0x20_60, 0x20_65],
    [0x20_6a, 0x20_6f],
    [0x31_64, 0x31_64],
    [0xfe_ff, 0xfe_ff],
    [0xff_a0, 0xff_a0],
    [0xff_f9, 0xff_fb],
    [0x1_bc_a0, 0x1_bc_a3],
];

/** Hidden characters that do not count as splitting a word: control characters (a carriage return, a form feed, an escape), a soft hyphen, which shows where it breaks a line, and the line and paragraph separators. */
const SEEN_OR_BREAKING_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x0, 0x1f],
    [0x7f, 0x9f],
    [0xad, 0xad],
    [0x20_28, 0x20_29],
];

/** Look-alikes of nothing that only the card marks: to the narrower rule each is a character of its own, which ends a word. */
const SHOWN_ONLY_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0xff_fc, 0xff_fc],
    [0x1_6f_e4, 0x1_6f_e4],
];

/** A character a reader does not see: a carriage return or a hidden character. */
const isUnseen = ({ character, code }: Unit, patterns: UnseenPatterns): boolean =>
    code === 0x0d || (!isLayout(character) && patterns.hidden.test(character) && !within(SHOWN_ONLY_RANGES, code));

/**
 * Hidden characters the bidirectional algorithm takes no direction from (its boundary neutrals, and selectors, which take the direction of
 * what they follow). A direction mark is ordinary beside a right-to-left letter across these, never across one that ends a paragraph or
 * a line, a tab, or a hidden character that is itself strongly left-to-right (a Hangul filler, private use). Nonspacing and enclosing
 * marks are crossed too (`patterns.mark`); a spacing mark, and the few nonspacing ones that are left-to-right, are not.
 */
const BOUNDARY_NEUTRAL_RANGES: ReadonlyArray<readonly [number, number]> = [
    [0x0, 0x8],
    [0xe, 0x1b],
    [0x7f, 0x84],
    [0x86, 0x9f],
    [0xad, 0xad],
    [0x18_0b, 0x18_0f],
    [0x20_0b, 0x20_0d],
    [0x20_60, 0x20_64],
    [0x20_6a, 0x20_6f],
    [0xfe_00, 0xfe_0f],
    [0xfe_ff, 0xfe_ff],
    [0xff_f0, 0xff_f8],
    [0x1_bc_a0, 0x1_bc_a3],
    [0x1_d1_73, 0x1_d1_7a],
    [0xe_00_00, 0xe_0f_ff],
];

/** The nearest unit before and after each index that `skip` does not pass over, in one pass each way, so a long run of hidden characters is read once. */
type Neighbours = { after: (Unit | undefined)[]; before: (Unit | undefined)[] };

const neighboursOf = (units: Unit[], skip: (unit: Unit) => boolean): Neighbours => {
    const before: (Unit | undefined)[] = [];
    const after: (Unit | undefined)[] = Array.from({ length: units.length });
    let last: Unit | undefined;

    for (const unit of units) {
        before.push(last);
        last = skip(unit) ? last : unit;
    }

    last = undefined;

    for (let index = units.length - 1; index >= 0; index -= 1) {
        const unit = units[index];

        after[index] = last;
        last = unit === undefined || skip(unit) ? last : unit;
    }

    return { after, before };
};

/** What the narrower rule reads around one alarm: the units past hidden characters (a word's letters), and past boundary neutrals and nonspacing marks (a direction mark's letter). */
type Surroundings = { direction: Neighbours; word: Neighbours };

/** Whether the alarm at `index` is one that hides or reorders text, by the narrower line {@link concealsText} draws. */
const concealsAt = (index: number, { character, code }: Unit, patterns: UnseenPatterns, around: Surroundings): boolean => {
    if (within(BIDI_CONTROL_RANGES, code) || within(PAYLOAD_RANGES, code)) {
        return true;
    }

    if (within(DIRECTION_MARK_RANGES, code)) {
        // Ordinary only by a letter of a right-to-left script: two marks side by side, or a right-to-left mark on a digit, stand by none.
        const isRtlLetter = (unit: Unit | undefined): boolean => unit !== undefined && patterns.rtlLetter.test(unit.character);

        return !isRtlLetter(around.direction.before[index]) && !isRtlLetter(around.direction.after[index]);
    }

    if (!within(WORD_SPLITTER_RANGES, code) && (within(SEEN_OR_BREAKING_RANGES, code) || !patterns.hidden.test(character))) {
        return false;
    }

    // A byte order mark at the very start is a file's or a paste's own; anywhere else it is a zero-width no-break space.
    const isWordCharacter = (unit: Unit | undefined): boolean => unit !== undefined && patterns.word.test(unit.character);

    return !(code === BYTE_ORDER_MARK && index === 0) && isWordCharacter(around.word.before[index]) && isWordCharacter(around.word.after[index]);
};

/**
 * How {@link concealsText} reads each kind: what explains a mark on the card alone (the line it stands on, the scripts of a file, Mongolian
 * spelling) must not let a call run unasked, so a file is held to what explains a mark in a command, and words to what does in an argument.
 */
const NARROW_KINDS: Readonly<Record<UnseenKind, UnseenKind>> = { argument: "argument", command: "command", file: "command", prose: "argument" };

/**
 * Whether `text` holds a character that hides or reorders what a person would read: a bidirectional control, a tag character or a
 * misplaced variation selector anywhere, a direction mark that stands by no right-to-left letter, and a character that draws nothing
 * where it splits a word (a letter or digit on each side, past any other hidden character). The backend holds a call that would run
 * unasked to this narrower rule (`inputConcealsText`). {@link markUnseen} shows every character it counts, and warns for all but
 * those {@link NARROW_KINDS} keeps for the card; it warns for soft hyphens, line separators, control characters and a lone carriage return too.
 */
export const concealsText = (text: string, { kind, patterns = PATTERNS }: UnseenOptions): boolean => {
    const units = unitsOf(text);
    const reading: Reading = { inFlag: flagTags(units), inRtlLine: new Uint8Array(units.length), isNarrow: true, kind: NARROW_KINDS[kind], patterns };
    const alarms = units.flatMap((unit, index) => (isMarkable(unit, reading) && kindAt(units, index, reading) === "alarm" ? [index] : []));

    if (alarms.length === 0) {
        return false;
    }

    const around: Surroundings = {
        direction: neighboursOf(units, (unit) => within(BOUNDARY_NEUTRAL_RANGES, unit.code) || patterns.mark.test(unit.character)),
        word: neighboursOf(units, (unit) => isUnseen(unit, patterns)),
    };

    return alarms.some((index) => {
        const unit = units[index];

        return unit !== undefined && concealsAt(index, unit, patterns, around);
    });
};

/**
 * Splits `text` into plain pieces and marks. Nothing is removed or changed in the text pieces; a mark carries the character it
 * stands for. Characters with no mark are returned as they were, in the longest runs possible.
 *
 * Past {@link MAX_UNSEEN_PIECES} the rest is one `folded` piece, with each mark in it written `<U+200B>` where it stands: nothing is
 * left out and the page stays fast. Whether the text warns (`hasAlarm`) is still decided by every mark's own kind, the folded ones
 * included, exactly as the Rust twin decides it: folding a text never makes it warn, and never lets an alarm go unwarned.
 */
export const markUnseen = (text: string, { kind, patterns = PATTERNS }: UnseenOptions): UnseenText => markParts([{ kind, units: unitsOf(text) }], patterns);

/**
 * The device tool that writes a file, by the name a run gives it: the core's own `fs_write` (`FILE_WRITE_TOOL` in Rust), or the runtime name
 * the model sees, `device_<tag>__fs_write` with a `_2`, `_3` ... after it when two computers share a tag (`deviceRuntimeToolName` in the
 * backend). An MCP tool's runtime name never starts with `device_`.
 */
const FILE_WRITE_TOOL = /^(?:fs_write|device_[\da-z]{0,6}__fs_write(?:_\d+)?)$/u;

/** Whether `toolName` writes a file, so that the top-level `content` of its arguments is a file's. */
export const isFileWrite = (toolName: string | undefined): boolean => toolName !== undefined && FILE_WRITE_TOOL.test(toolName);

/** How many levels of objects and arrays of a call's arguments are read, the outermost counted. Deeper nesting is not read at all, and says so (`tooDeep`), so a reader fails closed instead of running out of stack. */
export const MAX_INPUT_DEPTH = 64;

/** One string of a call's arguments and what it is, or, once, the mark that the arguments nest deeper than {@link MAX_INPUT_DEPTH}. */
export type InputText = { kind: UnseenKind; text: string; tooDeep?: true };

/** The arguments that hold a command or a path, by any tool and at any depth. The Rust twin has the same list. */
const COMMAND_FIELDS: ReadonlySet<string> = new Set(["command", "cwd", "path", "workingDir"]);

/** What the field `name` of an object holds. Everything in an argument that holds a command is one. */
const kindOfField = (name: string, holder: UnseenKind): UnseenKind => (holder === "argument" || COMMAND_FIELDS.has(name) ? "argument" : "prose");

/**
 * Every string of the arguments of a call, the keys too, and what each is: the top-level `content` of a file write (`isFileWrite`) is a
 * file's (a byte order mark at its start is ordinary), and what a `command`, `cwd`, `path` or `workingDir` holds is an `argument`;
 * everything else is prose, the `content` of any other tool (an MCP server's) too.
 * Judge these, not the arguments written as JSON, where a carriage return or an escape character is already spelled `\\r` or `\\u001b`
 * and so hides nothing. The Rust twin is `unseen::input_alarm`.
 */
export const inputTexts = (input: unknown, toolName?: string): InputText[] => {
    const texts: InputText[] = [];
    let isTooDeep = false;
    const visit = (value: unknown, kind: UnseenKind, depth: number): void => {
        if (isTooDeep) {
            return;
        }

        if (depth >= MAX_INPUT_DEPTH && value !== null && typeof value === "object") {
            isTooDeep = true;
            texts.push({ kind: "prose", text: "", tooDeep: true });
        } else if (typeof value === "string") {
            texts.push({ kind, text: value });
        } else if (Array.isArray(value)) {
            for (const entry of value) {
                visit(entry, kind === "argument" ? kind : "prose", depth + 1);
            }
        } else if (value !== null && typeof value === "object") {
            for (const [key, entry] of Object.entries(value)) {
                texts.push({ kind: "prose", text: key });
                visit(entry, kindOfField(key, kind), depth + 1);
            }
        }
    };

    if (input !== null && typeof input === "object" && !Array.isArray(input)) {
        for (const [key, entry] of Object.entries(input)) {
            texts.push({ kind: "prose", text: key });
            visit(entry, key === "content" && isFileWrite(toolName) ? "file" : kindOfField(key, "prose"), 1);
        }
    } else {
        visit(input, "prose", 0);
    }

    return texts;
};

/** Whether the arguments of a call hold a hidden character that nothing explains, each string judged by what it is ({@link inputTexts}), or nest too deep to be read. */
export const inputHidesText = (input: unknown, toolName?: string): boolean =>
    inputTexts(input, toolName).some(({ kind, text, tooDeep }) => tooDeep === true || markUnseen(text, { kind }).hasAlarm);

/** A string of printed JSON, one cut off at the end too, or a bracket. JSON writes a line feed in a string as `\\n`, so a real one ends it. */
const STRING_OR_BRACKET = /"(?:[^"\\\n]|\\[^\n])*"?|[[\]{}]/gu;
/** One character of a JSON string as it is written there. */
const WRITTEN_CHARACTER = /\\u[\dA-Fa-f]{4}|\\[^\n]|[^\\]/gu;
const ESCAPES: ReadonlyMap<string, string> = new Map([
    [String.raw`\b`, "\b"],
    [String.raw`\f`, "\f"],
    [String.raw`\n`, "\n"],
    [String.raw`\r`, "\r"],
    [String.raw`\t`, "\t"],
]);
/** How indented JSON of an object or a list starts. */
const PRINTED_JSON = /^[[{]\n {2}/u;

/** The character a JSON string means by `written`. */
const characterOf = (written: string): string => {
    if (!written.startsWith("\\")) {
        return written;
    }

    return written.startsWith(String.raw`\u`) && written.length === 6
        ? String.fromCodePoint(Number.parseInt(written.slice(2), 16))
        : (ESCAPES.get(written) ?? written.slice(1));
};

/** The characters a JSON string stands for, each with how it is written there. */
const unitsOfWritten = (content: string): Unit[] =>
    Array.from(content.matchAll(WRITTEN_CHARACTER), ({ 0: written, index }) => {
        const character = characterOf(written);

        return { at: index, character, code: character.codePointAt(0) ?? 0, written };
    });

/**
 * The arguments of a call as printed JSON, in the parts {@link inputTexts} judges: each string by the field it is in and as the characters it
 * stands for, so a mark that is drawn is judged as the call was. Arguments that are one string are words, as there.
 */
const partsOfPrinted = (printed: string, toolName: string | undefined): UnseenPart[] => {
    if (!PRINTED_JSON.test(printed)) {
        return [{ kind: "prose", units: unitsOf(printed) }];
    }

    const parts: UnseenPart[] = [];
    const outer: UnseenKind[] = [];
    let holder: UnseenKind = "prose";
    let value: UnseenKind = "prose";
    let from = 0;

    for (const { 0: token, index } of printed.matchAll(STRING_OR_BRACKET)) {
        if (token === "{" || token === "[") {
            outer.push(holder);
            holder = value === "argument" ? "argument" : "prose";
            value = holder;
        } else if (token === "}" || token === "]") {
            holder = outer.pop() ?? "prose";
            value = holder;
        } else {
            const end = index + token.length;
            const isKey = printed[end] === ":";
            const content = token.length > 1 && token.endsWith(`"`) ? token.slice(1, -1) : token.slice(1);

            parts.push({ kind: "prose", units: unitsOf(printed.slice(from, index + 1)) }, { kind: isKey ? "prose" : value, units: unitsOfWritten(content) });
            from = index + 1 + content.length;

            if (isKey) {
                value = outer.length === 1 && content === "content" && isFileWrite(toolName) ? "file" : kindOfField(content, holder);
            }
        }
    }

    return [...parts, { kind: "prose", units: unitsOf(printed.slice(from)) }];
};

/**
 * The arguments of a call as indented JSON (`printed`), for a card to draw. `hidesText` is the verdict on the call, from
 * {@link inputHidesText} or the server: where that says nothing is hidden, no mark is drawn as a warning.
 */
export const markPrintedInput = (printed: string, { hidesText, toolName }: { hidesText: boolean; toolName?: string }): UnseenText => {
    const marked = markParts(partsOfPrinted(printed, toolName), PATTERNS);

    return hidesText
        ? marked
        : { ...marked, hasAlarm: false, pieces: marked.pieces.map((piece) => (piece.kind === "mark" ? { ...piece, alarm: false } : piece)) };
};

/** What each field of a coding agent's request holds, for every card that draws or judges one. */
export const REQUEST_KINDS = {
    command: "command",
    folder: "command",
    options: "prose",
    plan: "prose",
    target: "command",
    tool: "command",
} as const satisfies Record<string, UnseenKind>;

/** Whether anything an agent wrote on a request holds a hidden character that nothing explains. The core judges its own (`acp_permission.rs`). */
export const requestHidesText = ({
    options,
    ...fields
}: { [field in Exclude<keyof typeof REQUEST_KINDS, "options">]?: string } & { options: ReadonlyArray<{ name: string }> }): boolean =>
    options.some(({ name }) => markUnseen(name, { kind: REQUEST_KINDS.options }).hasAlarm) ||
    (["command", "folder", "plan", "target", "tool"] as const).some((field) => markUnseen(fields[field] ?? "", { kind: REQUEST_KINDS[field] }).hasAlarm);

/** The warning line the desktop window shows once beside a request that holds an alarm. */
export const UNSEEN_WARNING = "This request contains hidden characters. Where it is shown here, each one is written as its code.";

/** What the desktop window writes before a `folded` piece. */
export const FOLDED_NOTE = "[There are too many hidden characters to mark each one. From here on they are written in the text, like <U+200B>.]";
