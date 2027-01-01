/**
 * The coding agents' own ids of the sessions this app opened on this computer, so that what they used is told apart from use outside Neore. It is the only
 * full list of them: the running-turns file forgets a session with its end, and `saved-session-ids.json` lists those of Neore's own agent alone.
 *
 * A file of ids and nothing else. It is kept whether or not the person shows the use, because no log says later who started a session. It belongs to the
 * pairing: with another one it begins anew, as those sessions were in nobody else's Neore.
 */
import { StateFile } from "../state-file";

/** The newest. A person who starts a hundred a day keeps the 90 days a first report goes back. */
const MOST = 10_000;

/** A guard against a damaged file, not the form of an agent's id. */
const PLAUSIBLE = /^[\w.:-]{1,128}$/u;

const plausible = (value: unknown): value is string => typeof value === "string" && PLAUSIBLE.test(value);

export class AgentSessionIds {
    private readonly file: StateFile;

    private ids: Set<string>;

    /** `null`: opened while the computer was not paired. */
    private pairedAs: string | null;

    public constructor(
        path: string,
        private readonly deviceId: () => string | null,
    ) {
        this.file = new StateFile(path, { isPartial: true });

        const stored = JSON.parse(this.file.text ?? "{}") as { deviceId?: unknown; ids?: unknown };

        this.pairedAs = typeof stored.deviceId === "string" ? stored.deviceId : null;
        this.ids = new Set(Array.isArray(stored.ids) ? stored.ids.filter(plausible) : []);
    }

    public list(): string[] {
        this.follow();

        return [...this.ids];
    }

    public record(id: string): void {
        this.follow();

        if (!plausible(id) || this.ids.has(id)) {
            return;
        }

        this.ids = new Set([...this.ids, id].slice(-MOST));
        this.file.write(JSON.stringify({ deviceId: this.pairedAs, ids: [...this.ids] }));
    }

    /** A session opened before the computer was paired is on the backend once it is, so those are the new pairing's. */
    private follow(): void {
        const now = this.deviceId();

        if (now === this.pairedAs) {
            return;
        }

        if (this.pairedAs !== null) {
            this.ids = new Set();
        }

        this.pairedAs = now;
    }
}
