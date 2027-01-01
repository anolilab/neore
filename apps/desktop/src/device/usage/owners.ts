/**
 * Which session a process belongs to. A session owns the trees that start at its roots, and whatever it once owned that still runs:
 * a program that left the tree, or that outlived the session. A program that cannot be tied to a session is nobody's, never a guess.
 */
import { descendantsOf } from "../../acp/ports/process-table";
import type { ProcessIdentity, ProcessUsage } from "./spent";
import { identity } from "./spent";

/** A live session and where its trees start. */
export interface LiveSession {
    /** How many of the commands the app ran for it no longer run. */
    commandsEnded: number;
    pids: number[];
    sessionId: string;
}

/** A process that a session started, as it is kept over a restart of the app. */
export interface SeenProcess extends ProcessIdentity {
    sessionId: string;
}

export interface Owned {
    /** The app itself: its windows and helpers, and its terminals. */
    app: ProcessUsage[];
    /** Per session. One whose session is over is a leftover (`isLeft`). */
    sessions: Map<string, { isLeft: boolean; rows: ProcessUsage[] }>;
}

export class Owners {
    /** By {@link identity}. */
    #seen: Map<string, SeenProcess>;

    /** Process groups that a process of a session leads or led, with that session. */
    #groups = new Map<number, string>();

    public constructor(
        private readonly appPid: number,
        seen: SeenProcess[] = [],
    ) {
        this.#seen = new Map(seen.map((process) => [identity(process), process]));
    }

    public get seen(): SeenProcess[] {
        return Array.from(this.#seen, ([, process]) => process);
    }

    public forget(): void {
        this.#seen.clear();
        this.#groups.clear();
    }

    /** What to ask the reader for. */
    public request(sessions: LiveSession[]): [roots: number[], known: ProcessIdentity[], groups: number[]] {
        const known = this.seen.map(({ pid, started }) => {
            return { pid, started };
        });

        return [[...sessions.flatMap(({ pids }) => pids), this.appPid], known, Array.from(this.#groups, ([group]) => group)];
    }

    /** Ties each process of an answer to {@link request} to its session, and remembers it. */
    public assign(table: ProcessUsage[], sessions: LiveSession[]): Owned {
        const owner = this.#ownersIn(table, sessions);
        const owned = this.#owned(table, sessions, owner);

        this.#seen = new Map();

        for (const [sessionId, { rows }] of owned.sessions) {
            for (const row of rows) {
                this.#seen.set(identity(row), { pid: row.pid, sessionId, started: row.started });
            }
        }

        this.#keepGroups(table, owner);

        return owned;
    }

    /** As {@link assign}, and remembers nothing: a second reading beside the watcher's must not replace what that one knows. */
    public look(table: ProcessUsage[], sessions: LiveSession[]): Owned {
        return this.#owned(table, sessions, this.#ownersIn(table, sessions));
    }

    #owned(table: ProcessUsage[], sessions: LiveSession[], owner: ReadonlyMap<number, string>): Owned {
        const live = new Set(sessions.map(({ sessionId }) => sessionId));
        const owned: Owned = { app: [], sessions: new Map() };

        for (const row of table) {
            const sessionId = owner.get(row.pid);

            if (sessionId !== undefined) {
                const entry = owned.sessions.get(sessionId) ?? { isLeft: !live.has(sessionId), rows: [] };

                entry.rows.push(row);
                owned.sessions.set(sessionId, entry);
            }
        }

        const app = new Set([this.appPid, ...descendantsOf(table, this.appPid).map(({ pid }) => pid)]);

        owned.app = table.filter(({ pid }) => app.has(pid) && !owner.has(pid));

        return owned;
    }

    #ownersIn(table: ProcessUsage[], sessions: LiveSession[]): Map<number, string> {
        const owner = new Map<number, string>();
        const claim = (root: number, sessionId: string): void => {
            for (const pid of [root, ...descendantsOf(table, root).map((row) => row.pid)]) {
                if (!owner.has(pid)) {
                    owner.set(pid, sessionId);
                }
            }
        };

        for (const { pids, sessionId } of sessions) {
            for (const pid of pids) {
                claim(pid, sessionId);
            }
        }

        const strangers = this.#strangeLeaders(table, owner);

        for (const row of table) {
            const scoped = row.within === undefined ? undefined : owner.get(row.within);
            const grouped = strangers.has(row.group) ? undefined : this.#groups.get(row.group);
            const sessionId = scoped ?? this.#seen.get(identity(row))?.sessionId ?? grouped;

            if (sessionId !== undefined && !owner.has(row.pid) && !row.servesEveryone) {
                claim(row.pid, sessionId);
            }
        }

        return owner;
    }

    /** The groups whose number was given to another program's: its leader is there, and is nobody we know. */
    #strangeLeaders(table: ProcessUsage[], owner: ReadonlyMap<number, string>): Set<number> {
        return new Set(table.filter((row) => row.pid === row.group && !owner.has(row.pid) && !this.#seen.has(identity(row))).map(({ group }) => group));
    }

    #keepGroups(table: ProcessUsage[], owner: ReadonlyMap<number, string>): void {
        const groups = new Map<number, string>();

        for (const { group, pid } of table) {
            const sessionId = owner.get(pid);

            // Led by one of ours now, or known to have been. The app's own group is everybody's.
            if (sessionId !== undefined && group > 0 && (owner.has(group) || this.#groups.get(group) === sessionId)) {
                groups.set(group, sessionId);
            }
        }

        this.#groups = groups;
    }
}
