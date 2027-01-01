/**
 * The computers and servers of this app that their account removed on the web: no agent starts for one, offline and after a restart too, until the
 * person unpairs or pairs again. A file of device ids, nothing else: an id joins only for a notice that holds (`HostPoster.noteRemoval`), and a new
 * pairing has an id of its own, so one left here says nothing about it.
 */
import { StateFile } from "../state-file";

export class RemovedDevices {
    private readonly file: StateFile;

    private ids: ReadonlySet<string>;

    public constructor(
        file: string,
        private readonly log: (message: string) => void,
    ) {
        this.file = new StateFile(file, { isPartial: true });
        this.ids = this.parse();
    }

    public has(deviceId: string): boolean {
        return this.ids.has(deviceId);
    }

    /** As {@link has}, for what would start work there: with a lost list any computer that is not on it now may have been. */
    public standing(deviceId: string): boolean | "unknown" {
        return this.has(deviceId) || (this.file.isLost ? "unknown" : false);
    }

    public add(deviceId: string): void {
        this.replace([...this.ids, deviceId]);
    }

    /** Forgets every device that is no longer paired here. */
    public retain(paired: ReadonlyArray<string>): void {
        const kept = [...this.ids].filter((deviceId) => paired.includes(deviceId));

        if (kept.length < this.ids.size) {
            this.replace(kept);
        }
    }

    private parse(): ReadonlySet<string> {
        const { removed } = JSON.parse(this.file.text ?? "{}") as { removed?: unknown };

        return new Set(Array.isArray(removed) ? (removed as string[]) : []);
    }

    /** What this run knows holds whether or not it could be written: the backend tells the next run again. */
    private replace(ids: ReadonlyArray<string>): void {
        this.ids = new Set(ids);

        try {
            this.file.write(JSON.stringify({ removed: ids }));
        } catch (error) {
            this.log(`[acp-host] the list of removed computers could not be written: ${(error as Error).message}`);
        }
    }
}
