import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AcpView, AcpWorktree } from "./types";
import type { Inspection, RemovalState, RemoveResult } from "./worktree";
import { createWorktree, WorktreeRefused } from "./worktree";
import { worktreeKey, WorktreeLocks } from "./worktree-locks";
import type { Removal } from "./worktree-registry";
import type { WaitingReport } from "./worktree-reports";
import { SAVE_PHRASES, WorktreeSaveRefused } from "./worktree-save";
import type { Answer } from "./worktree-sweep";
import { decide, WorktreeSweep } from "./worktree-sweep";

const DAY = 24 * 60 * 60 * 1000;

afterEach(() => {
    vi.useRealTimers();
});

/** Lets everything that is ready to run run, so a step that is held back has had its chance: no time passes. */
const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
        setImmediate(resolve);
    });
};
const NOW = Date.UTC(2026, 11, 20);
const ENDPOINT = new URL("https://backend.test/hosts/worktree-state");
const LOCATION_VARIABLES = new Set([
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_WORK_TREE",
]);

const entry = (id: string, overrides: Partial<AcpWorktree> = {}): AcpWorktree => {
    return {
        branch: `neore/${id}`,
        containerDev: "1",
        containerIno: "2",
        createdAt: 1,
        folderId: "f1",
        id,
        path: `/code/repo.neore-worktrees/${id}`,
        threadId: `t-${id}`,
        ...overrides,
    };
};

/** A registry held in memory, as the core keeps it, with the view it answers. */
const makeCore = (worktrees: AcpWorktree[]) => {
    const registry = [...worktrees];
    const consents: AcpView["consents"] = [
        { agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: "/code/repo" },
        { agentKey: "claude", folderId: "f2", folderLabel: "other", folderPath: "/code/other" },
    ];
    const view = (): AcpView => {
        return {
            agents: [],
            consents: [...consents],
            envNames: [],
            folderFeatures: { f1: { worktrees: true } },
            worktrees: [...registry],
        };
    };

    return {
        acpView: () => JSON.stringify(view()),
        acpWorktreeRemoving: vi.fn((folderId: string, id: string, isRemoving: boolean) => {
            const known = registry.find((worktree) => worktree.folderId === folderId && worktree.id === id);

            if (known !== undefined) {
                known.removing = isRemoving;
            }

            return known !== undefined;
        }),
        acpWorktreeUnregister: vi.fn((folderId: string, id: string) => {
            const at = registry.findIndex((candidate) => candidate.folderId === folderId && candidate.id === id);

            if (at !== -1) {
                registry.splice(at, 1);
            }

            return at !== -1;
        }),
        consents,
        registry,
        signWorktreeState: vi.fn((payload: string) => `signed:${payload.length}`),
    };
};

const keepsOf = (initial: string[] = []) => {
    const kept = new Set(initial);

    return {
        add: vi.fn(async (folderId: string, id: string) => {
            kept.add(worktreeKey(folderId, id));
        }),
        has: vi.fn(async (folderId: string, id: string) => kept.has(worktreeKey(folderId, id))),
        kept,
        prune: vi.fn(async (registered: ReadonlySet<string>) => {
            for (const key of kept) {
                if (!registered.has(key)) {
                    kept.delete(key);
                }
            }
        }),
    };
};

/** The reports that wait, without the file. */
const reportsIn = (kept: WaitingReport[] = []) => {
    return {
        add: async (report: WaitingReport) => {
            kept.push(report);
        },
        drop: async ({ at, id }: Pick<WaitingReport, "at" | "id">) => {
            kept.splice(
                kept.findIndex((report) => report.id === id && report.at === at),
                1,
            );
        },
        kept,
        waiting: async () => [...kept],
    };
};

/** A backend that answers each asked id from `states`, and records what it was sent. */
const makeBackend = (states: Record<string, Answer | "omit">) => {
    const sent: { body: Record<string, unknown>; init: RequestInit; url: string }[] = [];
    const fetcher = vi.fn(async (input: URL | string, init?: RequestInit) => {
        const { payload } = JSON.parse(init?.body as string) as { payload: string };
        const body = JSON.parse(payload) as Record<string, unknown>;

        sent.push({ body, init: init as RequestInit, url: String(input) });

        if (Array.isArray(body.outcomes)) {
            return Response.json({ recorded: true });
        }

        const ids = body.ids as string[];

        return Response.json({
            answers: ids.flatMap((id) => (states[id] === "omit" ? [] : [{ id, ...(states[id] ?? { state: "unknown" }) }])),
        });
    });

    return {
        asked: () => sent.filter((call) => Array.isArray(call.body.ids)),
        fetcher: fetcher as unknown as typeof fetch,
        reports: () => sent.filter((call) => Array.isArray(call.body.outcomes)),
        sent,
    };
};

const unsaved = (overrides: Partial<Extract<Inspection, { status: "unsaved" }>> = {}): Inspection => {
    return { deleted: 0, hidden: 0, ignoredBytes: 0, ignoredFiles: 0, inProgress: false, repositories: 0, status: "unsaved", tracked: 0, unreachable: false, untracked: 0, ...overrides };
};

interface Rig {
    backend: ReturnType<typeof makeBackend>;
    core: ReturnType<typeof makeCore>;
    inUse: ReturnType<typeof vi.fn>;
    keeps: ReturnType<typeof keepsOf>;
    locks: WorktreeLocks;
    remove: ReturnType<typeof vi.fn>;
    reports: ReturnType<typeof reportsIn>;
    sweep: WorktreeSweep;
}

