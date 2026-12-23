/**
 * Deleting the saved sessions of Neore's own agent (S3b of the first-party agent plan): the records live on the machine the agent
 * runs on, as files only the Rust core and the host touch. This module holds the choices around that, so they are tested without
 * Electron: which ids a removal or an unpair deletes (the ones THIS app opened, never every record of a shared account), that a
 * server that cannot be reached never stops a removal or an unpair, the marker that makes an unpair's local delete survive a quit,
 * and what the window says. No path, no file name and no record text passes through here: a session is an id, and a count comes
 * back. Whether an id names a record is the core's to judge.
 */
import { NO_SAVED_RECORD } from "../acp/saved-record";
import type { SavedSessionIds } from "./saved-session-ids";
import { HERE } from "./saved-session-ids";

/** What the core answers to an id that is not of the shape the agent makes (`agent_sessions::NOT_AN_ID`). */
const NOT_AN_ID = "not a saved session id";

/** Why a server's saved sessions were not deleted. `unlisted`: this app has no list of the ones it opened there, and deletes none. */
export type KeptWhy = "failed" | "outdated" | "unlisted" | "unreachable";

/** What `hostRemove` tells the window: whether the server's saved sessions were deleted. */
export interface ServerRemoval {
    savedSessions: "deleted" | KeptWhy;
}

const WHY: Record<KeptWhy, string> = {
    failed: "the server could not delete them",
    outdated: "the host software on the server is older than this app and cannot delete them",
    unlisted: "this app has no record of which ones it opened there, so it deleted none",
    unreachable: "the server could not be reached",
};

/** Which reason a failed delete on a server was: the core's one word (`unreachable`, `outdated`, `failed`); anything else is the connection. */
export const whyKept = (error: unknown): Exclude<KeptWhy, "unlisted"> => {
    const message = error instanceof Error ? error.message : String(error);

    if (message.includes("outdated")) {
        return "outdated";
    }

    return message.includes("failed") ? "failed" : "unreachable";
};

/** What the window says after a removal of a server, from what was done with its saved sessions. */
export const removalNote = ({ savedSessions }: ServerRemoval): string => {
    if (savedSessions === "deleted") {
        return "Removed.";
    }

    const stays = savedSessions === "unreachable" ? "they stay on it until you reach it again" : "any that exist stay on it";

    return `Removed. Its saved agent sessions were not deleted: ${WHY[savedSessions]}; ${stays}.`;
};

/** What the window says after a delete of saved sessions: of one session (`count` is 0 or 1) or of all of them in one place. */
export const deletedNote = (count: number, all: boolean): string => {
    if (count === 0) {
        return all ? "There were no saved sessions to delete." : "There was no saved record to delete.";
    }

    if (!all) {
        return "Deleted.";
    }

    return `Deleted ${String(count)} saved ${count === 1 ? "session" : "sessions"}.`;
};

/** Whether `work` finished without failing: the one place a delete's own error text is dropped, so none of it reaches a message. */
export const succeeded = async (work: () => Promise<unknown>): Promise<boolean> => {
    try {
        await work();

        return true;
    } catch {
        return false;
    }
};

/** A paired server, as far as a removal needs to know it. */
export interface ServerRef {
    deviceId: string;
    name: string;
}

/** A server whose saved sessions an unpair did not delete, and why. */
export interface KeptServer {
    name: string;
    why: KeptWhy;
}

/** What a person is told after an unpair (or a pairing to another device) that could not delete everything, or `undefined` when it did. The unpair itself is done by then. */
export const unpairNote = (here: "failed" | "unlisted" | undefined, kept: ReadonlyArray<KeptServer>): string | undefined => {
    if (here === undefined && kept.length === 0) {
        return undefined;
    }

    const parts = [
        ...here === "failed" ? ["Saved agent sessions on this computer could not all be deleted; Neore tries again the next time it starts."] : [],
        ...here === "unlisted"
            ? ["This app has no record of which saved agent sessions it opened on this computer, so it deleted none; Delete all saved sessions in this window deletes every one."]
            : [],
        ...kept.map((server) => `${server.name}: its saved agent sessions were not deleted, because ${WHY[server.why]}.`),
    ];

    return parts.join(" ");
};

/** The most ids one request names (the host refuses more than 1,000). */
const IDS_PER_REQUEST = 200;

export interface SavedSessionsOptions {
    /** Ends this computer's sessions of Neore's own agent, so none writes a record behind a delete. */
    endFirstParty: () => Promise<void>;
    /** Whether Neore's own agent is registered for the computer (no id) or the server. */
    firstParty: (deviceId?: string) => boolean;
    /** Deletes every saved session here, whoever opened it (the window's explicit button only). */
    forgetAllHere: () => Promise<number>;
    /** The same on a connected server (rejects with the core's one word). */
    forgetAllOn: (deviceId: string) => Promise<number>;
    /** Deletes these saved sessions here: how many went. Rejects with the core's fixed phrase. */
    forgetHere: (ids: string[]) => Promise<number>;
    /** The same on a connected server, over its live connection only (rejects with the core's one word). */
    forgetOn: (deviceId: string, ids: string[]) => Promise<number>;
    ids: SavedSessionIds;
    log?: (message: string) => void;
}

const inChunks = async (ids: string[], send: (chunk: string[]) => Promise<number>): Promise<number> => {
    let total = 0;

    for (let at = 0; at < ids.length; at += IDS_PER_REQUEST) {
        // eslint-disable-next-line no-await-in-loop -- one request at a time: a server answers them in turn
        total += await send(ids.slice(at, at + IDS_PER_REQUEST));
    }

    return total;
};

/** The deletes of saved sessions: what the window asks for, and what a removal, an unpair and a pairing to another device do. */
export class SavedSessions {
    private retiring = false;

