import { readFile, rename, writeFile } from "node:fs/promises";

import { worktreeKey } from "./worktree-locks";

/** The keys the file holds: only strings of a sane length. */
const keysOf = (parsed: unknown): string[] => {
    const kept = typeof parsed === "object" && parsed !== null ? (parsed as { keeps?: unknown }).keeps : undefined;

    return Array.isArray(kept) ? kept.filter((key): key is string => typeof key === "string" && key.length <= 128) : [];
};

/**
 * The worktrees the person chose to keep ("Keep" on the card of one held back for unsaved work): the cleanup of archived and deleted chats never
 * asks about them again. Only keys of the form `<folderId>/<worktreeId>`, in one small file under the app's data folder; the file is the person's
 * word, so one that is missing, unreadable or malformed means "nothing is kept" (the cleanup then still keeps whatever holds unsaved work).
 */
export class WorktreeKeeps {
    private readonly keys = new Set<string>();

    private loaded = false;

    public constructor(
        private readonly file: string,
        private readonly log: (message: string) => void = () => {},
    ) {}

    public async has(folderId: string, id: string): Promise<boolean> {
        await this.load();

        return this.keys.has(worktreeKey(folderId, id));
    }

    public async add(folderId: string, id: string): Promise<void> {
        await this.load();
        this.keys.add(worktreeKey(folderId, id));
        await this.save();
    }

    /** Forgets every key that is not in `registered`: a worktree that is gone has nothing left to keep. */
    public async prune(registered: ReadonlySet<string>): Promise<void> {
        await this.load();

        const stale = [...this.keys].filter((key) => !registered.has(key));

        if (stale.length === 0) {
            return;
        }

        for (const key of stale) {
            this.keys.delete(key);
        }

        await this.save();
    }

    private async load(): Promise<void> {
        if (this.loaded) {
            return;
        }

        this.loaded = true;

        try {
            const stored = keysOf(JSON.parse(await readFile(this.file, "utf8")));

            for (const key of stored) {
                this.keys.add(key);
            }
        } catch {
            // No file yet, or one that is not ours: nothing is kept.
        }
    }

    private async save(): Promise<void> {
        const next = `${this.file}.tmp`;

        try {
            await writeFile(next, JSON.stringify({ keeps: [...this.keys].toSorted((a, b) => a.localeCompare(b)) }), { mode: 0o600 });
            await rename(next, this.file);
        } catch (error) {
            // The choice holds until the app quits; the next one that can be written writes it all.
            this.log(`[neore-desktop] the kept worktrees could not be saved: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