const rig = (
    worktrees: AcpWorktree[],
    states: Record<string, Answer | "omit">,
    extra: {
        deviceId?: string | null;
        forgetCheckpoints?: (worktree: AcpWorktree) => Promise<void>;
        hasNoCommitOfItsOwn?: () => Promise<boolean>;
        holdsNothingElse?: () => Promise<boolean>;
        inspect?: () => Promise<Inspection>;
        isTaken?: () => boolean;
        keeps?: string[];
        now?: () => number;
        onChange?: () => void;
        remove?: ReturnType<typeof vi.fn>;
        reports?: WaitingReport[];
        save?: (request: unknown) => Promise<void>;
        settle?: () => Promise<RemovalState>;
    } = {},
): Rig => {
    const core = makeCore(worktrees);
    const backend = makeBackend(states);
    const keeps = keepsOf(extra.keeps);
    const locks = new WorktreeLocks();
    const reports = reportsIn(extra.reports);
    const inUse = vi.fn((_worktree: AcpWorktree) => false);
    const remove =
        extra.remove ??
        vi.fn(async () => {
            return { status: "removed" as const };
        });
    const sweep = new WorktreeSweep({
        core: () => core,
        deviceId: () => (extra.deviceId === null ? undefined : (extra.deviceId ?? "dev1")),
        endpoint: ENDPOINT,
        fetch: backend.fetcher,
        inUse,
        keeps,
        locks,
        now: extra.now ?? (() => NOW),
        ...(extra.forgetCheckpoints !== undefined && { forgetCheckpoints: extra.forgetCheckpoints }),
        ...(extra.hasNoCommitOfItsOwn !== undefined && { hasNoCommitOfItsOwn: extra.hasNoCommitOfItsOwn }),
        ...(extra.onChange !== undefined && { onChange: extra.onChange }),
        ...(extra.holdsNothingElse !== undefined && { holdsNothingElse: extra.holdsNothingElse }),
        ...(extra.isTaken !== undefined && { isTaken: extra.isTaken }),
        remove: remove as never,
        ...(extra.inspect !== undefined && { inspect: extra.inspect as never }),
        ...(extra.save !== undefined && { save: extra.save as never }),
        reports,
        ...(extra.settle !== undefined && { settle: extra.settle }),
    });

    return { backend, core, inUse, keeps, locks, remove, reports, sweep };
};

describe("what an answer allows", () => {
    it.each([
        [{ state: "active" as const }, "live"],
        [{ state: "unknown" as const }, "unlinked"],
        [{ since: NOW - 8 * DAY, state: "archived" as const }, "remove"],
        [{ since: NOW - 7 * DAY, state: "deleted" as const }, "remove"],
        [{ since: NOW - 7 * DAY + 1, state: "archived" as const }, "wait"],
        [{ state: "archived" as const }, "wait"],
        [{ since: NOW + DAY, state: "deleted" as const }, "wait"],
        [{ since: NaN, state: "archived" as const }, "wait"],
    ])("%j is %s", (answer, decision) => {
        expect(decide(answer, NOW)).toBe(decision);
    });
});

