import { isStateUnreadable } from "../state-file";

/**
 * Signs every profile of the panel out when the pairing they were used under ends. It is written down as owed BEFORE the pairing goes and struck
 * out only once everything went, so a failure or a quit in between is made up for at the next start, and nothing opens in the panel until then.
 */
export interface SignOutIo {
    /** Closes what is open and empties every profile. Throws when anything of it stays. Stops at the next step once `signal` says it took too long: another round may be done by then. */
    clear: (signal: AbortSignal) => Promise<void>;
    /** Whether the disk says so. */
    isOwed: () => boolean;
    log: (message: string) => void;
    setOwed: (owed: boolean) => void;
}

/** What the person is told: our own words, never the cause's, which can name a file. */
export const NOT_SIGNED_OUT =
    "The browser panel's sign-ins could not all be deleted from this computer. The panel stays closed, and Neore tries again when it is opened or the app starts.";

/** Longer than any clearing takes: past it something hangs, and a pairing or an unpair waits for this. */
const LIMIT_MS = 30_000;

const withLimit = async (work: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    try {
        await Promise.race([
            work(controller.signal),
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    controller.abort();
                    reject(new Error("the sign-out took too long"));
                }, LIMIT_MS);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
};

export class SignOut {
    /** Owed also when that could not be written down. */
    private isOwedHere = false;

    private latest = 0;

    private running: Promise<void> | undefined;

    public constructor(private readonly io: SignOutIo) {}

    public isOwed(): boolean {
        return this.isOwedHere || this.io.isOwed();
    }

    /** Written down before an unpair. Throws when it cannot be. Answers how to take it back when the unpair does not happen. */
    public owe(): () => void {
        const wasOwed = this.isOwed();

        if (!this.io.isOwed()) {
            try {
                this.io.setOwed(true);
            } catch (error) {
                const why = isStateUnreadable(error) ? error.message : "Is the disk full?";

                throw new Error(`The browser panel's sign-out could not be written down, so this computer was not unpaired. ${why}`, { cause: error });
            }
        }

        return () => {
            if (wasOwed) {
                return;
            }

            try {
                this.io.setOwed(false);
            } catch {
                // The panel signs out once too often.
                this.io.log("[browser] the sign-out could not be taken back");
            }
        };
    }

    /** The pairing ended: every profile is emptied, also while an earlier round is still at it, which may have passed what was used since. */
    public async run(): Promise<void> {
        this.latest += 1;

        const round = this.latest;
        const before = this.running;

        this.isOwedHere = true;

        const work = async (): Promise<void> => {
            try {
                this.io.setOwed(true);
            } catch {
                this.io.log("[browser] the sign-out could not be written down");
            }

            // Whatever came of it: its own caller hears that.
            await Promise.allSettled([before]);

            try {
                await withLimit(async (signal) => await this.io.clear(signal));

                if (round === this.latest) {
                    this.io.setOwed(false);
                    this.isOwedHere = false;
                }
            } catch (error) {
                this.io.log("[browser] the profiles could not be signed out");

                throw new Error(NOT_SIGNED_OUT, { cause: error });
            } finally {
                if (round === this.latest) {
                    this.running = undefined;
                }
            }
        };

        this.running = work();

        await this.running;
    }

    /** Before anything opens in the panel: what is still owed is done first. Throws {@link NOT_SIGNED_OUT} when it cannot be. */
    public async settle(): Promise<void> {
        while (this.isOwed()) {
            // eslint-disable-next-line no-await-in-loop -- a later round replaces the one waited for
            await (this.running ?? this.run());
        }
    }
}
