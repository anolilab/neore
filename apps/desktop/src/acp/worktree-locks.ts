/**
 * One turn at a time for each worktree. Removing a worktree (the window's Remove, the cleanup of an archived chat, "commit and remove") and
 * starting a session in it are the two things that must not overlap: a removal checks that nothing runs there and then deletes, and a start that
 * resolves the folder in between would spawn an agent in a folder that is about to go. Both take the worktree's lock for the whole of their work, a
 * start until its session is registered with the manager (so the removal that waits for it finds the session running).
 */
export class WorktreeLocks {
    private readonly tails = new Map<string, Promise<void>>();

    /** Whether someone holds `key` or waits for it now: a move refuses at once rather than queue behind a restore or a start. */
    public isHeld(key: string): boolean {
        return this.tails.has(key);
    }

    /** Runs `work` once every earlier holder of `key` has finished, and holds the key until it ends, whether it returns or throws. */
    public async run<Result>(key: string, work: () => Promise<Result>): Promise<Result> {
        const before = this.tails.get(key) ?? Promise.resolve();
        let release!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const mine = new Promise<void>((resolve) => {
            release = resolve;
        });
        // The next holder waits for this one to release, after every holder before it: a chain that never rejects.
        const tail = (async () => {
            await before;
            await mine;
        })();

        this.tails.set(key, tail);

        await before;

        try {
            return await work();
        } finally {
            release();

            if (this.tails.get(key) === tail) {
                this.tails.delete(key);
            }
        }
    }
}

/** The key of a worktree: its folder's id and its own id, as the core lists them. */
export const worktreeKey = (folderId: string, id: string): string => `${folderId}/${id}`;

/** The key of a repository's folder, which a start that makes a worktree there and the removal of the last one both take: the container is shared. */
export const folderKey = (folderId: string): string => folderId;