describe("the cleanup of worktrees whose chat is gone", () => {
    it("asks with a request signed for the worktree_state domain, naming ids only, with the real time even when the cleanup's clock is ahead", async () => {
        const real = Date.UTC(2026, 11, 1, 12, 0, 0);
        const ahead = real + 100 * DAY;

        vi.useFakeTimers({ now: real, toFake: ["Date"] });
        const { backend, core, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { state: "active" } }, { now: () => ahead });

        await sweep.run();

        const [call] = backend.asked();
        const [signed] = core.signWorktreeState.mock.calls;

        expect(call?.url).toBe(ENDPOINT.href);
        expect(call?.init.redirect).toBe("error");
        expect(call?.body).toMatchObject({ deviceId: "dev1", ids: ["0a1b2c3d"], kind: "worktree_state", v: 1 });
        expect(Object.keys(call?.body ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual(["deviceId", "ids", "issuedAt", "kind", "v"]);
        // The signed time is the machine's, not the cleanup's: the backend refuses anything outside its window.
        expect(call?.body.issuedAt).toBe(real);
        // What the core is asked to sign is exactly what is sent.
        expect(JSON.parse(signed?.[0] ?? "{}")).toEqual(call?.body);
    });

    it("removes a worktree whose chat was archived eight days ago, and tells the backend; leaves one archived six days ago", async () => {
        const { backend, core, remove, sweep } = rig([entry("0a1b2c3d"), entry("ffeeddcc")], {
            "0a1b2c3d": { since: NOW - 8 * DAY, state: "archived" },
            ffeeddcc: { since: NOW - 6 * DAY, state: "archived" },
        });

        await sweep.run();

        expect(remove).toHaveBeenCalledOnce();
        expect(remove).toHaveBeenCalledWith({ container: { dev: "1", ino: "2" }, folderPath: "/code/repo", id: "0a1b2c3d", onBegin: expect.any(Function) });
        expect(core.acpWorktreeUnregister).toHaveBeenCalledWith("f1", "0a1b2c3d");
        expect(core.registry.map((candidate) => candidate.id)).toEqual(["ffeeddcc"]);
        expect(backend.reports().map((call) => call.body.outcomes)).toEqual([[{ id: "0a1b2c3d", state: "removed" }]]);
    });

    it.each(["removed", "missing"] as const)("deletes the checkpoints of a worktree that is %s, inside its lock, and tells the backend even when that fails", async (status) => {
        const forgetCheckpoints = vi.fn(async () => {
            throw new Error("busy");
        });
        const made = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: NOW - 8 * DAY, state: "archived" } }, {
            forgetCheckpoints: async (worktree) => {
                expect(made.locks.isHeld(worktreeKey("f1", worktree.id))).toBe(true);
                await forgetCheckpoints();
            },
            remove: vi.fn(async () => {
                return { status };
            }),
        });

        await made.sweep.run();

        expect(forgetCheckpoints).toHaveBeenCalledOnce();
        expect(made.backend.reports()).toHaveLength(1);
    });

    it("moves with the cleanup's own clock: the same answer removes when the clock is eight days ahead", async () => {
        let now = NOW;
        const { remove, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: NOW - DAY, state: "archived" } }, { now: () => now });

        await sweep.run();
        expect(remove).not.toHaveBeenCalled();

        now = NOW + 8 * DAY;
        await sweep.run();
        expect(remove).toHaveBeenCalledOnce();

        // An `asOf` for one pass only, as the development build's "run as of" gives.
        const second = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: NOW - DAY, state: "archived" } });

        await second.sweep.run({ asOf: NOW + 8 * DAY });
        expect(second.remove).toHaveBeenCalledOnce();
    });

    it("never removes on active, unknown, an answer that leaves the id out, or a time that is missing", async () => {
        const { remove, sweep } = rig([entry("aaaaaaaa"), entry("bbbbbbbb"), entry("cccccccc"), entry("dddddddd")], {
            aaaaaaaa: { state: "active" },
            bbbbbbbb: { state: "unknown" },
            cccccccc: "omit",
            dddddddd: { state: "deleted" },
        });

        await sweep.run();

        expect(remove).not.toHaveBeenCalled();
        // Only a worktree the backend says it cannot link is listed for the person.
        expect(sweep.view()).toEqual({ kept: [], unlinked: [{ branch: "neore/bbbbbbbb", folderId: "f1", id: "bbbbbbbb" }] });
    });

    it.each([
        ["a refusal", async () => new Response("{}", { status: 403 })],
        ["a rate limit", async () => new Response("{}", { status: 429 })],
        ["a redirect", async () => new Response(null, { headers: { location: "https://elsewhere.test" }, status: 302 })],
        ["a body that is not JSON", async () => new Response("<html>", { status: 200 })],
        ["a body of another shape", async () => Response.json({ answers: "archived" })],
        ["an answer for ids that were not asked", async () => Response.json({ answers: [{ id: "99999999", since: 1, state: "deleted" }] })],
        ["a state that is not one", async () => Response.json({ answers: [{ id: "0a1b2c3d", since: 1, state: "gone" }] })],
        ["a time that is not a number", async () => Response.json({ answers: [{ id: "0a1b2c3d", since: "1", state: "deleted" }] })],
        [
            "a network failure",
            async () => {
                throw new Error("offline");
            },
        ],
    ])("removes nothing on %s", async (_name, answer) => {
        const { core, remove } = rig([entry("0a1b2c3d")], {});
        const failing = new WorktreeSweep({
            core: () => core,
            deviceId: () => "dev1",
            endpoint: ENDPOINT,
            fetch: vi.fn(answer) as never,
            inUse: () => false,
            keeps: keepsOf(),
            locks: new WorktreeLocks(),
            now: () => NOW + 100 * DAY,
            remove: remove as never,
            reports: reportsIn(),
        });

        await failing.run();

        expect(remove).not.toHaveBeenCalled();
        expect(core.registry).toHaveLength(1);
    });

    it("asks nothing and removes nothing while the computer is not paired", async () => {
        const { backend, remove, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "deleted" } }, { deviceId: null });

        await sweep.run();

        expect(backend.sent).toHaveLength(0);
        expect(remove).not.toHaveBeenCalled();
    });

    it("asks fifty ids at a time", async () => {
        const many = Array.from({ length: 120 }, (_unused, index) => entry(index.toString(16).padStart(8, "0"), { folderId: index % 2 === 0 ? "f1" : "f2" }));
        const { backend, sweep } = rig(many, {});

        await sweep.run();

        expect(backend.asked().map((call) => (call.body.ids as string[]).length)).toEqual([50, 50, 20]);
    });

    it("never removes a worktree the person chose to keep, and does not list it", async () => {
        const { remove, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "deleted" } }, { keeps: [worktreeKey("f1", "0a1b2c3d")] });

        await sweep.run();

        expect(remove).not.toHaveBeenCalled();
        expect(sweep.view().kept).toEqual([]);
    });

    it("leaves the worktrees of a folder alone while no agent is approved for it, and keeps the person's keep", async () => {
        const { backend, keeps, remove, sweep } = rig(
            [entry("0a1b2c3d", { folderId: "f3" }), entry("ffeeddcc", { folderId: "f3" })],
            { "0a1b2c3d": { since: 0, state: "deleted" } },
            { keeps: [worktreeKey("f3", "ffeeddcc")] },
        );

        await sweep.run();

        expect(backend.sent).toHaveLength(0);
        expect(remove).not.toHaveBeenCalled();
        expect(sweep.view()).toEqual({ kept: [], unlinked: [] });
        expect(keeps.kept).toEqual(new Set([worktreeKey("f3", "ffeeddcc")]));
    });

    it("lists only worktrees of approved folders, also after a pass that began before the approval went, and lists them again once it is back", async () => {
        const { backend, core, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { state: "unknown" } });
        const pass = sweep.run();
        const withdrawn = [...core.consents];

        core.consents.length = 0;

        await pass;

        // The pass asked and has its answer: it still worked with the approvals it had read.
        expect(backend.asked()).toHaveLength(1);
        expect(sweep.view()).toEqual({ kept: [], unlinked: [] });

        // A pass meanwhile does not lose the row.
        await sweep.run();
        core.consents.push(...withdrawn);

        expect(sweep.view().unlinked).toEqual([{ branch: "neore/0a1b2c3d", folderId: "f1", id: "0a1b2c3d" }]);
        expect(backend.asked()).toHaveLength(1);
    });

    it("forgets a keep once the worktree is no longer registered", async () => {
        const { core, keeps, sweep } = rig([], {}, { keeps: [worktreeKey("f1", "0a1b2c3d")] });

        await sweep.run();

        expect(keeps.prune).toHaveBeenCalledWith(new Set(core.registry.map((candidate) => worktreeKey(candidate.folderId, candidate.id))));
        expect(keeps.kept.size).toBe(0);
    });

    describe("while something works in the worktree", () => {
        it("does not remove it, asks again at the next pass, and removes it once nothing does", async () => {
            const { inUse, remove, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "archived" } });

            inUse.mockReturnValue(true);
            await sweep.run();
            expect(remove).not.toHaveBeenCalled();
            expect(sweep.view().kept).toEqual([]);

            inUse.mockReturnValue(false);
            await sweep.run();
            expect(remove).toHaveBeenCalledOnce();
        });

        it("judges it inside the worktree's lock: a start that holds the lock and registers its session is seen, and the removal does not run", async () => {
            const { inUse, locks, remove, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "archived" } });
            let sessions = false;
            let release!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });

            inUse.mockImplementation(() => sessions);

            const start = locks.run(worktreeKey("f1", "0a1b2c3d"), async () => {
                await gate;
                sessions = true;
            });
            const pass = sweep.run();

            await flush();
            expect(remove).not.toHaveBeenCalled();

            release();
            await Promise.all([start, pass]);

            expect(remove).not.toHaveBeenCalled();
            expect(inUse).toHaveBeenCalled();
        });
    });

    describe("a Keep that comes while the removal waits for the worktree's lock", () => {
        const gated = () => {
            let release!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });

            return { gate, release };
        };

        it("is seen inside the lock: nothing is removed", async () => {
            const { keeps, locks, remove, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "archived" } });
            const { gate, release } = gated();
            // Holds the lock: the pass has passed its first look at the keeps and waits behind it.
            const holder = locks.run(worktreeKey("f1", "0a1b2c3d"), async () => await gate);
            const pass = sweep.run();

            await flush();
            await keeps.add("f1", "0a1b2c3d");
            release();
            await Promise.all([holder, pass]);

            expect(remove).not.toHaveBeenCalled();
        });

        it("waits for a removal that holds the lock, and is refused when it has taken the folder", async () => {
            const { core, keeps, locks, sweep } = rig([entry("0a1b2c3d")], {});
            const { gate, release } = gated();
            const holder = locks.run(worktreeKey("f1", "0a1b2c3d"), async () => await gate);
            const keeping = sweep.keep("f1", "0a1b2c3d");
            const refused = expect(keeping).rejects.toThrow("not registered");

            await flush();
            expect(keeps.add).not.toHaveBeenCalled();

            core.registry.length = 0;
            release();
            await holder;
            await refused;
            expect(keeps.add).not.toHaveBeenCalled();
        });

        it("is refused once the folder is gone, instead of reporting a success", async () => {
            const { sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "archived" } });

            await sweep.run();

            await expect(sweep.keep("f1", "0a1b2c3d")).rejects.toThrow("not registered");
        });

        it("is not recorded for a worktree that is not registered", async () => {
            const { keeps, sweep } = rig([], {});

            await expect(sweep.keep("f1", "0a1b2c3d")).rejects.toThrow("That worktree is not registered any more, so there is nothing to keep.");
            expect(keeps.add).not.toHaveBeenCalled();
        });

        it("does not stop the person's own Remove", async () => {
            const { remove, sweep } = rig([entry("0a1b2c3d")], {}, { keeps: [worktreeKey("f1", "0a1b2c3d")] });

            await sweep.removeNow("f1", "0a1b2c3d");

            expect(remove).toHaveBeenCalledOnce();
        });
    });

    describe("a worktree that holds unsaved work", () => {
        const heldBack = () =>
            vi.fn(async (): Promise<RemoveResult> => {
                return { inspection: unsaved({ ignoredFiles: 1, untracked: 2 }), status: "kept" };
            });

        it("is kept, listed with what it holds in counts, and the backend is told once however often it is looked at", async () => {
            const { backend, core, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "archived" } }, { remove: heldBack() });

            await sweep.run();
            await sweep.run();

            expect(core.registry).toHaveLength(1);
            expect(sweep.view().kept).toEqual([
                {
                    branch: "neore/0a1b2c3d",
                    folderId: "f1",
                    id: "0a1b2c3d",
                    message: expect.stringContaining("2 new files, 1 ignored file with content"),
                },
            ]);
            expect(JSON.stringify(sweep.view())).not.toContain("/code");
            expect(backend.reports().map((call) => call.body.outcomes)).toEqual([[{ id: "0a1b2c3d", state: "kept" }]]);
        });

        it("leaves the card and is removed once the work is saved, and the backend hears `removed`", async () => {
            const remove = heldBack();
            const { backend, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "archived" } }, { remove });

            await sweep.run();
            remove.mockImplementation(async () => {
                return { status: "removed" };
            });
            await sweep.run();

            expect(sweep.view().kept).toEqual([]);
            expect(backend.reports().map((call) => call.body.outcomes)).toEqual([[{ id: "0a1b2c3d", state: "kept" }], [{ id: "0a1b2c3d", state: "removed" }]]);
        });

        it("is dropped from the card when its chat is live again", async () => {
            const states: Record<string, Answer> = { "0a1b2c3d": { since: 0, state: "archived" } };
            const { sweep } = rig([entry("0a1b2c3d")], states, { remove: heldBack() });

            await sweep.run();
            expect(sweep.view().kept).toHaveLength(1);

            states["0a1b2c3d"] = { state: "active" };
            await sweep.run();
            expect(sweep.view().kept).toEqual([]);
        });

        it("is not asked about again once the person keeps it", async () => {
            const remove = heldBack();
            const { sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "archived" } }, { remove });

            await sweep.run();
            await sweep.keep("f1", "0a1b2c3d");
            await sweep.run();

            expect(remove).toHaveBeenCalledOnce();
            expect(sweep.view().kept).toEqual([]);
        });
    });

    it("shows what a removal that stopped halfway left, whatever its chat does, commits nothing of it, and forgets it once the folder is gone", async () => {
        const remove = vi
            .fn<Removal>()
            .mockImplementationOnce(async ({ onBegin }) => {
                onBegin?.();

                return { status: "stopped" };
            })
            .mockResolvedValue({ status: "missing" });
        const save = vi.fn();
        const settle = vi.fn(async (): Promise<RemovalState> => "leftovers");
        const states: Record<string, Answer> = { "0a1b2c3d": { since: 0, state: "deleted" } };
        const { core, sweep } = rig([entry("0a1b2c3d")], states, { remove, save, settle });
        const row = expect.objectContaining({ id: "0a1b2c3d", isHalfRemoved: true, message: expect.stringContaining("stopped halfway") });

        await sweep.run();
        expect(sweep.view().kept).toEqual([row]);
        expect(core.registry[0]?.removing).toBe(true);

        states["0a1b2c3d"] = { state: "active" };
        await sweep.run();
        expect(sweep.view().kept).toEqual([row]);

        expect(await sweep.commitAndRemove("f1", "0a1b2c3d")).toMatchObject({ status: "stopped" });
        expect(save).not.toHaveBeenCalled();

        settle.mockResolvedValue("missing");
        await sweep.run();
        expect(sweep.view().kept).toEqual([]);
        expect(core.registry).toEqual([]);
    });

    it("gives a whole worktree whose removal was interrupted back: a Keep and a chat that is used again count as for any other", async () => {
        const remove = vi.fn<Removal>().mockResolvedValue({ status: "removed" });
        const marked = ["0a1b2c3d", "ffeeddcc", "bbaa9988"].map((id) => entry(id, { removing: true }));
        const gone: Answer = { since: 0, state: "deleted" };
        const { core, sweep } = rig(marked, { "0a1b2c3d": gone, bbaa9988: gone, ffeeddcc: { state: "active" } }, { remove, settle: async () => "whole" });

        await sweep.keep("f1", "0a1b2c3d");
        await sweep.run();

        expect(remove.mock.calls.map(([request]) => request.id)).toEqual(["bbaa9988"]);
        expect(core.registry.map(({ id, removing }) => [id, removing])).toEqual([
            ["0a1b2c3d", false],
            ["ffeeddcc", false],
        ]);
        expect(sweep.view().kept).toEqual([]);
    });

    it("shows on its row why the person's own Remove did not remove it", async () => {
        const remove = vi.fn<Removal>().mockResolvedValueOnce({ status: "in_use" }).mockRejectedValueOnce(new WorktreeRefused("remove_failed"));
        const { sweep } = rig([entry("0a1b2c3d")], {}, { remove });

        await sweep.removeNow("f1", "0a1b2c3d");
        expect(sweep.view().kept).toEqual([expect.objectContaining({ message: expect.stringContaining("A program is running") })]);

        await sweep.removeNow("f1", "0a1b2c3d");
        expect(sweep.view().kept).toEqual([expect.objectContaining({ message: expect.stringContaining("Git refused") })]);
    });

    it("tells the window when a pass changed what it lists, and not when it did not", async () => {
        const onChange = vi.fn();
        const states: Record<string, Answer> = { "0a1b2c3d": { state: "unknown" } };
        const { sweep } = rig([entry("0a1b2c3d")], states, { onChange });

        await sweep.run();
        expect(sweep.view().unlinked).toHaveLength(1);
        expect(onChange).toHaveBeenCalledOnce();

        await sweep.run();
        expect(onChange).toHaveBeenCalledOnce();

        states["0a1b2c3d"] = { state: "active" };
        await sweep.run();
        expect(onChange).toHaveBeenCalledTimes(2);
    });

    it("runs one pass at a time: a second call while one runs shares it", async () => {
        const { backend, sweep } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { state: "active" } });

        await Promise.all([sweep.run(), sweep.run(), sweep.run()]);

        expect(backend.asked()).toHaveLength(1);
    });

    it("removes the worktree although the report to the backend fails", async () => {
        const { backend, core } = rig([entry("0a1b2c3d")], { "0a1b2c3d": { since: 0, state: "archived" } });

        // The backend answers the question and then fails the report.
        const original = backend.fetcher;
        const flaky = vi.fn(async (input: URL | string, init?: RequestInit) => {
            const { payload } = JSON.parse(init?.body as string) as { payload: string };

            if (Array.isArray((JSON.parse(payload) as { outcomes?: unknown }).outcomes)) {
                throw new TypeError("offline");
            }

            return await (original as typeof fetch)(input, init);
        });
        const failing = new WorktreeSweep({
            core: () => core,
            deviceId: () => "dev1",
            endpoint: ENDPOINT,
            fetch: flaky as never,
            inUse: () => false,
            keeps: keepsOf(),
            locks: new WorktreeLocks(),
            now: () => NOW,
            remove: vi.fn(async () => {
                return { status: "removed" as const };
            }) as never,
            reports: reportsIn(),
        });

        await failing.run();
        expect(core.registry).toEqual([]);
    });
});

