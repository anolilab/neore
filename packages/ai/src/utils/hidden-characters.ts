/**
 * The one table of characters that draw nothing or reorder what is around them, for the two that read it: the cleaner, which removes them from
 * text a model gets (`hidden-text.ts`), and the approval cards, which write them out (`unseen-text.ts`). A character is added or changed here,
 * for both. `hidden-characters.test.ts` compares the two over every code point; they differ only in this, on purpose:
 *
 * - A visible symbol with a selector U+FE00 to U+FE0D (a math variant): the cleaner keeps it, since it draws a variant. The card warns.
 * - A joiner, a zero-width space, a direction mark or a Mongolian mark among the letters that use it: the cleaner removes it, since one between
 *   each two letters can carry a hidden text to a model. The card shows it without a warning, since a person sees it there.
 * - A look-alike that draws nothing (the braille blank, the object replacement character), private use and unpaired surrogates: the
 *   cleaner keeps them, since they are characters of their own to a model. The card shows them without a warning.
 * - A carriage return before a line feed: the cleaner removes it, so a prompt has one kind of line end. In words the card leaves it alone.
 */

export type CodePointRanges = ReadonlyArray<readonly [number, number]>;

export const within = (ranges: CodePointRanges, codePoint: number | undefined): boolean =>
    codePoint !== undefined && ranges.some(([low, high]) => codePoint >= low && codePoint <= high);

/**
 * What draws nothing or reorders, as the inside of a character class: controls, format characters, and every default-ignorable character (soft
 * hyphen, tag characters, variation selectors, the Hangul, Khmer and Mongolian fillers, the unassigned ones of those blocks).
 */
export const HIDDEN_CLASS = String.raw`\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u{2028}\u{2029}`;

/** The format characters that draw something all the same (Arabic number signs and the marks above a number, end of ayah, Syriac abbreviation mark ...). */
export const DRAWN_FORMAT = String.raw`\u{600}-\u{605}\u{6DD}\u{70F}\u{890}\u{891}\u{8E2}\u{110BD}\u{110CD}`;

/** What a joiner may join and an emoji selector may follow. */
export const EMOJI_CLASS = String.raw`\p{Extended_Pictographic}\p{Emoji_Presentation}`;

/** An emoji selector after one of these belongs there when the keycap follows it. */
export const KEYCAP_BASE = /^[#*0-9]$/u;
export const KEYCAP = 0x20_e3;

export const ZWNJ = 0x20_0c;
export const ZWJ = 0x20_0d;

export const BLACK_FLAG = 0x1_f3_f4;
export const CANCEL_TAG = 0xe_00_7f;
/** The tag letters of the three flags that are emoji sequences (England, Scotland, Wales). Any other code is free text in tag letters. */
export const SUBDIVISIONS = ["gbeng", "gbsct", "gbwls"];

export const isEmojiSelector = (codePoint: number): boolean => codePoint === 0xfe_0e || codePoint === 0xfe_0f;

/**
 * Where ideographs are, which may take an ideographic variation selector (a name written in Japanese, for one). Ranges, not `\p{Ideographic}`:
 * that follows the Unicode version of the engine, so a browser, the server and the Rust core would not agree.
 */
export const IDEOGRAPH_RANGES: CodePointRanges = [
    [0x2e_80, 0x2f_df],
    [0x30_05, 0x30_07],
    [0x34_00, 0x4d_bf],
    [0x4e_00, 0x9f_ff],
    [0xf9_00, 0xfa_ff],
    [0x2_00_00, 0x3_ff_ff],
];
