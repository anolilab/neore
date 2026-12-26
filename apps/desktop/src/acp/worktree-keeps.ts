import { writeFileAtomic } from "../atomic-file";
import { readState } from "../state-file";
import { worktreeKey } from "./worktree-locks";

/** The keys the file holds: only strings of a sane length. */
const keysOf = (parsed: unknown): string[] => {
    const kept = typeof parsed === "object" && parsed !== null ? (parsed as { keeps?: unknown }).keeps : undefined;

    return Array.isArray(kept) ? kept.filter((key): key is string => typeof key === "string" && key.length <= 128) : [];
};

/**
 * The worktrees the person chose to keep ("Keep" on the card of one held back for unsaved work): the cleanup of archived and deleted chats never
 * asks about them again. Only keys of the form `<folderId>/<worktreeId>`, in one small file under the app's data folder; the file is the person's
 * word, so one that is missing or malformed means "nothing is kept" (the cleanup then still keeps whatever holds unsaved work), and one that
 * cannot be read means that everything may be.
 */
export class WorktreeKeeps {
    private readonly keys = new Set<string>();

    /** The one read of the file, shared by every caller that comes while it is under way: none of them sees a half-loaded set. */
    private loading: Promise<void> | undefined;

    /** The end of the queue of changes. `add` and `prune` (with their writes) run one after the other, so two writes never share the temporary file. */
    private tail: Promise<void> = Promise.resolve();

    /** The file is there and could not be read: nothing is written over it. */
    private isUnreadable = false;

    public constructor(
        private readonly file: string,
        private readonly log: (message: string) => void = () => {},
    ) {}

    public async has(folderId: string, id: string): Promise<boolean> {
        await this.load();

        return this.isUnreadable || this.keys.has(worktreeKey(folderId, id));
    }

    public async add(folderId: string, id: string): Promise<void> {
        await this.enqueue(async () => {
            await this.load();
            this.keys.add(worktreeKey(folderId, id));
            await this.save();
        });
    }

    /** Forgets every key that is not in `registered`: a worktree that is gone has nothing left to keep. */
    public async prune(registered: ReadonlySet<string>): Promise<void> {
        await this.enqueue(async () => {
            await this.load();

            const stale = [...this.keys].filter((key) => !registered.has(key));

            if (stale.length === 0) {
                return;
            }

            for (const key of stale) {
                this.keys.delete(key);
            }

            await this.save();
        });
    }

    private async enqueue(work: () => Promise<void>): Promise<void> {
        const before = this.tail;
        let done!: () => void;

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        this.tail = new Promise<void>((resolve) => {
            done = resolve;
        });
        await before;

        try {
            await work();
        } finally {
            // The queue goes on whatever `work` did; its caller has the error.
            done();
        }
    }

    private async load(): Promise<void> {
        this.loading ??= (async () => {
            let text: string | undefined;

            try {
                text = await readState(this.file);
            } catch (error) {
                this.isUnreadable = true;
                this.log(`[neore-desktop] the kept worktrees could not be read: ${error instanceof Error ? error.message : String(error)}`);

                return;
            }

            try {
                const stored = keysOf(JSON.parse(text ?? "{}"));

                for (const key of stored) {
                    this.keys.add(key);
                }
            } catch {
                // Not ours: nothing is kept.
            }
        })();

        await this.loading;
    }

    private async save(): Promise<void> {
        if (this.isUnreadable) {
            return;
        }

        try {
            await writeFileAtomic(this.file, JSON.stringify({ keeps: [...this.keys].toSorted((a, b) => a.localeCompare(b)) }), { mode: 0o600 });
        } catch (error) {
            // The choice holds until the app quits; the next one that can be written writes it all.
            this.log(`[neore-desktop] the kept worktrees could not be saved: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
