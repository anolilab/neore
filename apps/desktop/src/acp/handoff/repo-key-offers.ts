import type { RepoKeys } from "./repo-key";

/** The core offers this many pairs at most (`MAX_OFFERS` in `device-core/src/acp_call.rs`): a folder beyond them is named in no manifest. */
const OFFERED = 50;
/** Reads of the folders this close together become one. */
const SPACING_MS = 30_000;
/** How soon again when the backend did not answer. */
const RETRY_MS = 5 * 60_000;
/** How often they are read with nothing asking: a remote can change, and the backend may say yes to an account it said no to. */
const EVERY_MS = 60 * 60_000;

interface RepoKeyOffersOptions {
    /** The approved pairs, in the order the core offers them. */
    consents: () => ReadonlyArray<{ folderId: string; folderPath: string }>;
    keys: Pick<RepoKeys, "ofFolders">;
    log?: (message: string) => void;
    /** Tells the page to ask for a new manifest. */
    onChange: () => void;
    /** Hands the hashes to the core, and says whether they are other ones than it had. */
    set: (keys: Record<string, string>) => boolean;
}

/**
 * Keeps the hashes the manifest's offers carry. A manifest never waits for them and never fails with them: it goes out with what the core has, and another one
 * is asked for when that has changed.
 */
export class RepoKeyOffers {
    private last = -Infinity;

    private timer: { at: number; handle: ReturnType<typeof setTimeout> } | undefined;

    public constructor(private readonly options: RepoKeyOffersOptions) {}

    /** Has the folders read soon. Returns at once and never throws. */
    public refresh(): void {
        this.readAt(Math.max(Date.now(), this.last + SPACING_MS));
    }

    private readAt(at: number): void {
        if (this.timer !== undefined && this.timer.at <= at) {
            return;
        }

        clearTimeout(this.timer?.handle);

        const handle = setTimeout(() => {
            this.timer = undefined;
            this.last = Date.now();
            this.readAt(this.last + EVERY_MS);
            // eslint-disable-next-line unicorn/prefer-await -- nothing waits for it, and `read` never rejects
            this.read().catch(() => {});
        }, at - Date.now());

        handle.unref();
        this.timer = { at, handle };
    }

    private async read(): Promise<void> {
        try {
            const keys = await this.options.keys.ofFolders(this.options.consents().slice(0, OFFERED));

            if (keys === undefined) {
                // The core keeps the ones it has.
                this.readAt(this.last + RETRY_MS);
            } else if (this.options.set(keys)) {
                this.options.onChange();
            }
        } catch (error) {
            this.options.log?.(`[acp-host] the repositories of the folders were not read: ${error instanceof Error ? error.constructor.name : typeof error}`);
        }
    }
}