describe("the window's removal and the commit before it", () => {
    it("removes through the same path and tells the backend", async () => {
        const { backend, core, sweep } = rig([entry("0a1b2c3d")], {});

        await expect(sweep.removeNow("f1", "0a1b2c3d")).resolves.toEqual({ status: "removed" });
        expect(core.registry).toEqual([]);
        expect(backend.reports().map((call) => call.body.outcomes)).toEqual([[{ id: "0a1b2c3d", state: "removed" }]]);
    });

    it("commits what is unsaved, then removes, naming only the registered folder and path", async () => {
        const order: string[] = [];
        const save = vi.fn(async () => {
            order.push("save");
        });
        const remove = vi.fn(async () => {
            order.push("remove");

            return { status: "removed" as const };
        });
        const { sweep } = rig([entry("0a1b2c3d")], {}, { inspect: async () => unsaved({ tracked: 1 }), remove, save });

        await expect(sweep.commitAndRemove("f1", "0a1b2c3d")).resolves.toEqual({ status: "removed" });

        expect(order).toEqual(["save", "remove"]);
        expect(save).toHaveBeenCalledWith({ branch: "neore/0a1b2c3d", folderPath: "/code/repo", worktreePath: "/code/repo.neore-worktrees/0a1b2c3d" });
    });

    it("keeps the folder, and says why, when the commit is refused: nothing is removed", async () => {
        const remove = vi.fn();
        const { core, sweep } = rig(
            [entry("0a1b2c3d")],
            {},
            {
                inspect: async () => unsaved({ tracked: 1 }),
                remove,
                save: async () => {
                    throw new WorktreeSaveRefused(SAVE_PHRASES.commit_failed);
                },
            },
        );

        await expect(sweep.commitAndRemove("f1", "0a1b2c3d")).resolves.toEqual({ message: SAVE_PHRASES.commit_failed, status: "refused" });
        expect(remove).not.toHaveBeenCalled();
        expect(core.registry).toHaveLength(1);
    });

    it("keeps the folder when files that git ignores are left after the commit", async () => {
        const remove = vi.fn(async () => {
            return { inspection: unsaved({ ignoredFiles: 1 }), status: "kept" as const };
        });
        const { sweep } = rig([entry("0a1b2c3d")], {}, { inspect: async () => unsaved({ ignoredFiles: 1, tracked: 1 }), remove, save: async () => {} });

        await expect(sweep.commitAndRemove("f1", "0a1b2c3d")).resolves.toMatchObject({
            message: expect.stringContaining("1 ignored file with content"),
            status: "kept",
        });
    });

    it.each([
        ["a merge or rebase in progress", async () => unsaved({ inProgress: true, tracked: 1 }), "in progress"],
        ["a folder that could not be read", async () => ({ reason: "git_failed", status: "unreadable" }) as Inspection, "could not be checked"],
    ])("commits nothing for %s", async (_name, inspect, words) => {
        const save = vi.fn();
        const remove = vi.fn();
        const { sweep } = rig([entry("0a1b2c3d")], {}, { inspect, remove, save });

        await expect(sweep.commitAndRemove("f1", "0a1b2c3d")).resolves.toMatchObject({ message: expect.stringContaining(words), status: "refused" });
        expect(save).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });

    it("commits nothing while a session works there, and never for a worktree that is not registered", async () => {
        const save = vi.fn();
        const { inUse, sweep } = rig([entry("0a1b2c3d")], {}, { inspect: async () => unsaved({ tracked: 1 }), save });

        inUse.mockReturnValue(true);
        await expect(sweep.commitAndRemove("f1", "0a1b2c3d")).resolves.toMatchObject({ message: expect.stringContaining("running"), status: "refused" });
        await expect(sweep.commitAndRemove("f1", "ffffffff")).resolves.toMatchObject({ message: "That worktree is not registered.", status: "refused" });
        expect(save).not.toHaveBeenCalled();
    });

    it("removes a clean worktree without a commit", async () => {
        const save = vi.fn();
        const { sweep } = rig(
            [entry("0a1b2c3d")],
            {},
            {
                inspect: async () => {
                    return { status: "clean" };
                },
                save,
            },
        );

        await expect(sweep.commitAndRemove("f1", "0a1b2c3d")).resolves.toEqual({ status: "removed" });
        expect(save).not.toHaveBeenCalled();
    });
});

