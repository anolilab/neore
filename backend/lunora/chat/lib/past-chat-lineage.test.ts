import { describe, expect, it } from "vitest";

import { createLineageJudge, type LineageGraph, type LineageRow, PAST_CHAT_LINEAGE_DEPTH } from "./past-chat-lineage";

/** A small deterministic generator (mulberry32), so a failing case is the same on every run. */
const random = (seed: number) => {
    let state = seed >>> 0;

    return (): number => {
        state = (state + 0x6d_2b_79_f5) >>> 0;

        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);

        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);

        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    };
};

/** How often each kind of chat is drawn: a chat a person types into, an excluded one, an imported one; the rest are copies. */
const KINDS: ReadonlyArray<[Chat["kind"], number]> = [
    ["typed", 0.15],
    ["excluded", 0.22],
    ["imported", 0.28],
];

type Chat = { kind: "excluded" | "imported" | "typed" | "untagged"; listable: boolean; parents: number[] };

interface Case {
    budget: number;
    chats: Chat[];
    rows: LineageRow[];
    taken: Set<string>;
    wanted: number;
}

/**
 * A search's chats and matching rows: chats a person types into, excluded and imported ones, and untagged copies whose links
 * reach back to earlier chats, some trashed, some in chains deeper than the walk follows; rows that share words, in any order.
 */
const caseOf = (seed: number): Case => {
    const next = random(seed);
    const pick = (count: number): number => Math.floor(next() * count);
    const chats: Chat[] = [];
    const count = 2 + pick(16);

    for (let index = 0; index < count; index += 1) {
        const roll = next();
        const kind = KINDS.find(([, below]) => roll < below)?.[0] ?? "untagged";
        // Mostly a chain to the chat just before, so some chains run past the depth cap; sometimes a link to any earlier one.
        // Copy links to two or three chats too, so a chat may be proved through one parent while another is cut short.
        const extra = next() < 0.35 ? 1 + pick(2) : 0;
        const parents = kind === "untagged" && index > 0 ? [next() < 0.7 ? index - 1 : pick(index), ...Array.from({ length: extra }, () => pick(index))] : [];

        chats.push({ kind, listable: next() > 0.1, parents });
    }

    const keys = 1 + pick(10);
    const rows = Array.from({ length: 1 + pick(14) }, () => {
        return { key: `k${String(pick(keys))}`, threadId: `t${String(pick(count))}` };
    });

    return {
        budget: 1 + pick(12),
        chats,
        rows,
        taken: new Set(next() < 0.3 ? [`k${String(pick(keys))}`] : []),
        wanted: 1 + pick(8),
    };
};

const graphOf = (chats: ReadonlyArray<Chat>): LineageGraph => {
    const chatOf = (threadId: string): Chat => chats[Number(threadId.slice(1))]!;

    return {
        judgedWithoutLinks: (threadId) => {
            const { kind } = chatOf(threadId);

            if (kind === "typed") {
                return "yes";
            }

            return kind === "untagged" ? undefined : "no";
        },
        readParents: async (threadId) => {
            const listable = chatOf(threadId).parents.filter((parent) => chats[parent]!.listable);

            return listable.map((parent) => `t${String(parent)}`);
        },
    };
};

/**
 * What the search should list, from the whole graph at once: each chat's distance to a source, then the first rows in order.
 * With `read`, from only the chats whose links were read: any other untagged chat counts as no source.
 */
const oracle = ({ chats, rows, taken, wanted }: Case, read?: ReadonlySet<string>): number[] => {
    const distances = new Map<number, number>();
    const distance = (index: number): number => {
        const known = distances.get(index);

        if (known !== undefined) {
            return known;
        }

        const chat = chats[index]!;
        let found = Infinity;

        if (chat.kind === "typed") {
            found = 0;
        } else if (chat.kind === "untagged" && (read === undefined || read.has(`t${String(index)}`))) {
            found = 1 + Math.min(Infinity, ...chat.parents.filter((parent) => chats[parent]!.listable).map((parent) => distance(parent)));
        }

        distances.set(index, found);

        return found;
    };
    const keys = new Set(taken);
    const chosen: number[] = [];

    for (const [index, row] of rows.entries()) {
        if (chosen.length >= wanted) {
            break;
        }

        if (!keys.has(row.key) && distance(Number(row.threadId.slice(1))) <= PAST_CHAT_LINEAGE_DEPTH) {
            keys.add(row.key);
            chosen.push(index);
        }
    }

    return chosen;
};

