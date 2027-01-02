/**
 * Two editors against one server, driven by a seeded random sequence of edits, pauses, delayed pushes, lost answers and failed saves. When the
 * dust has settled both editors and the server hold the same graph, and no edit is missing unless a conflict over that step was shown.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useWorkflowStore } from "../stores/workflow-store";
import type { Arrival, SyncStatus } from "./sync-engine";
import type { TestEditor } from "./sync-test-kit";
import { closeEditors, FakeServer, freshStore, openEditor, step, wire } from "./sync-test-kit";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

/** A small seeded generator (a linear congruential one): the same seed is the same run. */
const random = (seed: number): (() => number) => {
    let state = seed;

    return () => {
        state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;

        return state / 4_294_967_296;
    };
};

const byText = (a: string, b: string): number => a.localeCompare(b);

interface Player {
    editor: TestEditor;
    /** Pushes that have not reached this editor yet. */
    inbox: Arrival[];
    /** What this editor last did to each step: a label it wrote, or its removal. */
    last: Map<string, { label: string | null; seq: number }>;
    name: string;
    /** Steps this editor was shown a conflict for. */
    shown: Set<string>;
}

const shapeOf = (store: typeof useWorkflowStore) => {
    const { edges, nodes } = store.getState();

    return {
        edges: edges.map((edge) => `${edge.id}:${edge.source}>${edge.target}`).toSorted(byText),
        nodes: nodes
            .map((node) => `${node.id}|${String((node.data as { label?: unknown }).label)}|${String(node.position.x)},${String(node.position.y)}`)
            .toSorted(byText),
    };
};

const serverShape = (server: FakeServer) => {
    return {
        edges: server.edges.map((edge) => `${edge.id}:${edge.source}>${edge.target}`).toSorted(byText),
        nodes: server.nodes
            .map((node) => `${node.id}|${String((node.data as { label?: unknown }).label)}|${String(node.position.x)},${String(node.position.y)}`)
            .toSorted(byText),
    };
};

/** What the runs together did, so a run of nothing does not pass: some conflicts were shown, and some saves were refused. */
const totals = { conflicts: 0, refused: 0, saves: 0 };

const SEEDS = Array.from({ length: 40 }, (_unused, index) => index + 1);
const STEPS = 60;