describe("on real repositories", () => {
    const roots: string[] = [];
    let home = "";

    beforeAll(async () => {
        home = await mkdtemp(path.join(tmpdir(), "sweep-home-"));
        vi.stubEnv("HOME", home);
        vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await rm(home, { force: true, recursive: true });
    });

    afterEach(async () => {
        const made = [...roots];

        roots.length = 0;
        await Promise.all(made.map(async (root) => await rm(root, { force: true, recursive: true })));
    });

    /** The environment of a fixture step: the temp repository only, so a `GIT_DIR` of the outer one cannot reach it, and no config of the developer's. */
    const fixtureEnvironment = (): NodeJS.ProcessEnv => {
        const kept = Object.entries(process.env).filter(
            ([name]) =>
                !LOCATION_VARIABLES.has(name) && name !== "GIT_CONFIG_COUNT" && !name.startsWith("GIT_CONFIG_KEY_") && !name.startsWith("GIT_CONFIG_VALUE_"),
        );

        return { ...Object.fromEntries(kept), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    };

    const git = (cwd: string, ...args: string[]): string =>
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
        execFileSync("git", args, { cwd, encoding: "utf8", env: fixtureEnvironment() });

    /** A repository, its worktree made as the app makes it, and a core whose registry names exactly that. */
    const fixture = async () => {
        const base = await mkdtemp(path.join(tmpdir(), "sweep-"));
        const parent = await realpath(base);
        const folder = path.join(parent, "repo");

        roots.push(parent);
        await mkdir(folder);
        git(folder, "init", "-q", "-b", "main");
        git(folder, "config", "user.name", "Test");
        git(folder, "config", "user.email", "test@example.com");
        git(folder, "config", "commit.gpgsign", "false");
        await writeFile(path.join(folder, ".gitignore"), ".env\n");
        await writeFile(path.join(folder, "a.txt"), "one\n");
        git(folder, "add", "-A");
        git(folder, "commit", "-q", "-m", "first");

        const made = await createWorktree({ folderPath: folder, id: "0a1b2c3d", live: 0 }, { freeBytes: async () => 100 * 1024 ** 3 });

        if (made.status !== "created") {
            throw new Error(made.reason);
        }

        const core = makeCore([entry("0a1b2c3d", { containerDev: made.container.dev, containerIno: made.container.ino, path: made.path })]);

        // The consent the registry's folder id names is this repository.
        core.acpView = () =>
            JSON.stringify({
                agents: [],
                consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: folder }],
                envNames: [],
                worktrees: core.registry,
            });

        const backend = makeBackend({ "0a1b2c3d": { since: NOW - DAY, state: "archived" } });
        // Real removal and real inspection, only the sessions and the network are stood in for.
        const sweep = new WorktreeSweep({
            core: () => core,
            deviceId: () => "dev1",
            endpoint: ENDPOINT,
            fetch: backend.fetcher,
            holdsNothingElse: async () => true,
            inUse: () => false,
            keeps: keepsOf(),
            locks: new WorktreeLocks(),
            now: () => NOW,
            reports: reportsIn(),
        });

        return { backend, core, folder, sweep, worktree: made.path };
    };

    beforeEach(() => {
        vi.stubEnv("GIT_TERMINAL_PROMPT", "0");
    });

    it("removes a clean worktree eight days after its chat was archived, keeps the branch, and nothing earlier", async () => {
        const { backend, core, folder, sweep, worktree } = await fixture();

        await sweep.run({ asOf: NOW + 5 * DAY });
        expect(existsSync(worktree)).toBe(true);

        await sweep.run({ asOf: NOW + 7 * DAY });

        expect(existsSync(worktree)).toBe(false);
        expect(core.registry).toEqual([]);
        expect(git(folder, "branch", "--list", "neore/*")).toContain("neore/0a1b2c3d");
        expect(backend.reports().map((call) => call.body.outcomes)).toEqual([[{ id: "0a1b2c3d", state: "removed" }]]);

        // The registry is empty now, as the next send finds it: the folder is made again from the branch.
        const again = await createWorktree(
            { folderPath: folder, id: "0a1b2c3d", live: 0, ownBranch: "neore/0a1b2c3d" },
            { freeBytes: async () => 100 * 1024 ** 3 },
        );

        expect(again).toMatchObject({ branch: "neore/0a1b2c3d", status: "created" });
    });

    it.each([
        ["an untracked file", async (worktree: string) => await writeFile(path.join(worktree, "notes.txt"), "mine\n")],
        ["a non-empty ignored .env", async (worktree: string) => await writeFile(path.join(worktree, ".env"), "SECRET=1\n")],
        ["a changed tracked file", async (worktree: string) => await writeFile(path.join(worktree, "a.txt"), "changed\n")],
    ])("keeps a worktree with %s, and says so", async (_name, make) => {
        const { backend, core, sweep, worktree } = await fixture();

        await make(worktree);
        await sweep.run({ asOf: NOW + 30 * DAY });

        expect(existsSync(worktree)).toBe(true);
        expect(core.registry).toHaveLength(1);
        expect(sweep.view().kept).toHaveLength(1);
        expect(sweep.view().kept[0]?.message).toContain("unsaved work");
        expect(backend.reports().map((call) => call.body.outcomes)).toEqual([[{ id: "0a1b2c3d", state: "kept" }]]);
    });

    it.each<[string, (worktree: string) => Promise<void>, boolean]>([
        ["goes when an app that stopped left its folder under the other name", async (worktree) => await rename(worktree, `${worktree}.undo`), false],
        [
            "stays when that folder holds something",
            async (worktree) => {
                await writeFile(path.join(worktree, "report.txt"), "found it\n");
                await rename(worktree, `${worktree}.undo`);
            },
            true,
        ],
        ["frees its place when the person deleted its folder by hand", async (worktree) => await rm(worktree, { recursive: true }), false],
    ])("of a run nobody was there for %s", async (_name, leave, stays) => {
        const { core, sweep, worktree } = await fixture();

        Object.assign(core.registry[0] ?? {}, { unattended: { aliveAt: NOW - 2 * DAY, beganAt: Date.now() + DAY } });
        await leave(worktree);
        await sweep.run({ asOf: NOW });

        expect(core.registry).toHaveLength(stays ? 1 : 0);
        expect(existsSync(worktree)).toBe(stays);
        expect(existsSync(`${worktree}.undo`)).toBe(false);
    });

    it("commits the unsaved work to the branch and removes the folder; the commit is on the branch afterwards", async () => {
        const { core, folder, sweep, worktree } = await fixture();

        await writeFile(path.join(worktree, "notes.txt"), "mine\n");
        await writeFile(path.join(worktree, "a.txt"), "changed\n");

        await expect(sweep.commitAndRemove("f1", "0a1b2c3d")).resolves.toEqual({ status: "removed" });

        expect(existsSync(worktree)).toBe(false);
        expect(core.registry).toEqual([]);
        expect(
            git(folder, "show", "--format=", "--name-only", "neore/0a1b2c3d")
                .trim()
                .split("\n")
                .toSorted((a, b) => a.localeCompare(b)),
        ).toEqual(["a.txt", "notes.txt"]);
        expect(await readFile(path.join(folder, "a.txt"), "utf8")).toBe("one\n");
    });

    it("commits the tracked and new files and then keeps the folder for the ignored file that is still there", async () => {
        const { folder, sweep, worktree } = await fixture();

        await writeFile(path.join(worktree, "notes.txt"), "mine\n");
        await writeFile(path.join(worktree, ".env"), "SECRET=1\n");

        const outcome = await sweep.commitAndRemove("f1", "0a1b2c3d");

        expect(outcome).toMatchObject({ message: expect.stringContaining("1 ignored file with content"), status: "kept" });
        expect(existsSync(path.join(worktree, ".env"))).toBe(true);
        expect(git(folder, "show", "--format=", "--name-only", "neore/0a1b2c3d").trim()).toBe("notes.txt");
    });
});