describe("createLineageJudge", () => {
    // Two windows, as a search widens: the second sees the first window's rows and more, with what the first learned.
    const search = async (sample: Case, budget: number) => {
        const judge = createLineageJudge(graphOf(sample.chats), budget);
        const first = await judge.select(sample.rows.slice(0, Math.ceil(sample.rows.length / 2)), sample.taken, sample.wanted);
        const second = await judge.select(sample.rows, sample.taken, sample.wanted);

        return { first, reads: judge.reads(), second };
    };

    it("lists what the whole graph says, and lists the same with a budget whenever the search fits in it", async () => {
        let fitted = 0;

        for (let seed = 1; seed <= 400; seed += 1) {
            const sample = caseOf(seed);
            const unlimited = await search(sample, Infinity);
            const limited = await search(sample, sample.budget);

            expect(unlimited.second, `seed ${String(seed)}`).toStrictEqual(oracle(sample));
            expect(limited.reads, `seed ${String(seed)}`).toBeLessThanOrEqual(sample.budget);

            if (unlimited.reads <= sample.budget) {
                fitted += 1;
                expect(limited, `seed ${String(seed)}`).toStrictEqual(unlimited);
            }
        }

        // Enough of the cases fit for the check to mean something.
        expect(fitted).toBeGreaterThan(100);
    });

    it("lists, whatever the budget, every chat that the links it read prove a source", async () => {
        for (let seed = 1; seed <= 1500; seed += 1) {
            const sample = caseOf(seed);
            const read = new Set<string>();
            const graph = graphOf(sample.chats);
            const judge = createLineageJudge(
                {
                    ...graph,
                    readParents: async (threadId) => {
                        read.add(threadId);

                        return await graph.readParents(threadId);
                    },
                },
                sample.budget,
            );
            const chosen = await judge.select(sample.rows, sample.taken, sample.wanted);

            expect(chosen, `seed ${String(seed)}`).toStrictEqual(oracle(sample, read));
        }
    });

    it("proves a chat through a parent whose chain is already read when another parent's read is refused", async () => {
        // A copies both U and B; B copies C, which E's walk read first; C copies T, a typed chat. The budget runs out on U.
        const chats: Record<string, { parents: string[]; typed?: true }> = {
            A: { parents: ["B", "U"] },
            B: { parents: ["C"] },
            C: { parents: ["T"] },
            E: { parents: ["C"] },
            T: { parents: [], typed: true },
            U: { parents: ["V"] },
            V: { parents: [] },
        };
        const judge = createLineageJudge(
            {
                judgedWithoutLinks: (threadId) => (chats[threadId]?.typed ? "yes" : undefined),
                readParents: async (threadId) => chats[threadId]!.parents,
            },
            4,
        );

        await expect(
            judge.select(
                [
                    { key: "e", threadId: "E" },
                    { key: "a", threadId: "A" },
                ],
                new Set(),
                5,
            ),
        ).resolves.toStrictEqual([0, 1]);
        expect(judge.reads()).toBe(4);
    });

    it("reads each chat's links at most once, however many rows and windows reach it", async () => {
        for (let seed = 1; seed <= 200; seed += 1) {
            const sample = caseOf(seed);
            const read: string[] = [];
            const graph = graphOf(sample.chats);
            const judge = createLineageJudge(
                {
                    ...graph,
                    readParents: async (threadId) => {
                        read.push(threadId);

                        return await graph.readParents(threadId);
                    },
                },
                Infinity,
            );

            await judge.select(sample.rows, sample.taken, sample.wanted);
            await judge.select(sample.rows, sample.taken, sample.wanted);

            expect(new Set(read).size, `seed ${String(seed)}`).toBe(read.length);
        }
    });
});
