import { MAX_REQUESTS, MAX_WAITING_REQUESTS } from "@neore/preview-wire/limits";

/** The places for requests at the computer, and the line in front of them. */
export class Places {
    public taken = 0;

    private readonly line: (() => void)[] = [];

    /** Waits for a place. What it returns gives the place up again, once; undefined when the line is too long. */
    public async take(): Promise<(() => void) | undefined> {
        if (this.taken < MAX_REQUESTS) {
            this.taken += 1;
        } else {
            if (this.line.length >= MAX_WAITING_REQUESTS) {
                return undefined;
            }

            // The place comes straight from the one who leaves it.
            await new Promise<void>((resolve) => {
                this.line.push(resolve);
            });
        }

        const state = { hasLeft: false };

        return () => {
            if (state.hasLeft) {
                return;
            }

            state.hasLeft = true;

            const next = this.line.shift();

            if (next === undefined) {
                this.taken -= 1;
            } else {
                next();
            }
        };
    }
}
