/**
 * The computers and servers of this app that their account removed on the web: no agent starts for one, offline and after a restart too, until the
 * person unpairs or pairs again. A file of device ids, nothing else: an id joins only for a notice that holds (`HostPoster.noteRemoval`), and a new
 * pairing has an id of its own, so one left here says nothing about it.
 */
import { readFileSync } from "node:fs";

import { writeFileAtomicSync } from "../atomic-file";

export class RemovedDevices {
    private ids: ReadonlySet<string>;

    public constructor(
        private readonly file: string,
        private readonly log: (message: string) => void,
    ) {
        this.ids = this.read();
    }

    public has(deviceId: string): boolean {
        return this.ids.has(deviceId);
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

    private read(): ReadonlySet<string> {
        try {
            const { removed } = JSON.parse(readFileSync(this.file, "utf8")) as { removed: string[] };

            return new Set(removed);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                this.log(`[acp-host] the list of removed computers could not be read: ${(error as Error).message}`);
            }

            return new Set();
        }
    }

    /** What this run knows holds whether or not it could be written: the backend tells the next run again. */
    private replace(ids: ReadonlyArray<string>): void {
        this.ids = new Set(ids);

        try {
            writeFileAtomicSync(this.file, JSON.stringify({ removed: ids }), { mode: 0o600 });
        } catch (error) {
            this.log(`[acp-host] the list of removed computers could not be written: ${(error as Error).message}`);
        }
    }
}
