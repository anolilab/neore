/**
 * Which `.neore/setup` script the person approved in which folder: one content hash per folder, and whether the agent waits for the script,
 * kept in the app's data folder. Setup runs before any agent, so the approval is not per agent. Only the local device window's channels write
 * here (`device/index.ts`); a script cannot approve itself, and a changed one hashes differently, so it has no approval until the person gives one.
 */
import { readFileSync } from "node:fs";

import { writeFileAtomicSync } from "../../atomic-file";

const MAX_FOLDERS = 200;
const VERSION = 1;

export interface SetupApproval {
    hash: string;
    /** Whether the agent starts only after the script has ended. */
    hold: boolean;
}

const isApproval = (value: unknown): value is SetupApproval =>
    typeof value === "object" && value !== null && typeof (value as SetupApproval).hash === "string" && typeof (value as SetupApproval).hold === "boolean";

export class SetupApprovals {
    private static read(file: string): Map<string, SetupApproval> {
        try {
            const parsed = JSON.parse(readFileSync(file, "utf8")) as { approvals?: Record<string, unknown>; version?: number };

            if (parsed.version !== VERSION) {
                return new Map();
            }

            return new Map(Object.entries(parsed.approvals ?? {}).filter((entry): entry is [string, SetupApproval] => isApproval(entry[1])));
        } catch {
            // Missing or damaged: nothing is approved, which is the safe answer.
            return new Map();
        }
    }

    private approvals: Map<string, SetupApproval>;

    public constructor(private readonly file: string) {
        this.approvals = SetupApprovals.read(file);
    }

    /** The approval of this folder (its real path), if any. */
    public get(folder: string): SetupApproval | undefined {
        return this.approvals.get(folder);
    }

    /** The folders that have an approval. */
    public folders(): string[] {
        return [...this.approvals].map(([folder]) => folder);
    }

    /** Approves the script with this hash. The folder keeps its choice about waiting; a first approval waits. */
    public approve(folder: string, hash: string): void {
        this.replace(folder, { hash, hold: this.approvals.get(folder)?.hold ?? true });
    }

    /** Changes only whether the agent waits, for a folder that has an approval. */
    public setHold(folder: string, hold: boolean): void {
        const approval = this.approvals.get(folder);

        if (approval !== undefined) {
            this.replace(folder, { hash: approval.hash, hold });
        }
    }

    public revoke(folder: string): void {
        const next = new Map(this.approvals);

        if (next.delete(folder)) {
            this.save(next);
        }
    }

    private replace(folder: string, approval: SetupApproval): void {
        const next = new Map(this.approvals);

        // Set again at the end: the oldest decision is the first to go when the list is full.
        next.delete(folder);
        next.set(folder, approval);

        while (next.size > MAX_FOLDERS) {
            next.delete(next.keys().next().value as string);
        }

        this.save(next);
    }

    /** What is in memory is what is on disk: a write that fails changes neither, so a retry finds the old state and saves it. */
    private save(next: Map<string, SetupApproval>): void {
        writeFileAtomicSync(this.file, JSON.stringify({ approvals: Object.fromEntries(next), version: VERSION }), { mode: 0o600 });
        this.approvals = next;
    }
}
