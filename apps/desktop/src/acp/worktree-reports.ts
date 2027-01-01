import { StateFile } from "../state-file";

/** A removal the backend has not taken yet. `branch` and `commit`, both or neither: where the work is. */
export interface WaitingReport {
    /** When the folder went, in epoch milliseconds. */
    at: number;
    branch?: string;
    commit?: string;
    /** The pairing it was removed under: no other one may tell it. */
    deviceId: string;
    folderId: string;
    id: string;
}

/** As many worktrees as a computer may have at once (`MAX_WORKTREES` in the core). */
const MAX_REPORTS = 100;

/** After this nobody waits for the chat to say it any more. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;

const reportsOf = (parsed: unknown): WaitingReport[] => {
    const list = typeof parsed === "object" && parsed !== null ? (parsed as { reports?: unknown }).reports : undefined;

    return (Array.isArray(list) ? (list as unknown[]) : []).flatMap((entry) => {
        const { at, branch, commit, deviceId, folderId, id } = (entry ?? {}) as Record<string, unknown>;

        if (typeof at !== "number" || !isText(deviceId) || !isText(folderId) || !isText(id)) {
            return [];
        }

        return [{ at, deviceId, folderId, id, ...(isText(branch) && isText(commit) && { branch, commit }) }];
    });
};

/**
 * What the backend still has to be told of worktrees that are gone (`worktree-sweep.ts`). The core forgets a worktree with its folder, so nothing else knows where its
 * work is: this is written before that, and taken out once the backend has it. One small file under the app's data folder, so it is there after a restart too.
 */
export class WorktreeReports {
    /** The one read of the file, shared by every caller that comes while it is under way. */
    private loading: Promise<void> | undefined;

    private reports: WaitingReport[] = [];

    private stored: StateFile | undefined;

    /** The end of the queue of writes: two never share the temporary file. */
    private tail: Promise<void> = Promise.resolve();

    public constructor(
        private readonly file: string,
        private readonly log: (message: string) => void = () => {},
    ) {}

    /** The ones that wait, oldest first. */
    public async waiting(now: number): Promise<WaitingReport[]> {
        await this.load();

        return this.reports.filter(({ at }) => now - at < MAX_AGE_MS);
    }

    /** Takes the place of an earlier one of the same worktree. */
    public async add(report: WaitingReport): Promise<void> {
        await this.change((reports) => [...reports.filter(({ id }) => id !== report.id), report].slice(-MAX_REPORTS), report.at);
    }

    /** The backend has it, or it is not true any more. A later one of the same worktree stays. */
    public async drop({ at, id }: Pick<WaitingReport, "at" | "id">): Promise<void> {
        await this.change((reports) => reports.filter((report) => report.id !== id || report.at !== at));
    }

    private async change(change: (reports: WaitingReport[]) => WaitingReport[], now = 0): Promise<void> {
        await this.load();
        this.reports = change(this.reports.filter(({ at }) => now - at < MAX_AGE_MS));

        const before = this.tail;

        this.tail = (async () => {
            await before;
            await this.save();
        })();
        await this.tail;
    }

    private async load(): Promise<void> {
        this.loading ??= (async () => {
            this.stored = await StateFile.open(this.file);
            this.reports = reportsOf(JSON.parse(this.stored.text ?? "{}"));
        })();

        await this.loading;
    }

    /** Never rejects: what could not be written is still told while the app runs. */
    private async save(): Promise<void> {
        try {
            await this.stored?.replace(JSON.stringify({ reports: this.reports }));
        } catch (error) {
            this.log(`[neore-desktop] what became of a worktree could not be written down: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
