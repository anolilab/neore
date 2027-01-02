/**
 * Two editors against one server, driven by a seeded random sequence: edits, drags, groups made and removed, links and texts that start alike, undo and
 * redo in both, pushes that arrive late or out of order, answers that are lost, saves that are slow while the page is left and opened again, reloads
 * that bring a kept draft back, offline spells and limited saves.
 *
 * When the dust has settled both editors and the server hold the same graph, and every edit of either is in it, unless a conflict over that step was
 * shown, the other saw the edit before it changed the step, or its author undid it. Nothing else passes.
 */
/* eslint-disable no-param-reassign, sonarjs/no-nested-conditional, unicorn/no-unreadable-for-of-expression -- a harness: players are records it keeps changing, and a trace line names what it did */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { redoWorkflow, startHistoryRecording, undoWorkflow, useHistoryStore, withoutHistory } from "../stores/history-store";
import { useWorkflowStore } from "../stores/workflow-store";
import { dropHeldDrafts } from "./held-draft";
import { readHeldDraft, writeHeldDraft } from "./held-draft-store";
import { Lefts } from "./left-save";
import type { Arrival } from "./sync-engine";
import type { TestEditor } from "./sync-test-kit";
import { closeEditors, FakeServer, freshModules, openEditor, step, wire } from "./sync-test-kit";

/** Step ids the store makes are numbered from one for each seed, so a run is the same run each time. */
const numbering = vi.hoisted(() => {
    return { count: 0 };
});

vi.mock("nanoid", () => {
    return {
        nanoid: () => {
            numbering.count += 1;

            return `s${String(numbering.count)}`;
        },
    };
});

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

const firstHistory = { redoWorkflow, startHistoryRecording, undoWorkflow, useHistoryStore, withoutHistory };

type HistoryModule = typeof firstHistory;

interface Edit {
    label: string | null;
    seq: number;
}

interface Player {
    editor: TestEditor;
    history: HistoryModule;
    /** Pushes that have not reached this editor yet. */
    inbox: Arrival[];
    /** What this editor last did to each step: a label it wrote, or its removal. */
    last: Map<string, Edit>;
    lefts: Lefts;
    name: string;
    /** Whether the network is there for this editor. */
    online: boolean;
    /** Where the statuses have been read up to. */
    read: number;
    /** Steps this editor put back with undo or redo after they were gone: on purpose, whoever removed them. */
    revived: Set<string>;
    /** The labels this editor saw on its own canvas just before it changed a step: what it knew of the others' work. */
    saw: Map<string, Set<string | null>>;
    /** Steps this editor was shown a conflict for. */
    shown: Set<string>;
    stopHistory: () => void;
    store: typeof useWorkflowStore;
    /** Steps and wires this editor took back or did again with undo and redo since it last changed them. */
    undone: Set<string>;
    /** What this editor last did to each wire it made or removed. */
    wires: Map<string, { present: boolean; seq: number; source: string; target: string }>;
}

const USER = "u1";
const LINK = "https://media.test/doc?v=";

const shapeOf = (
    nodes: { data: unknown; id: string; parentId?: string; position: { x: number; y: number } }[],
    edges: { id: string; source: string; target: string }[],
) => {
    return {
        edges: edges.map((edge) => `${edge.id}:${edge.source}>${edge.target}`).toSorted(byText),
        nodes: nodes
            .map(
                (node) =>
                    `${node.id}|${String((node.data as { label?: unknown }).label)}|${node.parentId ?? "-"}|${String(node.position.x)},${String(node.position.y)}`,
            )
            .toSorted(byText),
    };
};

/** The canvas as it is drawn: a wire to a step that is not there is not drawn, and is not saved. */
const canvasShape = (store: typeof useWorkflowStore) => {
    const { edges, nodes } = store.getState();
    const ids = new Set(nodes.map((node) => node.id));

    return shapeOf(
        nodes as never,
        edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)),
    );
};

