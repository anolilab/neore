/**
 * `index` moved off the middle of a surrogate pair: back before the pair for a cut's end, past it for a cut's start, so an
 * emoji is kept whole or dropped whole. `length` and `slice` count UTF-16 units, so a plain cut can halve one.
 */
export const codePointBoundary = (text: string, index: number, side: "end" | "start"): number => {
    // A code point past U+FFFF starting just before `index` is a pair whose second half `index` would cut off.
    if (index <= 0 || index >= text.length || (text.codePointAt(index - 1) ?? 0) <= 0xff_ff) {
        return index;
    }

    return side === "end" ? index - 1 : index + 1;
};

/** The first `max` UTF-16 units of `text`, or one fewer when the cut would halve an emoji. */
export const cutText = (text: string, max: number): string => (text.length <= max ? text : text.slice(0, codePointBoundary(text, max, "end")));