describe("what the backend has not taken of a worktree that is gone", () => {
    const WAITING: WaitingReport = { at: 5, branch: "feature/mine", commit: "0123456789abcdef0123456789abcdef01234567", deviceId: "dev1", folderId: "f1", id: "0a1b2c3d" };
    const OUTCOME = { branch: WAITING.branch, commit: WAITING.commit, id: WAITING.id, state: "removed" };

    it("is written down before the registry forgets the worktree, kept while nothing answers, and told with the next contact", async () => {
        const { backend, core, reports, sweep } = rig([entry("0a1b2c3d")], {});
        const answer = vi.mocked(backend.fetcher).getMockImplementation() as typeof fetch;

        core.acpWorktreeUnregister.mockImplementationOnce(() => {
            expect(reports.kept).toMatchObject([{ deviceId: "dev1", folderId: "f1", id: "0a1b2c3d" }]);
            core.registry.length = 0;

            return true;
        });
        vi.mocked(backend.fetcher).mockRejectedValue(new TypeError("offline"));

        await expect(sweep.removeNow("f1", "0a1b2c3d")).resolves.toEqual({ status: "removed" });
        await sweep.tellWaiting();
        expect(reports.kept).toHaveLength(1);

        vi.mocked(backend.fetcher).mockImplementation(answer);
        await sweep.tellWaiting();
        expect(backend.reports().map((call) => call.body.outcomes)).toEqual([[{ id: "0a1b2c3d", state: "removed" }]]);
        expect(reports.kept).toEqual([]);
        await sweep.tellWaiting();
        expect(backend.reports()).toHaveLength(1);
    });

    it("is told by the next pass, with where the work is, also when no worktree is left to ask about", async () => {
        const { backend, reports, sweep } = rig([], {}, { reports: [WAITING] });

        await sweep.run();

        expect(backend.reports().map((call) => call.body.outcomes)).toEqual([[OUTCOME]]);
        expect(reports.kept).toEqual([]);
    });

    it.each<[string, AcpWorktree[], Partial<WaitingReport>]>([
        ["the worktree was made again", [entry("0a1b2c3d")], {}],
        ["it was made again in another folder since", [{ ...entry("0a1b2c3d"), createdAt: 6, folderId: "f2" }], {}],
        ["it went under another pairing", [], { deviceId: "dev0" }],
    ])("is forgotten and not told when %s", async (_case, worktrees, over) => {
        const { backend, reports, sweep } = rig(worktrees, {}, { reports: [{ ...WAITING, ...over }] });

        await sweep.tellWaiting();

        expect(backend.reports()).toEqual([]);
        expect(reports.kept).toEqual([]);
    });

    it("is told although an older worktree of the chat stands in another folder", async () => {
        const { backend, sweep } = rig([{ ...entry("0a1b2c3d"), createdAt: 4, folderId: "f2" }], {}, { reports: [WAITING] });

        await sweep.tellWaiting();
        expect(backend.reports().map((call) => call.body.outcomes)).toEqual([[OUTCOME]]);
    });

    it("goes on past one that is refused, ends at one that nothing answers, and keeps both", async () => {
        const second = { ...WAITING, id: "ffeeddcc" };
        const { backend, reports, sweep } = rig([], {}, { reports: [WAITING, second] });

        vi.mocked(backend.fetcher).mockResolvedValue(Response.json({}, { status: 400 }));
        await sweep.tellWaiting();
        expect(backend.fetcher).toHaveBeenCalledTimes(2);

        for (const status of [429, 503]) {
            vi.mocked(backend.fetcher).mockClear().mockResolvedValue(Response.json({}, { status }));
            // eslint-disable-next-line no-await-in-loop -- one after the other
            await sweep.tellWaiting();
            expect(backend.fetcher).toHaveBeenCalledOnce();
        }

        expect(reports.kept).toEqual([WAITING, second]);
    });

    it("waits for a start that is making the worktree again, and then is not told", async () => {
        const { backend, core, locks, sweep } = rig([], {}, { reports: [WAITING] });
        let telling: Promise<void> | undefined;

        await locks.run(worktreeKey("f1", "0a1b2c3d"), async () => {
            telling = sweep.tellWaiting();
            await Promise.resolve();
            core.registry.push(entry("0a1b2c3d"));
        });
        await telling;

        expect(backend.reports()).toEqual([]);
    });
});

