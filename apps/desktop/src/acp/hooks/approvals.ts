/**
 * Which hooks file the person approved for which agent in which folder: one content hash per (agent, folder), kept in
 * the app's data folder. Another agent in the same folder starts with nothing approved.
 * Only the local device window's channels write here (`device/index.ts`); a hooks file cannot approve itself, and
 * a changed file hashes differently, so it has no approval until the person gives one.
 */
import { StateFile } from "../../state-file";

const MAX_FOLDERS = 200;
/** Version 1 keyed an approval by folder alone; those are not read, so nothing they approved still counts. */
const VERSION = 2;

/** A key that cannot be read two ways: the pair is JSON, so no choice of names runs together. */
const keyOf = (agentKey: string, folder: string): string => JSON.stringify([agentKey, folder]);

export class HookApprovals {
    private static parse(text = ""): Map<string, string> {
        try {
            const parsed = JSON.parse(text) as { approvals?: Record<string, unknown>; version?: number };

            if (parsed.version !== VERSION) {
                return new Map();
            }

            const entries = Object.entries(parsed.approvals ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string");

            return new Map(entries);
        } catch {
            // Missing or damaged: nothing is approved, which is the safe answer.
            return new Map();
        }
    }

    private readonly file: StateFile;

    private approvals = new Map<string, string>();

    /** A lost file approves nothing, and neither does one that is missing after it. */
    public constructor(file: string) {
        this.file = new StateFile(file);
        this.approvals = HookApprovals.parse(this.file.text);
    }

    /** The hash approved for this agent in this folder (its real path), if any. */
    public get(agentKey: string, folder: string): string | undefined {
        return this.approvals.get(keyOf(agentKey, folder));
    }

    public approve(agentKey: string, folder: string, hash: string): void {
        const key = keyOf(agentKey, folder);
        const others = [...this.approvals].filter(([approved]) => approved !== key);

        this.save([...others, [key, hash] as const].slice(-MAX_FOLDERS));
    }

    public revoke(agentKey: string, folder: string): void {
        const key = keyOf(agentKey, folder);

        if (this.approvals.has(key)) {
            this.save([...this.approvals].filter(([approved]) => approved !== key));
        }
    }

    /** Nothing changes here when it cannot be saved: a refused approval is none, and a retry finds the one to revoke. */
    private save(entries: ReadonlyArray<readonly [string, string]>): void {
        this.file.write(JSON.stringify({ approvals: Object.fromEntries(entries), version: VERSION }));
        this.approvals = new Map(entries);
    }
}