    private unlistedHere = false;

    public constructor(private readonly options: SavedSessionsOptions) {}

    /** A first-party session of this computer, or of a server, is open: its id is one of ours. */
    public record(place: string, id: string): void {
        this.options.ids.record(place, id);
    }

    /** One session's record on this computer. The core judges the id; one that names no record is {@link NO_SAVED_RECORD}. */
    public async forgetSession(id: string): Promise<number> {
        try {
            const removed = await this.options.forgetHere([id]);

            this.options.ids.release(HERE, [id]);

            return removed;
        } catch (error) {
            throw error instanceof Error && error.message.includes(NOT_AN_ID) ? new Error(NO_SAVED_RECORD, { cause: error }) : error;
        }
    }

    /** Every saved session on this computer, whoever opened it. */
    public async forgetAllHere(): Promise<number> {
        const removed = await this.options.forgetAllHere();

        this.options.ids.clear(HERE);

        return removed;
    }

    /** Every saved session on a connected server, whoever opened it. A failure is worded for the window. */
    public async forgetAllOn(server: ServerRef): Promise<number> {
        try {
            const removed = await this.options.forgetAllOn(server.deviceId);

            this.options.ids.clear(server.deviceId);

            return removed;
        } catch (error) {
            throw new Error(`${server.name}: its saved agent sessions were not deleted, because ${WHY[whyKept(error)]}.`, { cause: error });
        }
    }

    /**
     * Deletes the saved sessions this app opened on a server, over the connection that is up, and says what became of them. It never
     * throws and never waits for a person: a server that is not connected, one whose host is older than the request and one that could
     * not delete all count as kept, and the removal or unpair that asked goes on. With no list for the server it deletes nothing.
     */
    public async removeServer(server: ServerRef): Promise<ServerRemoval["savedSessions"]> {
        const { deviceId } = server;
        const { ids } = this.options;
        const listed = ids.ids(deviceId);

        if (listed.length === 0) {
            // A place with a list that is empty has none left; one without a list may hold sessions opened before the list was kept.
            return ids.listed(deviceId) || !this.options.firstParty(deviceId) ? "deleted" : "unlisted";
        }

        try {
            await inChunks(listed, async (chunk) => await this.options.forgetOn(deviceId, chunk));
            ids.forget(deviceId);

            return "deleted";
        } catch (error) {
            return whyKept(error);
        }
    }

    /** Tries every server in parallel and returns those whose saved sessions stay on them. */
    public async removeServers(servers: ReadonlyArray<ServerRef>): Promise<KeptServer[]> {
        const outcomes = await Promise.all(
            servers.map(async (server) => {
                const why = await this.removeServer(server);

                return { name: server.name, why };
            }),
        );

        return outcomes.flatMap(({ name, why }) => (why === "deleted" ? [] : [{ name, why }]));
    }

    /**
     * Before an unpair (or a pairing to another device): this computer's own ids are written down as to be deleted, so an app that
     * quits before it is done deletes them at its next start. Nothing is deleted yet: the unpair may not happen.
     */
    public beginUnpair(): void {
        const { ids } = this.options;

        this.unlistedHere = !ids.listed(HERE) && this.options.firstParty();
        ids.retire(HERE);
        this.retiring = true;
    }

    /** The unpair did not happen: the ids are listed again. */
    public cancelUnpair(): void {
        if (!this.retiring) {
            return;
        }

        this.options.ids.restore(HERE);
        this.retiring = false;
    }

    /**
     * After the unpair: this computer's first-party sessions end (an unpair keeps folder approvals, so they would go on and write a new
     * record) and the ids marked in {@link beginUnpair} are deleted. Returns what the person is told, nothing when all went.
     */
    public async finishUnpair(kept: ReadonlyArray<KeptServer>): Promise<string[]> {
        const deleted = this.retiring ? await this.settle() : true;

        // The core forgets every server with the pairing: no list of one is of use any more.
        if (this.retiring) {
            this.options.ids.prune([HERE]);
        }

        this.retiring = false;

        let here: "failed" | "unlisted" | undefined;

        if (!deleted) {
            here = "failed";
        } else if (this.unlistedHere) {
            here = "unlisted";
        }

        const note = unpairNote(here, kept);

        this.unlistedHere = false;

        return note === undefined ? [] : [note];
    }

    /** A pairing to another device is an unpair of the account's sessions: this computer's are deleted, and the servers it kept are gone. */
    public async retireForNewPairing(): Promise<string[]> {
        this.beginUnpair();

        return await this.finishUnpair([]);
    }

    /** A server the core has removed: its list goes, whatever became of its sessions. */
    public forgetServer(deviceId: string): void {
        this.options.ids.forget(deviceId);
    }

    /** At the app's start: what an unpair marked and did not finish is deleted now. */
    public async retryPending(): Promise<void> {
        if (this.options.ids.pending(HERE).length > 0 && !await this.settle()) {
            this.options.log?.("[saved-sessions] the saved sessions marked for deletion could not all be deleted; tried again at the next start");
        }
    }

    /** Ends this computer's first-party sessions, then deletes the ids marked as pending here. `true` when they are gone (or none were). */
    private async settle(): Promise<boolean> {
        const { ids } = this.options;
        const pending = ids.pending(HERE);

        if (pending.length === 0) {
            return true;
        }

        if (!await succeeded(this.options.endFirstParty)) {
            this.options.log?.("[saved-sessions] this computer's agent sessions could not all be ended before their records were deleted");
        }

        const deleted = await succeeded(async () => await inChunks(pending, async (chunk) => await this.options.forgetHere(chunk)));

        if (deleted) {
            ids.settle(HERE);
        }

        return deleted;
    }
}

export { NO_SAVED_RECORD } from "../acp/saved-record";
