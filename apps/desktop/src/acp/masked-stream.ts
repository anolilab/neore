import { cutText } from "@neore/ai/utils/cut-text";

/** What one child may say in text or reasoning, each. The backend keeps the same cap. */
export const MAX_CHILD_TEXT = 64_000;

/** A text stream that hands out only what no masked value can still reach into. */
export class MaskedStream {
    /** Set once the text outgrew the cap: what was cut off may have held half of a masked value, so the end is never handed out. */
    private capped = false;

    private full = "";

    private sent = 0;

    public constructor(private readonly options: { scrub: (text: string) => string; secretLength: number }) {}

    /** Whether the child streamed anything at all, shown yet or held back. */
    public get isEmpty(): boolean {
        return this.full === "";
    }

    /**
     * The newly safe part of the text, or "" when nothing is. `final` releases what was held back, unless the cap cut the text: the cut can fall
     * inside a masked value, which then reads as ordinary text, so the last `secretLength - 1` units stay back whatever `final` says.
     */
    public take(chunk: string, final = false): string {
        if (!this.capped) {
            const joined = this.full + chunk;

            this.capped = joined.length > MAX_CHILD_TEXT;
            this.full = cutText(joined, MAX_CHILD_TEXT);
        }

        const { scrub, secretLength } = this.options;
        const masked = secretLength === 0 ? this.full : scrub(this.full);
        const end = secretLength === 0 || (final && !this.capped) ? masked.length : Math.max(0, masked.length - (secretLength - 1));

        if (end <= this.sent) {
            return "";
        }

        const delta = masked.slice(this.sent, end);

        this.sent = end;

        return delta;
    }
}
