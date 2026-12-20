/**
 * The page's question "what is in the folder of this open thread?", answered for the main window and nobody else.
 *
 * The page hands over a short ticket the backend signed (ids and times) and a relative path. The core decides everything
 * else (`device-core/src/engine/folder_files.rs`): the ticket, that the session is open now, that the folder's switch in
 * the local window is on, and the root, which comes from the approval and never from the request. This module adds what
 * only the app can: the first read of a folder in an app run waits on a native question that names the folder, a rate
 * limit in front of the core's own, and one local audit line per request.
 *
 * Nothing here posts, queues or stores a path or a byte beyond the audit line, which stays in a file on this computer. The
 * bytes go back to the window that asked, in the IPC reply, and nowhere else.
 */
import type { DeviceCore } from "../device/types";
import type { HostFilesInput } from "../device/validate";
import type { AuditLine } from "./audit";

/** Requests of any kind from the page in `WINDOW_MS`; the core limits the same traffic again, to less. */
export const MAX_PER_WINDOW = 60;
export const WINDOW_MS = 10_000;

export const DECLINED = "you declined showing files of this folder for this app run; restart Neore to be asked again";
export const TOO_MANY = "too many requests; try again in a moment";

/** What the answer says, as far as the audit and the "last viewed" time need it. */
interface Described {
    entries?: unknown[];
    kind?: string;
    paths?: unknown[];
    reason?: string | null;
    size?: number;
}

export interface HostFilesReply {
    bytes?: Uint8Array;
    meta: unknown;
}

export interface HostFilesDependencies {
    audit: (line: AuditLine) => void;
    /** The native question; Cancel is the default and the second button is `accept`. `true` only for `accept`. */
    confirm: (options: { accept: string; detail: string; message: string }) => Promise<boolean>;
    core: () => Pick<DeviceCore, "folderFiles" | "folderFilesCheck" | "pairingEpoch">;
    now: () => number;
}

/** Allowed for this run under one pairing, or declined for the rest of the run. */
type Grant = "declined" | { epoch: number };

export class HostFiles {
    /** The questions in flight, by folder: requests that arrive together share one dialog. */
    private readonly asking = new Map<string, Promise<boolean>>();

    private readonly grants = new Map<string, Grant>();

    /** When the page last got something from each folder this run, for the local window ("Last viewed from the app"). */
    private readonly viewed = new Map<string, number>();

    private recent: number[] = [];

    public constructor(private readonly dependencies: HostFilesDependencies) {}

    public async request({ ticket, ...request }: HostFilesInput): Promise<HostFilesReply> {
        const { now } = this.dependencies;
        const core = this.dependencies.core();
        const at = now();
        const relative = request.op === "search" ? (request.query ?? "") : (request.rel ?? "");

        try {
            this.limit();

            // Judged as a read would be, before the person is asked about the folder: a refused ticket never shows a question.
            const checked = JSON.parse(core.folderFilesCheck(ticket.payload, ticket.signature)) as { folderId: string; folderLabel: string };

            await this.allow(checked.folderId, checked.folderLabel, core.pairingEpoch());

            const answer = await core.folderFiles(ticket.payload, ticket.signature, JSON.stringify(request));
            const meta = JSON.parse(answer.meta) as Described;

            this.dependencies.audit({ at, op: request.op, outcome: meta.reason ?? "ok", rel: relative, size: meta.size ?? meta.entries?.length ?? meta.paths?.length ?? 0 });

            if (meta.kind !== "refused") {
                this.viewed.set(checked.folderId, now());
            }

            return { ...(answer.bytes !== undefined && { bytes: answer.bytes }), meta };
        } catch (error) {
            this.dependencies.audit({ at, op: request.op, outcome: error instanceof Error ? error.message.slice(0, 200) : "failed", rel: relative, size: 0 });

            throw error;
        }
    }

    /** When each folder was last shown to the page in this run, by folder id. */
    public last(): Record<string, number> {
        return Object.fromEntries(this.viewed);
    }

    private limit(): void {
        const now = this.dependencies.now();

        this.recent = this.recent.filter((at) => now - at < WINDOW_MS);

        if (this.recent.length >= MAX_PER_WINDOW) {
            throw new Error(TOO_MANY);
        }

        this.recent.push(now);
    }

    /**
     * The first read of a folder in an app run (and the first under a new pairing) asks the person; Cancel sticks until the
     * app restarts. Requests that arrive while the question is open share it.
     */
    private async allow(folderId: string, folderLabel: string, epoch: number): Promise<void> {
        const grant = this.grants.get(folderId);

        if (grant === "declined") {
            throw new Error(DECLINED);
        }

        if (grant?.epoch === epoch) {
            return;
        }

        let question = this.asking.get(folderId);

        if (question === undefined) {
            question = this.askOnce(folderId, folderLabel, epoch);
            this.asking.set(folderId, question);
        }

        if (!await question) {
            throw new Error(DECLINED);
        }

        // The pairing moved while the question was open and this request is the new pairing's: the yes given before is not its own.
        const answered = this.grants.get(folderId);

        if (answered !== "declined" && answered?.epoch !== epoch) {
            await this.allow(folderId, folderLabel, epoch);
        }
    }

    private async askOnce(folderId: string, folderLabel: string, epoch: number): Promise<boolean> {
        try {
            const allowed = await this.dependencies.confirm({
                accept: "Allow for this session",
                detail: "The files stay on this computer: Neore's servers never receive a file name or its contents. Turn the files view off for the folder in this window at any time.",
                message: `Neore may show files of “${folderLabel}” in this window.`,
            });

            this.grants.set(folderId, allowed ? { epoch } : "declined");

            return allowed;
        } finally {
            this.asking.delete(folderId);
        }
    }
}