describe("the worktrees of runs nobody was there for", () => {
    const BEGAN = NOW - 9 * DAY;
    const RUN = entry("0a1b2c3d", { unattended: { aliveAt: NOW - DAY, beganAt: BEGAN } });
    const inspecting = (found: Inspection) => vi.fn(async () => found);
    const LIVE = { "0a1b2c3d": { state: "active" } } as const;
    const nothing = () => {
        return { hasNoCommitOfItsOwn: async () => true, holdsNothingElse: async () => true, inspect: inspecting({ status: "clean" }) };
    };

    it("go a day after the run was last at work, though their chat is there, and no other goes", async () => {
        const extra = nothing();
        const other = "11111111";
        const { backend, core, remove, sweep } = rig([RUN, entry(other)], { ...LIVE, [other]: { state: "active" } }, extra);

        await sweep.run();

        expect(remove).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "0a1b2c3d" }));
        expect(extra.inspect).toHaveBeenCalledWith(expect.objectContaining({ since: BEGAN }));
        expect(core.registry.map(({ id }) => id)).toEqual(["11111111"]);
        expect(backend.reports().at(0)?.body.outcomes).toEqual([expect.objectContaining({ id: "0a1b2c3d", state: "removed" })]);
    });

    it.each<[string, Partial<AcpWorktree>, Parameters<typeof rig>[2]]>([
        ["a day that is not over", { unattended: { aliveAt: NOW - DAY + 1 } }, {}],
        ["a run that may still be at work", { unattended: { aliveAt: NOW + 6 * 60 * 60 * 1000 } }, {}],
        ["somebody who wrote in the chat", { unattended: undefined }, {}],
        ["somebody who wrote in the chat, which could not be written down", {}, { isTaken: () => true }],
        ["a change", {}, { inspect: async () => unsaved({ tracked: 1 }) }],
        ["a new file", {}, { inspect: async () => unsaved({ untracked: 1 }) }],
        ["an ignored file", {}, { inspect: async () => unsaved({ ignoredFiles: 1 }) }],
        ["something nobody can read", {}, { inspect: inspecting({ reason: "git_failed", status: "unreadable" }) }],
        ["a report where a tool makes everything again", {}, { inspect: inspecting({ hasNewer: true, status: "clean" }) }],
        ["a commit of its own", {}, { hasNoCommitOfItsOwn: async () => false }],
        ["commits git does not tell of", {}, { hasNoCommitOfItsOwn: vi.fn().mockRejectedValue(new Error("no")) }],
        ["another state of its files in the checkpoints", {}, { holdsNothingElse: async () => false }],
        ["checkpoints nobody can read", {}, { holdsNothingElse: vi.fn().mockRejectedValue(new Error("no")) }],
        ["checkpoints nobody asked about", {}, { holdsNothingElse: undefined }],
        ["the person's word that it stays", {}, { keeps: [worktreeKey("f1", "0a1b2c3d")] }],
        ["a program that works there", {}, { remove: vi.fn().mockResolvedValue({ status: "in_use" }) }],
    ])("stay with %s, without a word and without a row in the window", async (_name, of, extra) => {
        const { backend, core, sweep } = rig([{ ...RUN, ...of }], LIVE, { ...nothing(), ...extra });

        await sweep.run();

        expect(core.registry).toHaveLength(1);
        expect(sweep.view().kept).toEqual([]);
        expect(backend.reports()).toEqual([]);
    });

    it("go with a report of the run's in them after a week", async () => {
        const old = { ...RUN, unattended: { aliveAt: NOW - 7 * DAY, beganAt: BEGAN } };
        const { remove, sweep } = rig([old], LIVE, { ...nothing(), inspect: inspecting({ hasNewer: true, status: "clean" }) });

        await sweep.run();

        expect(remove).toHaveBeenCalledOnce();
    });

    it("free their place when the person deleted the folder by hand", async () => {
        const remove = vi.fn().mockResolvedValue({ status: "missing" });
        const { backend, core, sweep } = rig([RUN], LIVE, { ...nothing(), hasNoCommitOfItsOwn: vi.fn().mockRejectedValue(new Error("no")), inspect: inspecting({ status: "missing" }), remove });

        await sweep.run();

        expect(core.registry).toHaveLength(0);
        expect(backend.reports().at(0)?.body.outcomes).toEqual([expect.objectContaining({ id: "0a1b2c3d", state: "removed" })]);
    });

    it("stay while an agent of the chat is there, and it is not looked into for them", async () => {
        const extra = nothing();
        const { core, inUse, sweep } = rig([RUN], LIVE, extra);

        inUse.mockReturnValue(true);
        await sweep.run();

        expect(extra.inspect).not.toHaveBeenCalled();
        expect(core.registry).toHaveLength(1);
    });

    it("stay when an agent came while they were looked through", async () => {
        const { inUse, remove, sweep } = rig([RUN], LIVE, {
            ...nothing(),
            holdsNothingElse: async () => {
                inUse.mockReturnValue(true);

                return true;
            },
        });

        await sweep.run();

        expect(remove).not.toHaveBeenCalled();
    });
});
