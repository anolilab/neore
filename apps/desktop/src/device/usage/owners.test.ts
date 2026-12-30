// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { Owned } from "./owners";
import { Owners } from "./owners";
import type { ProcessUsage } from "./spent";

const APP = 10;
const CHAT = { commandsEnded: 0, pids: [100], sessionId: "chat" };

/** Processes as `[pid, ppid, what differs]`. */
const table = (...rows: [pid: number, ppid: number, more?: Partial<ProcessUsage>][]): ProcessUsage[] =>
    rows.map(([pid, ppid, more]) => {
        return { cpu: 0, group: 0, hasEnded: false, memoryKb: 1, name: "node", pid, ppid, reaped: 0, servesEveryone: false, started: 1, ...more };
    });

const pidsOf = ({ app, sessions }: Owned): Record<string, number[]> =>
    Object.fromEntries([
        ["app", app.map(({ pid }) => pid)],
        ...Array.from(sessions, ([id, { isLeft, rows }]) => [isLeft ? `${id} left` : id, rows.map(({ pid }) => pid)] as const),
    ]);

describe(Owners, () => {
    it("ties a tree to its session and the rest of the app's tree to the app", () => {
        const owners = new Owners(APP);
        const rows = table([APP, 1], [11, APP], [100, APP], [101, 100], [200, APP]);

        const owned = owners.assign(rows, [CHAT, { commandsEnded: 0, pids: [200], sessionId: "other" }]);

        expect(pidsOf(owned)).toStrictEqual({ app: [APP, 11], chat: [100, 101], other: [200] });
    });

    it("keeps what left the tree, with what it starts later, and calls it left over once the session is over", () => {
        const owners = new Owners(APP);

        owners.assign(table([APP, 1], [100, APP], [101, 100]), [CHAT]);
        // Its shell is gone, so it stands below nobody.
        const owned = owners.assign(table([APP, 1], [100, APP], [101, 1], [102, 101]), [CHAT]);

        expect(pidsOf(owned)).toStrictEqual({ app: [APP], chat: [100, 101, 102] });
        expect(owners.request([])).toStrictEqual([
            [APP],
            [
                { pid: 100, started: 1 },
                { pid: 101, started: 1 },
                { pid: 102, started: 1 },
            ],
            [],
        ]);

        const afterwards = owners.assign(table([APP, 1], [101, 1], [102, 101]), []);

        expect(pidsOf(afterwards)).toStrictEqual({ app: [APP], "chat left": [101, 102] });
    });

    it("finds what an earlier run of the app left, and not a program that got its pid", () => {
        const seen = [
            { pid: 101, sessionId: "chat", started: 1 },
            { pid: 102, sessionId: "chat", started: 1 },
        ];

        const owned = new Owners(APP, seen).assign(table([APP, 1], [101, 1], [102, 1, { started: 2 }]), []);

        expect(pidsOf(owned)).toStrictEqual({ app: [APP], "chat left": [101] });
    });

    it("finds by its group what left between two readings, unless the number leads a stranger's group by now", () => {
        const start = (): Owners => {
            const owners = new Owners(APP);

            owners.assign(table([APP, 1, { group: APP }], [100, APP, { group: 100 }]), [CHAT]);

            return owners;
        };

        expect(start().request([CHAT])[2]).toStrictEqual([100]);

        const owned = start().assign(table([APP, 1], [150, 1, { group: 100 }]), []);

        expect(pidsOf(owned)).toStrictEqual({ app: [APP], "chat left": [150] });

        const strangers = start().assign(table([APP, 1], [100, 1, { group: 100, started: 9 }], [150, 100, { group: 100, started: 9 }]), []);

        expect(pidsOf(strangers)).toStrictEqual({ app: [APP] });
    });

    it("never takes the app's own group for a session's", () => {
        const owners = new Owners(APP);

        owners.assign(table([APP, 1, { group: APP }], [100, APP, { group: APP }]), [CHAT]);

        expect(owners.request([CHAT])[2]).toStrictEqual([]);
    });

    it("leaves the keeper of a person's keys alone once it stands by itself", () => {
        const owners = new Owners(APP);

        owners.assign(table([100, APP], [101, 100, { name: "gpg-agent", servesEveryone: true }]), [CHAT]);

        const owned = owners.assign(table([101, 1, { name: "gpg-agent", servesEveryone: true }]), []);

        expect(pidsOf(owned)).toStrictEqual({ app: [] });
    });

    it("looks without remembering, for a reading beside the watcher's own", () => {
        const owners = new Owners(APP);

        owners.assign(table([100, APP], [101, 100]), [CHAT]);
        // One that saw less must not make it forget the other.
        owners.look(table([100, APP]), [CHAT]);

        const left = owners.look(table([101, 1]), []);

        expect(pidsOf(left)).toStrictEqual({ app: [], "chat left": [101] });
    });

    it("ties what runs in a scope to the scope's session, wherever it stands", () => {
        const owned = new Owners(APP).assign(table([100, APP], [150, 1, { within: 100 }]), [CHAT]);

        expect(pidsOf(owned)).toStrictEqual({ app: [], chat: [100, 150] });
    });
});