describe("two editors and a server, at random", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        closeEditors();
        vi.useRealTimers();
    });

    afterAll(() => {
        expect(totals.saves).toBeGreaterThan(500);
        expect(totals.conflicts).toBeGreaterThan(20);
        expect(totals.refused).toBeGreaterThan(20);
    });

    it.each(SEEDS)("ends with the same graph in both and on the server (seed %i)", async (seed) => {
        const next = random(seed);
        const pick = <T>(items: ReadonlyArray<T>): T | undefined => items[Math.floor(next() * items.length)];
        const server = new FakeServer({
            edges: [wire("e1", "n0", "n1"), wire("e2", "n1", "n2"), wire("e3", "n3", "n4")],
            nodes: Array.from({ length: 6 }, (_unused, index) => step(`n${String(index)}`, `start ${String(index)}`, { position: { x: index * 100, y: 0 } })),
        });
        const players: Player[] = [];

        for (const [index, store] of [useWorkflowStore, await freshStore()].entries()) {
            const editor = openEditor(server, store, { listen: false });
            const player: Player = { editor, inbox: [], last: new Map(), name: index === 0 ? "A" : "B", shown: new Set() };

            server.subscribe((arrival) => {
                player.inbox.push(arrival);
            });
            players.push(player);
        }

        const seen = (player: Player): void => {
            const latest: SyncStatus | undefined = player.editor.statuses.at(-1);

            const shown = latest?.conflicts ?? [];

            for (const conflict of shown) {
                player.shown.add(conflict.id);
            }
        };
        const deliver = (player: Player, all: boolean): void => {
            for (let left = all ? player.inbox.length : 1; left > 0; left -= 1) {
                const arrival = player.inbox.shift();

                if (arrival) {
                    player.editor.engine.receive(arrival);
                }
            }

            seen(player);
        };
        let counter = 0;
        let clock = 0;

        for (let index = 0; index < STEPS; index += 1) {
            const player = pick(players)!;
            const state = player.editor.store.getState();
            const ids = state.nodes.map((node) => node.id);
            const id = pick(ids);
            const roll = next();

            if (roll < 0.35 && id !== undefined) {
                counter += 1;

                const label = `${player.name}${String(counter)}`;

                state.updateNode(id, { label });
                clock += 1;
                player.last.set(id, { label, seq: clock });
            } else if (roll < 0.5 && id !== undefined) {
                state.setNodes(
                    state.nodes.map((node) => (node.id === id ? { ...node, position: { x: Math.round(next() * 500), y: Math.round(next() * 500) } } : node)),
                );
            } else if (roll < 0.58) {
                counter += 1;

                const added = state.addNode("text", { x: Math.round(next() * 500), y: 300 }, { label: `${player.name}${String(counter)}` });

                clock += 1;
                player.last.set(added, { label: `${player.name}${String(counter)}`, seq: clock });
            } else if (roll < 0.66 && id !== undefined) {
                state.deleteNode(id);
                clock += 1;
                player.last.set(id, { label: null, seq: clock });
            } else if (roll < 0.72 && ids.length >= 2) {
                const [source, target] = [pick(ids)!, pick(ids)!];

                if (source !== target) {
                    state.setEdges([
                        ...state.edges.filter((edge) => edge.id !== `x${source}${target}`),
                        { id: `x${source}${target}`, source, target } as never,
                    ]);
                }
            } else if (roll < 0.76 && state.edges.length > 0) {
                const edge = pick(state.edges)!;

                state.setEdges(state.edges.filter((other) => other.id !== edge.id));
            } else if (roll < 0.84) {
                deliver(player, next() < 0.5);
            } else if (roll < 0.88) {
                server.lostAnswers += 1;
            } else if (roll < 0.91) {
                server.failures += 1;
            } else if (roll < 0.95) {
                const conflict = pick(player.editor.statuses.at(-1)?.conflicts ?? []);

                if (conflict) {
                    player.editor.engine.resolve(conflict.id, next() < 0.5 ? "mine" : "theirs");
                }
            } else {
                void player.editor.engine.flush();
            }

            await vi.advanceTimersByTimeAsync(Math.round(next() * 2000));

            for (const other of players) {
                seen(other);
            }
        }

        // Settle: no more failures, everything delivered, the conflicts settled one way on one side and the other way on the other.
        server.failures = 0;
        server.lostAnswers = 0;

        for (let round = 0; round < 30; round += 1) {
            for (const player of players) {
                deliver(player, true);

                const open = player.editor.statuses.at(-1)?.conflicts ?? [];

                for (const conflict of open) {
                    player.editor.engine.resolve(conflict.id, player.name === "A" ? "mine" : "theirs");
                }
            }

            await vi.advanceTimersByTimeAsync(40_000);
            await Promise.all(players.map(async (player) => await player.editor.engine.flush()));

            if (players.every((player) => player.inbox.length === 0 && shapeOf(player.editor.store).nodes.join(",") === serverShape(server).nodes.join(","))) {
                break;
            }
        }

        for (const player of players) {
            deliver(player, true);
        }

        await vi.advanceTimersByTimeAsync(40_000);

        expect(shapeOf(players[0]!.editor.store)).toEqual(serverShape(server));
        expect(shapeOf(players[1]!.editor.store)).toEqual(serverShape(server));
        expect(players.map((player) => player.editor.store.getState().isDirty)).toEqual([false, false]);

        totals.saves += server.saves.length;
        totals.conflicts += players.reduce((sum, player) => sum + player.shown.size, 0);
        totals.refused += server.saves.reduce((sum, save) => sum + (save.result?.refused.length ?? 0), 0);

        // No edit is missing unless a conflict over its step was shown, or the other editor's last word on it came later.
        const labelsOf = new Map(server.nodes.map((node) => [node.id, (node.data as { label?: string }).label] as const));

        for (const player of players) {
            for (const [id, { label, seq }] of player.last) {
                const later = players.some((other) => other !== player && (other.last.get(id)?.seq ?? 0) > seq);
                const explained = players.some((other) => other.shown.has(id)) || later;

                if (label !== null && labelsOf.get(id) !== label && !explained) {
                    expect.fail(`${player.name}'s edit of ${id} (${label}) is missing and no conflict was shown: the server has ${String(labelsOf.get(id))}`);
                }

                if (label === null && labelsOf.has(id) && !explained) {
                    expect.fail(`${player.name}'s removal of ${id} is missing and no conflict was shown`);
                }
            }
        }
    });
});
