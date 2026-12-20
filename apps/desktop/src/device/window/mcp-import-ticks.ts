/**
 * The ticks of a review in the device window (the import review, and the command-server review). Pure, so the rules are tested without a page: nothing starts ticked,
 * there is no select-all, ticks belong to one review and are gone when another takes its place, and only a row of the view on
 * screen can be ticked or sent.
 */
/** The part of a review the ticks need: the import review and the command-server review both have it. */
export interface Tickable {
    files: { rows: { id: string }[] }[];
    reviewId: string;
}

export class ReviewTicks {
    private readonly ticked = new Set<string>();

    private reviewId: string | undefined;

    private rowIds = new Set<string>();

    /** The review the window now holds, or `null` once none is waiting. A different review starts with nothing ticked. */
    public receive(view: Tickable | null): void {
        if (view?.reviewId !== this.reviewId) {
            this.ticked.clear();
        }

        this.reviewId = view?.reviewId;
        this.rowIds = new Set(view?.files.flatMap((file) => file.rows.map((row) => row.id)));

        for (const id of this.ticked) {
            if (!this.rowIds.has(id)) {
                this.ticked.delete(id);
            }
        }
    }

    public set(id: string, on: boolean): void {
        if (!this.rowIds.has(id)) {
            return;
        }

        if (on) {
            this.ticked.add(id);
        } else {
            this.ticked.delete(id);
        }
    }

    public isTicked(id: string): boolean {
        return this.ticked.has(id);
    }

    public count(): number {
        return this.ticked.size;
    }

    /** What "send" hands back, and the review it was ticked in; `undefined` when no review is open or nothing is ticked. */
    public send(): { ids: string[]; reviewId: string } | undefined {
        if (this.reviewId === undefined || this.ticked.size === 0) {
            return undefined;
        }

        return { ids: [...this.ticked], reviewId: this.reviewId };
    }
}
