/**
 * What the UI keeps between runs, in the person's own config folder: the messages they wrote and the sessions they had, each
 * for the folder it belongs to. Two files of JSON lines, readable by the person alone (0600). A message that holds a key or
 * something shaped like one is not written, and a session is then listed without its words. The conversations themselves are
 * the agent's (`agent_sessions.rs`), which has no way to list them: this list is how the UI knows their ids.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { CONFIG_DIR_MODE, CONFIG_FILE_MODE } from "../../config";
import { isRecord } from "../acp";
import { hasSecret } from "../secrets";
import { clean, label } from "./text";

/** The most of a file that is read, from its end. */
const MAX_READ = 2 * 1024 * 1024;
const MAX_HISTORY = 500;
const MAX_SESSIONS = 200;
/** A longer message is remembered while the program runs and not written. */
const MAX_SAVED_MESSAGE = 10_000;

/** The agent removes a saved session this long after its last change (`RETENTION`, `agent_sessions.rs`). */
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const HIDDEN_TITLE = "(its first message is not shown: it may hold a secret)";

/** The shape of an id that may be sent back to the agent. */
const SESSION_ID = /^[\w-]{1,128}$/u;

export interface SavedSession {
    at: number;
    id: string;
    title: string;
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/** One file of JSON lines. A failure to write is told once by the caller and never ends the session. */
class LineFile {
    public constructor(
        private readonly folder: string,
        private readonly path: string,
    ) {}

    public async read(): Promise<Record<string, unknown>[]> {
        try {
            // A link or a pipe in the place of the file is not opened or waited for.
            const handle = await open(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));

            try {
                const stat = await handle.stat();

                if (!stat.isFile()) {
                    return [];
                }

                const length = Math.min(stat.size, MAX_READ);
                const buffer = Buffer.alloc(length);
                const { bytesRead } = await handle.read(buffer, 0, length, stat.size - length);
                const lines = buffer.toString("utf8", 0, bytesRead).split("\n");

                // Read from the middle, the first line is a part of one: it does not parse, like any other line that is not ours.
                return lines.flatMap((line) => {
                    try {
                        const record: unknown = JSON.parse(line);

                        return isRecord(record) ? [record] : [];
                    } catch {
                        return [];
                    }
                });
            } finally {
                await handle.close();
            }
        } catch (error) {
            if (isMissing(error)) {
                return [];
            }

            throw error;
        }
    }

    public async append(record: Record<string, unknown>): Promise<void> {
        await mkdir(this.folder, { mode: CONFIG_DIR_MODE, recursive: true });

        const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
        const handle = await open(this.path, flags, CONFIG_FILE_MODE);

        try {
            if (process.platform !== "win32") {
                // The mode of `open` is for a new file and filtered by the umask; this makes it exact for any.
                await handle.chmod(CONFIG_FILE_MODE);
            }

            // One write to a file opened for append: two programs that add a line do not mix them.
            await handle.write(`${JSON.stringify(record)}\n`);
        } finally {
            await handle.close();
        }
    }

    /** Writes the whole file anew, beside it and then over it. */
    public async replace(records: ReadonlyArray<Record<string, unknown>>): Promise<void> {
        const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;

        try {
            const handle = await open(temporary, "wx", CONFIG_FILE_MODE);

            try {
                await handle.writeFile(records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
            } finally {
                await handle.close();
            }

            await rename(temporary, this.path);
        } catch (error) {
            await rm(temporary, { force: true });

            throw error;
        }
    }
}

export class CodeStore {
    private readonly historyFile: LineFile;

    private readonly sessionFile: LineFile;

    public constructor(
        folder: string,
        /** The folder the agent works in: only its messages and sessions are read. */
        private readonly cwd: string,
        private readonly secrets: ReadonlyArray<string>,
        private readonly now: () => number,
    ) {
        this.historyFile = new LineFile(folder, join(folder, "code-history.jsonl"));
        this.sessionFile = new LineFile(folder, join(folder, "code-sessions.jsonl"));
    }

    /** The messages written in this folder, oldest first. */
    public async history(): Promise<string[]> {
        const records = await this.historyFile.read();

        if (records.length > MAX_HISTORY * 2) {
            await this.historyFile.replace(records.slice(-MAX_HISTORY));
        }

        return records
            .flatMap((record) => (record["cwd"] === this.cwd && typeof record["text"] === "string" ? [clean(record["text"])] : []))
            .slice(-MAX_HISTORY);
    }

    /** Writes the message down, unless it must not be. */
    public async remember(text: string): Promise<void> {
        if (text.trim() !== "" && text.length <= MAX_SAVED_MESSAGE && !this.isPrivate(text)) {
            await this.historyFile.append({ at: this.now(), cwd: this.cwd, text });
        }
    }

    /** What a session is called: the beginning of its first message. The whole message is judged, since a cut could hide what gives a key away. */
    public titleOf(message: string): string {
        return this.isPrivate(message) ? HIDDEN_TITLE : label(message, 80);
    }

    /** The sessions of this folder the agent may still have, newest first. */
    public async sessions(): Promise<SavedSession[]> {
        const records = await this.sessionFile.read();
        const known = new Map<string, Record<string, unknown>>();

        for (const record of records) {
            const { at, id } = record;

            if (typeof id === "string" && typeof at === "number" && SESSION_ID.test(id)) {
                // The last line of a session says where it stands; a title is given once.
                known.delete(id);
                known.set(id, record);
            }
        }

        const oldest = this.now() - RETENTION_MS;
        const kept = known
            .values()
            .filter((record) => record["isGone"] !== true && Number(record["at"]) > oldest)
            .toArray();

        if (records.length > MAX_SESSIONS * 2) {
            await this.sessionFile.replace(kept.slice(-MAX_SESSIONS));
        }

        return kept
            .filter((record) => record["cwd"] === this.cwd)
            .map((record) => {
                return { at: Number(record["at"]), id: String(record["id"]), title: typeof record["title"] === "string" ? record["title"] : "" };
            })
            .toReversed();
    }

    /** The session was used now. `title` is `titleOf` its first message. */
    public async touch(id: string, title: string): Promise<void> {
        if (SESSION_ID.test(id)) {
            await this.sessionFile.append({ at: this.now(), cwd: this.cwd, id, title });
        }
    }

    /** The agent no longer has the session. */
    public async forget(id: string): Promise<void> {
        await this.sessionFile.append({ at: this.now(), cwd: this.cwd, id, isGone: true });
    }

    /** A message that is not kept: it holds a secret, or starts with a space, the person's own way to say so (as in a shell). */
    private isPrivate(message: string): boolean {
        return message.startsWith(" ") || hasSecret(message, this.secrets);
    }
}