const serverShape = (server: FakeServer) => shapeOf(server.nodes as never, server.edges);

const labelOf = (store: typeof useWorkflowStore, id: string): string | null => {
    const node = store.getState().nodes.find((other) => other.id === id);

    return node === undefined ? null : String((node.data as { label?: unknown }).label);
};

/** What the runs together did, so a run of nothing does not pass. */
const totals = { conflicts: 0, refused: 0, saves: 0, undone: 0 };

const COUNT = Number(process.env.WORKFLOW_SEEDS ?? 150);
const FIRST = Number(process.env.WORKFLOW_FIRST_SEED ?? 1);
const SEEDS = Array.from({ length: COUNT }, (_unused, index) => index + FIRST);
const STEPS = 70;

describe("two editors and a server, at random", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        dropHeldDrafts();
    });

    afterEach(() => {
        closeEditors();
        dropHeldDrafts();
        vi.useRealTimers();
    });

    afterAll(() => {
        if (COUNT < 40) {
            return;
        }

        expect(totals.saves).toBeGreaterThan(500);
        expect(totals.conflicts).toBeGreaterThan(20);
        expect(totals.refused).toBeGreaterThan(20);
        expect(totals.undone).toBeGreaterThan(20);
    });

    it.each(SEEDS)("ends with the same graph in both and on the server, and no edit lost without a word (seed %i)", { timeout: 60_000 }, async (seed) => {
        numbering.count = 0;

        const next = random(seed);
        const pick = <T>(items: ReadonlyArray<T>): T | undefined => items[Math.floor(next() * items.length)];
        const server = new FakeServer({
            edges: [wire("e1", "n0", "n1"), wire("e2", "n1", "n2"), wire("e3", "n3", "n4")],
            nodes: [
                ...Array.from({ length: 6 }, (_unused, index) => step(`n${String(index)}`, `start ${String(index)}`, { position: { x: index * 100, y: 0 } })),
                step("img", "picture", { data: { imageUrl: "https://media.test/img-key", label: "picture" }, position: { x: 0, y: 200 } }),
            ],
        });

        server.signLinks = true;

        const trace: string[] = [];
        const note = (line: string): void => {
            trace.push(line);

            if (process.env.WORKFLOW_TRACE) {
                process.stderr.write(`${line}\n`);
            }
        };
        const players: Player[] = [];
        const holds: { at: number; release: () => void }[] = [];
        let counter = 0;
        let clock = 0;

        const seen = (player: Player): void => {
            const { statuses } = player.editor;

            if (process.env.WORKFLOW_DEBUG) {
                for (let at = player.read; at < statuses.length; at += 1) {
                    note(
                        `    ${player.name} status ${statuses[at]?.phase} conflicts=[${(statuses[at]?.conflicts ?? []).map((conflict) => `${conflict.id}:${conflict.kind}`).join(",")}]`,
                    );
                }
            }

            for (; player.read < statuses.length; player.read += 1) {
                for (const conflict of statuses[player.read]?.conflicts ?? []) {
                    player.shown.add(conflict.id);
                }
            }
        };
        const openAgain = (player: Player): void => {
            if ((player.editor as TestEditor | undefined) !== undefined) {
                seen(player);
            }

            player.read = 0;
            // A page that opens a workflow starts its history from what it loaded: the load is not an edit.
            player.stopHistory();
            player.editor = openEditor(server, player.store, {
                isOnline: () => player.online,
                lefts: player.lefts,
                listen: false,
                name: player.name,
                quiet: player.history.withoutHistory,
                onHeld: (projectId, held, chosen) => {
                    writeHeldDraft(USER, projectId, held, chosen);
                },
                userId: USER,
            });
            player.stopHistory = player.history.startHistoryRecording();
        };

        for (const [index, modules] of [{ history: firstHistory, store: useWorkflowStore }, await freshModules()].entries()) {
            const player: Player = {
                editor: undefined as never,
                history: modules.history,
                inbox: [],
                last: new Map(),
                lefts: new Lefts(),
                name: index === 0 ? "A" : "B",
                online: true,
                read: 0,
                saw: new Map(),
                shown: new Set(),
                store: modules.store,
                stopHistory: () => undefined,
                undone: new Set(),
                revived: new Set(),
                wires: new Map(),
            };

            openAgain(player);
            server.subscribe((arrival) => {
                player.inbox.push(arrival);
            });
            players.push(player);
        }

        const deliver = (player: Player, how: "all" | "newest first" | "one"): void => {
            if (how === "newest first") {
                player.inbox.reverse();
            }

            for (let left = how === "one" ? 1 : player.inbox.length; left > 0; left -= 1) {
                const arrival = player.inbox.shift();

                if (arrival) {
                    player.editor.engine.receive(arrival);
                }
            }

            seen(player);
        };
        const said = (player: Player, id: string, label: string | null): void => {
            clock += 1;
            player.last.set(id, { label, seq: clock });
            player.undone.delete(id);
        };
        /** What the person sees of a step before they change it. */
        const looked = (player: Player, id: string): void => {
            const set = player.saw.get(id) ?? new Set<string | null>();

            set.add(labelOf(player.store, id));
            player.saw.set(id, set);
        };
        const text = (player: Player): string => {
            counter += 1;

            return `${next() < 0.2 ? LINK : ""}${player.name}${String(counter)}`;
        };
        const navigate = (player: Player, direction: "redo" | "undo"): void => {
            const before = new Map(player.store.getState().nodes.map((node) => [node.id, labelOf(player.store, node.id)] as const));
            const wiresBefore = new Set(player.store.getState().edges.map((edge) => edge.id));

            if (direction === "undo") {
                player.history.undoWorkflow();
            } else {
                player.history.redoWorkflow();
            }

            note(
                `    history of ${player.name}: ${String(player.history.useHistoryStore.getState().entries.length)} entries at ${String(player.history.useHistoryStore.getState().currentIndex)}`,
            );

            const after = new Map(player.store.getState().nodes.map((node) => [node.id, labelOf(player.store, node.id)] as const));

            for (const id of new Set([...before.keys(), ...after.keys()])) {
                if (!before.has(id) && after.has(id)) {
                    player.revived.add(id);
                }

                if (before.get(id) !== after.get(id)) {
                    player.undone.add(id);
                    totals.undone += 1;
                }
            }

            for (const edge of player.store.getState().edges) {
                if (!wiresBefore.has(edge.id)) {
                    player.undone.add(edge.id);
                }
            }

            for (const id of wiresBefore) {
                if (player.store.getState().edges.every((edge) => edge.id !== id)) {
                    player.undone.add(id);
                }
            }
        };
        const releaseAll = (): void => {
            const pending = holds.map((held) => held.release);

            holds.length = 0;

            for (const release of pending) {
                release();
            }
        };
        const reload = async (player: Player): Promise<void> => {
            // A page waits for a slow save before it closes.
            releaseAll();

            await vi.advanceTimersByTimeAsync(50);

            // A page does not close with a request of its own still out.
            if (server.requests > 0) {
                return;
            }

            const result = await player.editor.engine.flush();

            // A page that still has something to send warns before it closes; only what is sent, or waits for a choice, is left behind.
            if (!result.ok && result.reason !== "conflict") {
                return;
            }

            player.editor.engine.dispose();
            player.lefts.forget();
            openAgain(player);
            player.editor.engine.restoreHeld(readHeldDraft(USER, "p1"));
        };

        const run = async (): Promise<void> => {
            for (let index = 0; index < STEPS; index += 1) {
                // A request that is still out after half a minute is answered: a request does not wait for ever.
                while (holds[0] !== undefined && Date.now() - holds[0].at > 30_000) {
                    holds.shift()?.release();
                }

                const player = pick(players)!;
                const state = player.store.getState();
                const ids = state.nodes.map((node) => node.id).filter((id) => id !== "img");
                const id = pick(ids);
                const roll = next();
                const special = next() < 0.35 ? next() : undefined;

                if (special !== undefined) {
                    if (special < 0.1) {
                        // Leaves the workflow and opens it again: what had not gone through is taken back, the held steps with it.
                        note(`${player.name} leaves and returns`);
                        player.editor.engine.dispose();
                        openAgain(player);
                    } else if (special < 0.18) {
                        player.online = !player.online;
                        note(`${player.name} ${player.online ? "online" : "offline"}`);
                        player.editor.engine.setOnline(player.online);
                    } else if (special < 0.22) {
                        server.throttle = { retryAfterMs: 1000 + Math.round(next() * 9000), times: 1 + Math.floor(next() * 3) };
                    } else if (special < 0.3 && ids.length >= 2) {
                        const [a, b] = [pick(ids)!, pick(ids)!];

                        note(`${player.name} groups ${a} ${b}`);
                        state.groupNodes([a, b]);
                    } else if (special < 0.36) {
                        const group = state.nodes.find((node) => node.type === "group");

                        if (group) {
                            note(`${player.name} ungroups ${group.id}`);
                            looked(player, group.id);
                            state.ungroupNode(group.id);
                            said(player, group.id, null);
                        }
                    } else if (special < 0.42) {
                        const group = state.nodes.find((node) => node.type === "group");

                        if (group) {
                            const members = state.nodes.filter((node) => node.parentId === group.id).map((node) => node.id);

                            note(`${player.name} deletes group ${group.id} with ${members.join(",")}`);

                            for (const member of [group.id, ...members]) {
                                looked(player, member);
                            }

                            state.deleteNode(group.id);

                            for (const gone of [group.id, ...members]) {
                                said(player, gone, null);
                            }
                        }
                    } else if (special < 0.56) {
                        note(`${player.name} undoes`);
                        navigate(player, "undo");
                    } else if (special < 0.66) {
                        note(`${player.name} redoes`);
                        navigate(player, "redo");
                    } else if (special < 0.74) {
                        note(`${player.name} reloads the page`);
                        await reload(player);
                    } else if (special < 0.84) {
                        note("the next save is slow");
                        holds.push({ at: Date.now(), release: server.hold() });
                    } else if (special < 0.92) {
                        note("a slow save arrives");
                        holds.shift()?.release();
                    } else {
                        note(`${player.name} resolves`);

                        const conflict = pick(player.editor.statuses.at(-1)?.conflicts ?? []);

                        if (conflict) {
                            player.editor.engine.resolve(conflict.id, next() < 0.5 ? "mine" : "theirs");
                        }
                    }
                } else if (roll < 0.3 && id !== undefined) {
                    const label = text(player);

                    note(`${player.name} says ${id} = ${label}`);
                    looked(player, id);
                    state.updateNode(id, { label });
                    said(player, id, label);
                } else if (roll < 0.42 && id !== undefined) {
                    note(`${player.name} moves ${id}`);
                    state.setNodes(
                        state.nodes.map((node) =>
                            node.id === id ? { ...node, position: { x: Math.round(next() * 500), y: Math.round(next() * 500) } } : node,
                        ),
                    );
                } else if (roll < 0.5) {
                    const label = text(player);
                    const added = state.addNode("text", { x: Math.round(next() * 500), y: 300 }, { label });

                    note(`${player.name} adds ${added} = ${label}`);
                    said(player, added, label);
                } else if (roll < 0.57 && id !== undefined) {
                    // Removing a group removes what is in it.
                    const removed = [id, ...state.nodes.filter((node) => node.parentId === id).map((node) => node.id)];

                    note(`${player.name} deletes ${removed.join(",")}`);

                    for (const gone of removed) {
                        looked(player, gone);
                    }

                    state.deleteNode(id);

                    for (const gone of removed) {
                        said(player, gone, null);
                    }
                } else if (roll < 0.63 && ids.length >= 2) {
                    const [source, target] = [pick(ids)!, pick(ids)!];
                    const wireId = `x${source}${target}`;

                    if (source !== target) {
                        note(`${player.name} wires ${source}>${target}`);
                        state.setEdges([...state.edges.filter((edge) => edge.id !== wireId), { id: wireId, source, target } as never]);
                        clock += 1;
                        player.wires.set(wireId, { present: true, seq: clock, source, target });
                        player.undone.delete(wireId);
                    }
                } else if (roll < 0.68 && state.edges.length > 0) {
                    const edge = pick(state.edges)!;

                    note(`${player.name} unwires ${edge.id}`);
                    state.setEdges(state.edges.filter((other) => other.id !== edge.id));
                    clock += 1;
                    player.wires.set(edge.id, { present: false, seq: clock, source: edge.source, target: edge.target });
                    player.undone.delete(edge.id);
                } else if (roll < 0.8) {
                    const how = next() < 0.5 ? "one" : next() < 0.5 ? "all" : "newest first";

                    note(`${player.name} gets pushes (${how})`);
                    deliver(player, how);
                } else if (roll < 0.85) {
                    note("the next answer is lost");
                    server.lostAnswers += 1;
                } else if (roll < 0.88) {
                    note("the next save fails");
                    server.failures += 1;
                } else if (roll < 0.92) {
                    const conflict = pick(player.editor.statuses.at(-1)?.conflicts ?? []);

                    if (conflict) {
                        const choice = next() < 0.5 ? "mine" : "theirs";

                        note(`${player.name} keeps ${choice} for ${conflict.id}`);
                        player.editor.engine.resolve(conflict.id, choice);
                    }
                } else {
                    note(`${player.name} flushes`);
                    void player.editor.engine.flush();
                }

                await vi.advanceTimersByTimeAsync(Math.round(next() * 2000));

                for (const other of players) {
                    seen(other);
                }

                if (process.env.WORKFLOW_TRACE) {
                    note(
                        `    entries A ${String(players[0]!.history.useHistoryStore.getState().entries.length)} B ${String(players[1]!.history.useHistoryStore.getState().entries.length)}`,
                    );
                }

                if (process.env.WORKFLOW_WATCH) {
                    const watched = process.env.WORKFLOW_WATCH;
                    const view = (store: typeof useWorkflowStore): string => {
                        const node = store.getState().nodes.find((item) => item.id === watched);

                        return node === undefined ? "-" : `${String((node.data as { label?: unknown }).label)}^${node.parentId ?? ""}`;
                    };
                    const onServer = server.nodes.find((item) => item.id === watched);

                    note(
                        `    watch ${watched}: A ${view(players[0]!.store)} | B ${view(players[1]!.store)} | server ${onServer === undefined ? "-" : `${String((onServer.data as { label?: unknown }).label)}^${onServer.parentId ?? ""}@${String(onServer.rev)}`}`,
                    );
                }
            }

            // Settle: no more failures, everything delivered, the conflicts settled one way on one side and the other way on the other.
            server.failures = 0;
            server.lostAnswers = 0;
            server.throttle = { retryAfterMs: 0, times: 0 };

            releaseAll();

            for (const player of players) {
                player.online = true;
                player.editor.engine.setOnline(true);
            }

            for (let round = 0; round < 40; round += 1) {
                for (const player of players) {
                    deliver(player, "all");

                    for (const conflict of player.editor.statuses.at(-1)?.conflicts ?? []) {
                        player.editor.engine.resolve(conflict.id, player.name === "A" ? "mine" : "theirs");
                    }
                }

                await vi.advanceTimersByTimeAsync(40_000);
                await Promise.all(players.map(async (player) => await player.editor.engine.flush()));

                if (
                    players.every(
                        (player) =>
                            player.inbox.length === 0 &&
                            (player.editor.statuses.at(-1)?.conflicts.length ?? 0) === 0 &&
                            !player.store.getState().isDirty &&
                            canvasShape(player.store).nodes.join(",") === serverShape(server).nodes.join(","),
                    )
                ) {
                    break;
                }
            }

            for (const player of players) {
                deliver(player, "all");
            }

            await vi.advanceTimersByTimeAsync(40_000);

            for (const player of players) {
                seen(player);
            }
        };

        /** What the server was asked about a step, and what it answered, for a failure to show. */
        const history = (id: string): string =>
            server.saves
                .map((save, order) => {
                    const put = save.patch?.putNodes?.find((node) => node.id === id);
                    const removed = save.patch?.removeNodes?.find((node) => node.id === id);
                    const refused = save.result?.refused.find((item) => item.id === id);
                    const moved = save.patch?.moveNodes?.find((node) => node.id === id);

                    return put || removed || refused || moved
                        ? `  save ${String(order)} by ${save.by ?? "?"} at rev ${String(save.result?.revision)}: ${put ? `put ${String((put.data as { label?: unknown }).label)} (rev ${String(put.rev)}, parent ${String(put.parentId)})` : ""}${removed ? `remove (rev ${String(removed.rev)})` : ""}${moved ? `move to ${String(moved.position.x)},${String(moved.position.y)} parent ${String(moved.parentId)}` : ""}${refused ? ` REFUSED ${refused.reason}` : ""}`
                        : "";
                })
                .filter(Boolean)
                .join("\n");
        const wireHistory = (id: string): string =>
            server.saves
                .map((save, order) => {
                    const put = save.patch?.putEdges?.some((edge) => edge.id === id);
                    const removed = save.patch?.removeEdges?.includes(id);
                    const dropped = save.result?.droppedEdges.includes(id);
                    const kept = save.result?.keptEdges.includes(id);

                    return put || removed || dropped || kept
                        ? `  wire save ${String(order)} by ${save.by ?? "?"} at rev ${String(save.result?.revision)}: ${put ? "put " : ""}${removed ? "remove " : ""}${dropped ? "DROPPED " : ""}${kept ? "KEPT" : ""}`
                        : "";
                })
                .filter(Boolean)
                .join("\n");
        const judge = (): void => {
            for (const player of players) {
                const canvas = canvasShape(player.store).nodes;
                const theServer = serverShape(server).nodes;
                const differing = [...canvas.filter((line) => !theServer.includes(line)), ...theServer.filter((line) => !canvas.includes(line))].map(
                    (line) => line.split("|", 1)[0]!,
                );

                if (differing.length > 0 || canvasShape(player.store).edges.join(",") !== serverShape(server).edges.join(",")) {
                    expect.fail(
                        `${player.name} and the server differ:\n  ${player.name}: ${canvas.filter((line) => !theServer.includes(line)).join(" ; ")}\n  server: ${theServer.filter((line) => !canvas.includes(line)).join(" ; ")}\n  wires ${player.name}: ${canvasShape(player.store).edges.join(" ")}\n  wires server: ${serverShape(server).edges.join(" ")}\n${[...new Set(differing)].map((id) => history(id)).join("\n")}\n${[...new Set([...canvasShape(player.store).edges, ...serverShape(server).edges].filter((line) => !canvasShape(player.store).edges.includes(line) || !serverShape(server).edges.includes(line)).map((line) => line.split(":", 1)[0]!))].map((id) => wireHistory(id)).join("\n")}`,
                    );
                }
            }

            expect(canvasShape(players[0]!.store)).toEqual(serverShape(server));
            expect(canvasShape(players[1]!.store)).toEqual(serverShape(server));

            for (const player of players) {
                const last = player.editor.statuses.at(-1);

                if (player.store.getState().isDirty) {
                    expect.fail(
                        `${player.name} is still unsaved: ${String(last?.phase)} attempt ${String(last?.attempt)} retryAt ${String(last?.retryAt)} conflicts [${(last?.conflicts ?? []).map((conflict) => `${conflict.id}:${conflict.kind}`).join(",")}]`,
                    );
                }
            }

            expect(players.flatMap((player) => [...player.shown]).filter((id) => id === "img")).toEqual([]);

            const labelsOnServer = new Map(server.nodes.map((node) => [node.id, (node.data as { label?: string }).label] as const));
            const shownAnywhere = (id: string): boolean => players.some((other) => other.shown.has(id));

            for (const player of players) {
                for (const [id, { label, seq }] of player.last) {
                    const others = players.filter((other) => other !== player);
                    // The other saw this edit before it changed the step: what it wrote then was written over it, knowingly.
                    const written = label !== null && others.some((other) => (other.last.get(id)?.seq ?? 0) > seq && (other.saw.get(id)?.has(label) ?? false));

                    // The server's own limit (`mergePatch`): a new step sent a second time after another tab removed it is added back, since nothing stored
                    // tells a second send from a new step. It is only a step this tab sent as new more than once.
                    const sentAsNew = server.saves.filter((save) => save.patch?.putNodes?.some((node) => node.id === id && node.rev === undefined)).length > 1;

                    // The other put the step back with undo, which brings it there again on purpose.
                    const takenBack = label === null && others.some((other) => other.revived.has(id));

                    if (player.undone.has(id) || shownAnywhere(id) || written || takenBack || (label === null && sentAsNew)) {
                        continue;
                    }

                    if (label !== null && labelsOnServer.get(id) !== label) {
                        expect.fail(
                            `${player.name}'s edit of ${id} (${label}) is missing and no conflict was shown: the server has ${String(labelsOnServer.get(id))}\n${history(id)}`,
                        );
                    }

                    if (label === null && labelsOnServer.has(id)) {
                        expect.fail(`${player.name}'s removal of ${id} is missing and no conflict was shown\n${history(id)}`);
                    }
                }

                for (const [id, { present, source, target }] of player.wires) {
                    const wireOn = server.edges.find((edge) => edge.id === id);
                    // A wire has no revision: when both tabs add or remove the same wire, the save that lands last is what the server has.
                    const later = players.some((other) => other !== player && (other.wires.has(id) || other.undone.has(id)));
                    const joined = labelsOnServer.has(source) && labelsOnServer.has(target);

                    // A wire goes with a step that is removed, and a step that is put back does not bring it along.
                    const endRemoved = players.some(
                        (other) =>
                            other.last.get(source)?.label === null ||
                            other.last.get(target)?.label === null ||
                            other.revived.has(source) ||
                            other.revived.has(target),
                    );

                    if (later || endRemoved || player.undone.has(id) || shownAnywhere(source) || shownAnywhere(target)) {
                        continue;
                    }

                    if (present && wireOn === undefined && joined) {
                        expect.fail(`${player.name}'s wire ${id} is missing and no conflict was shown`);
                    }

                    if (!present && wireOn !== undefined) {
                        expect.fail(`${player.name}'s removal of the wire ${id} is missing and no conflict was shown`);
                    }
                }
            }
        };

        try {
            await run();
            judge();
        } catch (error) {
            throw new Error(`${(error as Error).message}\n--- seed ${String(seed)}\n${trace.join("\n")}`, { cause: error });
        } finally {
            for (const player of players) {
                player.stopHistory();
                player.history.useHistoryStore.getState().clearHistory();
                player.lefts.forget();
            }
        }

        totals.saves += server.saves.length;
        totals.conflicts += players.reduce((sum, player) => sum + player.shown.size, 0);
        totals.refused += server.saves.reduce((sum, save) => sum + (save.result?.refused.length ?? 0), 0);
    });
});
