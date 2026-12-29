/**
 * The ids of the saved sessions of Neore's own agent that THIS copy of the app opened, per place they are kept: this computer, or a
 * server by its device id. The records themselves are files only the core and the host touch; this is the list of which ones are
 * ours, so removing a server or unpairing deletes those and not every record of the account that logs in to the same machine (a
 * second computer, another build of the app, another profile).
 *
 * A small file of ids and nothing else, written whole to a temporary file and renamed into place. The ids are the agent's own and
 * name no path; the core judges each again before it deletes anything.
 *
 * A place that has a list, even an empty one, is one this app has been recording for: an empty list there means "none left", and a
 * place with no list at all means the app cannot say which ones are its own (sessions opened before it kept the list).
 *
 * `pending` holds the ids of this computer that an unpair has taken out of the list and not yet deleted: written BEFORE the
 * unpair, deleted after it and removed once they are gone, so an app that quits in between deletes them at its next start.
 */
import { StateFile } from "../state-file";

/** The most ids kept for one place: the newest. Older ones are past the 30 days the agent keeps a record anyway. */
const MAX_PER_PLACE = 2000;

interface Stored {
    ids: Record<string, string[]>;
    pending: Record<string, string[]>;
    version: 1;
}

/** A name that could be an id of the agent: a guard against a damaged file, not the shape the core judges. */
const PLAUSIBLE = /^[\w-]{1,64}$/u;

const plausible = (value: unknown): value is string => typeof value === "string" && PLAUSIBLE.test(value);

const lists = (value: unknown): Record<string, string[]> => {
    if (typeof value !== "object" || value === null) {
        return {};
    }

    return Object.fromEntries(Object.entries(value).flatMap(([place, ids]) => (Array.isArray(ids) ? [[place, [...new Set(ids.filter(plausible))].slice(-MAX_PER_PLACE)]] : [])));
};

/** Both lists of every place, without an id twice. */
const joined = (stored: Record<string, string[]>, known: Record<string, string[]>): Record<string, string[]> =>
    Object.fromEntries([...Object.keys(stored), ...Object.keys(known)].map((place) => [place, [...new Set([...stored[place] ?? [], ...known[place] ?? []])]]));

export class SavedSessionIds {
    private file: StateFile;

    private stored: Stored = { ids: {}, pending: {}, version: 1 };

    /** With no file yet, or one that cannot be read, nothing is listed, and a delete then says so rather than guessing. */
    public constructor(private readonly path: string) {
        this.file = this.read();
    }

    /** The ids listed for a place, oldest first. */
    public ids(place: string): string[] {
        return [...this.stored.ids[place] ?? []];
    }

    /** Whether the place has a list: this app has been recording its sessions, so an empty list means none are left. */
    public listed(place: string): boolean {
        return !this.file.isLost && this.stored.ids[place] !== undefined;
    }

    public record(place: string, id: string): void {
        if (!plausible(id) || this.stored.ids[place]?.includes(id) === true) {
            return;
        }

        this.stored.ids[place] = [...this.stored.ids[place] ?? [], id].slice(-MAX_PER_PLACE);
        this.save();
    }

    /** Empties a place's list once its sessions are deleted: the list stays, and says none are left. */
    public clear(place: string): void {
        this.stored.ids[place] = [];
        this.save();
    }

    /** Takes these ids off a place's list (their records are deleted). */
    public release(place: string, ids: string[]): void {
        if (this.stored.ids[place]?.some((id) => ids.includes(id)) !== true) {
            return;
        }

        this.stored.ids[place] = (this.stored.ids[place] ?? []).filter((id) => !ids.includes(id));
        this.save();
    }

    /** Forgets the lists of every place not in `keep`: servers that are gone. */
    public prune(keep: ReadonlyArray<string>): void {
        const gone = Object.keys(this.stored.ids).filter((place) => !keep.includes(place));

        for (const place of gone) {
            delete this.stored.ids[place];
        }

        if (gone.length > 0) {
            this.save();
        }
    }

    /** Forgets a place altogether: the server is gone. */
    public forget(place: string): void {
        delete this.stored.ids[place];
        this.save();
    }

    /** Moves a place's ids to the pending list, written before the unpair that makes them to be deleted. Returns them. */
    public retire(place: string): string[] {
        const ids = [...new Set([...this.stored.pending[place] ?? [], ...this.stored.ids[place] ?? []])];

        this.stored.ids[place] = [];

        if (ids.length > 0) {
            this.stored.pending[place] = ids;
        }

        this.save();

        return ids;
    }

    /** Puts the pending ids of a place back on the list: the unpair that was to delete them did not happen. */
    public restore(place: string): void {
        const ids = this.stored.pending[place] ?? [];

        delete this.stored.pending[place];
        this.stored.ids[place] = [...new Set([...ids, ...this.stored.ids[place] ?? []])].slice(-MAX_PER_PLACE);
        this.save();
    }

    public pending(place: string): string[] {
        return [...this.stored.pending[place] ?? []];
    }

    /** The pending ids of a place are deleted. */
    public settle(place: string): void {
        delete this.stored.pending[place];
        this.save();
    }

    private save(): void {
        const stored: Stored = {
            ids: this.stored.ids,
            pending: Object.fromEntries(Object.entries(this.stored.pending).filter(([, ids]) => ids.length > 0)),
            version: 1,
        };

        this.stored = stored;

        // The ids a file that could not be read holds are needed too, or their records are never deleted: it is read again before it is written.
        if (this.file.isUnreadable) {
            this.file = this.read();
        }

        if (!this.file.isUnreadable) {
            this.file.write(JSON.stringify(this.stored));
        }
    }

    /** Reads the file and adds what it lists to what this run has listed. */
    private read(): StateFile {
        const file = new StateFile(this.path, { isPartial: true });
        const { ids, pending } = JSON.parse(file.text ?? "{}") as Partial<Stored>;

        this.stored = { ids: joined(lists(ids), this.stored.ids), pending: joined(lists(pending), this.stored.pending), version: 1 };

        return file;
    }
}
