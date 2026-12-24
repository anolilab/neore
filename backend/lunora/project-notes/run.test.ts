/* eslint-disable unicorn/no-await-expression-member -- reads a field off a value just awaited */
/**
 * Team notes in a run: who gets which note, through the loader, a run's setup and an approval's continuation. The access check,
 * the queries and the cache are the real ones over the harness; only the rest of the run is stubbed.
 *
 * Run with `NOTES_STUB_ACCESS=1` the access check is replaced by one that gives everyone `edit`: the leak tests must fail then.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { internal } from "../_generated/internal";
import getAgent from "../chat/lib/get-agent";
import { loadRunContext, resumeApprovedRun } from "../chat/lib/agent-run";
import { injectsUntrustedContext } from "../chat/lib/low-risk-approval";
import { get as cacheGet, put as cachePut } from "../lib/action-cache";
import schema from "../schema";
import { SAFE_SYSTEM_CONTEXT } from "../vault/site-login-turn";
import { teamNotesCacheName } from "./cache";
import { TEAM_NOTES_PREAMBLE, teamNotesBlock } from "./frame";
import { eraseProjectNotes } from "./gdpr";
import { loadTeamNotes } from "./load";
import { getTeamNotesKeyForRun, listTeamNotesForRun } from "./run";
import {
    EDITOR,
    type Harness,
    HIDDEN,
    makeProject,
    OTHER_ORG,
    OUTSIDER,
    OWNER,
    PLAIN,
    READER,
    removeMember,
    rowsOf,
    seedNote,
    STRANGER,
    turnOn,
    world,
} from "./test-support";

vi.mock("../chat/lib/get-agent", () => {
    return { default: vi.fn() };
});
vi.mock("../chat/lib/agent-tools", () => {
    return {
        buildAgentTools: vi.fn(async () => {
            return { mcpClients: [], mcpLabels: {}, mcpServerNames: [], permissionKeys: {}, tools: {} };
        }),
    };
});

// With NOTES_STUB_ACCESS set, everyone who can read the project is an editor: the check removed.
vi.mock("./access", async (importOriginal) => {
    const original = await importOriginal<typeof import("./access")>();

    return {
        ...original,
        noteAccessOf: vi.fn(async (context: any, projectId: any, userId: string) => {
            const real = await original.noteAccessOf(context, projectId, userId);

            if (process.env.NOTES_STUB_ACCESS !== "1") {
                return real;
            }

            const project = await context.db.projects.findFirst({ where: { _id: projectId } });

            return project === null
                ? null
                : { level: "edit", manage: false, project, serving: true, state: await context.db.projectNoteState.findFirst({ where: { projectId } }) };
        }),
    };
});

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const LEFT_OUT = /elsewhere|retired|suggested|Releases old|Tuesdays/u;
const SECRET_NOTE = "Releases go out on Tuesdays";
const PREFIX = "teamNotesTest";

/** An action context whose reads of the notes and the cache are the real functions; `answers` stubs what else a run reads. */
const actionContext = (answers: (reference: unknown, args: any) => unknown = () => null) => {
    const real = new Map<unknown, unknown>([
        [internal.lib.action_cache.get, cacheGet],
        [internal.lib.action_cache.put, cachePut],
        [internal.project_notes.run.getTeamNotesKeyForRun, getTeamNotesKeyForRun],
        [internal.project_notes.run.listTeamNotesForRun, listTeamNotesForRun],
    ]);
    const call = (kind: "runMutation" | "runQuery") => async (reference: unknown, args: unknown) => {
        const target = real.get(reference);

        return target === undefined ? answers(reference, args) : await harness.run((async (ctx: any) => await ctx[kind](target, args)) as never);
    };

    return {
        runAction: vi.fn(async (reference: unknown, args: unknown) => answers(reference, args)),
        runMutation: call("runMutation"),
        runQuery: call("runQuery"),
    };
};

const load = async (projectId: string, userId: string, extra: { besideMemory?: boolean; startedBy?: string } = {}) =>
    await loadTeamNotes(actionContext() as never, { besideMemory: false, projectId, searchText: "when do releases go out", userId, ...extra });

const seedRelease = async (projectId: string, fields: Record<string, unknown> = {}) =>
    await seedNote(harness, projectId, { authorId: EDITOR, body: `${SECRET_NOTE}.`, title: "Releases", updatedAt: Date.UTC(2026, 9, 12), ...fields });

describe("who a run's notes are for", () => {
    it("gives the owner and every permitted member the notes, labelled as each sees them", async () => {
        const { projectId } = await world(harness);

        await seedRelease(projectId);

        for (const [userId, label] of [
            [OWNER, "(a teammate)"],
            [EDITOR, "(you)"],
            [READER, "(a teammate)"],
            [PLAIN, "(a teammate)"],
        ] as const) {
            const notes = await load(projectId, userId);

            expect(notes.block, userId).toContain(`- note, 2026-10-12 ${label}: Releases — ${SECRET_NOTE}.`);
            expect(notes.block?.startsWith(TEAM_NOTES_PREAMBLE)).toBe(true);
            expect(notes).toMatchObject({ count: 1 });
        }
    });

    it("gives no note text to a hidden member, a stranger, another organization's member or a removed one", async () => {
        const { members, projectId } = await world(harness);

        await seedRelease(projectId);

        for (const userId of [HIDDEN, STRANGER, OUTSIDER]) {
            expect(await load(projectId, userId), userId).toEqual({ count: 0 });
        }

        await removeMember(harness, members[READER]!);
        expect(await load(projectId, READER)).toEqual({ count: 0 });
    });

    it("gives nothing when the switch is off or absent, the project is being deleted, or it moved to another organization", async () => {
        const off = await makeProject(harness, { title: "off" });

        await turnOn(harness, off, { enabled: false });
        await seedRelease(off);
        expect(await load(off, OWNER)).toEqual({ count: 0 });

        const never = await makeProject(harness, { title: "never" });

        await seedRelease(never);
        expect(await load(never, OWNER)).toEqual({ count: 0 });

        const { projectId, stateId } = await world(harness);

        await seedRelease(projectId);
        await harness.run((async (ctx: any) => await ctx.db.patch("projectNoteState", stateId, { deletingAt: 5 })) as never);
        expect(await load(projectId, OWNER)).toEqual({ count: 0 });
        await harness.run((async (ctx: any) => await ctx.db.patch("projectNoteState", stateId, { deletingAt: 0 })) as never);
        await harness.run((async (ctx: any) => await ctx.db.patch("projects", projectId, { organizationId: OTHER_ORG })) as never);
        expect(await load(projectId, OWNER)).toEqual({ count: 0 });
    });

    it("never puts one project's note in another's run, nor a row of another organization, a retired or a replaced one", async () => {
        const { projectId } = await world(harness);
        const other = await makeProject(harness, { title: "other" });

        await turnOn(harness, other);
        await seedRelease(projectId);
        expect((await load(other, OWNER)).block).toBeUndefined();

        await seedNote(harness, other, { organizationId: OTHER_ORG, title: "Releases elsewhere" });
        await seedNote(harness, other, { status: "retired", title: "Releases retired" });
        await seedNote(harness, other, { status: "suggested", title: "Releases suggested" });

        const old = await seedNote(harness, other, { decidedOn: "2026-01-01", kind: "decision", standing: true, title: "Releases old", why: "w" });

        await seedNote(harness, other, { decidedOn: "2026-02-01", kind: "decision", standing: true, supersedesId: old, title: "Releases new", why: "w" });
        await harness.run(
            (async (ctx: any) =>
                await ctx.db.patch("projectNoteState", (await ctx.db.projectNoteState.findFirst({ where: { projectId: other } }))._id, {
                    revision: 1,
                })) as never,
        );

        const block = (await load(other, OWNER)).block!;

        expect(block).toContain("Releases new");
        expect(block).not.toMatch(LEFT_OUT);
    });

    it("needs both the run's user and the person who started the turn to be allowed", async () => {
        const { projectId } = await world(harness);

        await seedRelease(projectId);

        expect(await load(projectId, OWNER, { startedBy: HIDDEN })).toEqual({ count: 0 });
        expect(await load(projectId, OWNER, { startedBy: STRANGER })).toEqual({ count: 0 });
        expect((await load(projectId, OWNER, { startedBy: EDITOR })).block).toContain("(you)");
    });
});

describe("the reads and the cached copy", () => {
    it("costs a project without notes one statement", async () => {
        const projectId = await makeProject(harness);
        const { cost } = await measureDb(async () => await load(projectId, OWNER));

        expect(cost.global).toBe(1);
    });

    it("reads the notes once per revision and reader, and not again until one changes", async () => {
        const { projectId, stateId } = await world(harness);
        const id = await seedRelease(projectId);
        const miss = await measureDb(async () => await load(projectId, READER));
        const hit = await measureDb(async () => await load(projectId, READER));

        expect(miss.cost.byTable["projectNotes"]).toBe(1);
        expect(hit.cost.byTable["projectNotes"] ?? 0).toBe(0);
        expect(hit.cost.byTable["actionCache"]).toBe(1);

        // Retiring moves the revision, so the cached copy is found no more.
        await harness.run((async (ctx: any) => {
            await ctx.db.patch("projectNotes", id, { status: "retired" });
            await ctx.db.patch("projectNoteState", stateId, { revision: 2 });
        }) as never);
        expect((await load(projectId, READER)).block).toBeUndefined();
    });

    it("drops a deleted project's cached copies with its notes", async () => {
        const { projectId } = await world(harness);

        await seedRelease(projectId);
        await load(projectId, READER);
        await load(projectId, OWNER);
        expect(await rowsOf(harness, "actionCache", { name: teamNotesCacheName(projectId) })).toHaveLength(2);

        await harness.run((async (ctx: any) => await ctx.db.delete("projects", projectId)) as never);

        for (let pass = 0; pass < 5; pass += 1) {
            await harness.run((async (ctx: any) => await ctx.runMutation(eraseProjectNotes, { projectId })) as never);
        }

        expect(await rowsOf(harness, "actionCache", { name: teamNotesCacheName(projectId) })).toEqual([]);
        expect(await rowsOf(harness, "projectNoteState", { projectId })).toEqual([]);
    });

    it("serves the newest 120 of a project past its cap", async () => {
        const { projectId } = await world(harness);

        for (let index = 0; index < 130; index += 1) {
            await seedNote(harness, projectId, { title: `Note ${String(index)}`, updatedAt: index + 1 });
        }

        const entries = (await harness.run(
            (async (ctx: any) => await ctx.runQuery(listTeamNotesForRun, { organizationId: "org-1", ownerId: OWNER, projectId, readerId: READER })) as never,
        )) as { title: string }[];

        expect(entries).toHaveLength(120);
        expect(entries.some((row) => row.title === "Note 129")).toBe(true);
        expect(entries.some((row) => row.title === "Note 9")).toBe(false);
    });
});

/** Six personal memories, so the cut to make room shows. */
const MEMORIES = Array.from({ length: 8 }, (_, index) => {
    return { category: "preference", confidence: 90, memory: `Personal memory ${String(index)}`, memoryId: `m${String(index)}`, score: 0.9 };
});

const runContext = async (projectId: string, userId: string, chat: { memoryRefused?: boolean; startedBy?: string } = {}) =>
    await loadRunContext(
        {
            ...actionContext((reference) => {
                switch (reference) {
                    case internal.agent.threads.getThreadInternal: {
                        return { _id: PREFIX, userId };
                    }
                    case internal.auth.functions.getDecryptedProviderKeysQuery: {
                        return {};
                    }
                    case internal.auth.functions.getUserPreferencesQuery: {
                        return { memoryEnabled: true };
                    }
                    case internal.chat.functions.getThreadSettings: {
                        return { projectId };
                    }
                    case internal.chat.memory_chat.getMemoryChatRefusal: {
                        return chat.memoryRefused ? "shared" : null;
                    }
                    case internal.memory.retrieve.retrieveRelevantMemories: {
                        return MEMORIES;
                    }
                    case internal.projects.functions.getProjectContextForRun: {
                        return { foreignOwner: false, instructions: [], text: "Ship the launch notes." };
                    }
                    default: {
                        return null;
                    }
                }
            }),
            scheduler: { runAfter: vi.fn() },
        } as never,
        { promptText: "when do releases go out", threadId: PREFIX, userId, ...(chat.startedBy && { startedBy: chat.startedBy }) },
    );

const seedMany = async (projectId: string, count: number) => {
    for (let index = 0; index < count; index += 1) {
        await seedRelease(projectId, { title: `Releases ${String(index)}` });
    }
};

describe("a run's setup", () => {
    it("adds the block after the project's context, taints the run and takes its places from personal memory", async () => {
        const { projectId } = await world(harness);

        await seedMany(projectId, 5);

        const context = await runContext(projectId, READER);
        const [memory, project, notes] = context.contextParts;

        expect(project).toBe("PROJECT CONTEXT:\nShip the launch notes.");
        expect(notes?.startsWith(TEAM_NOTES_PREAMBLE)).toBe(true);
        expect(notes?.match(/^- /gmu)).toHaveLength(3);
        expect(memory?.match(/Personal memory/gu)).toHaveLength(5);
        expect(context.retrievedMemories.map((ref) => ref.memoryId)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
        expect(context.untrustedContext).toBe(true);
        expect(context.systemContext).toContain("team-notes");
        expect(SAFE_SYSTEM_CONTEXT.has("team-notes")).toBe(false);
        expect(context.hasTeamNotes).toBe(true);
    });

    it("leaves personal memory whole when the project gives no note", async () => {
        const { projectId } = await world(harness);
        const context = await runContext(projectId, READER);

        expect(context.contextParts[0]?.match(/Personal memory/gu)).toHaveLength(8);
        expect(context.retrievedMemories).toHaveLength(8);
        expect(context.systemContext).not.toContain("team-notes");
        expect(context.hasTeamNotes).toBe(false);
    });

    it("gives up to 6 entries in a chat that reads no personal memory", async () => {
        const { projectId } = await world(harness);

        await seedMany(projectId, 9);

        const context = await runContext(projectId, READER, { memoryRefused: true });

        expect(context.contextParts.join("\n")).not.toContain("Personal memory");
        expect(context.contextParts.at(-1)?.match(/^- /gmu)).toHaveLength(6);
    });

    it("holds no note text for a hidden member, whoever's turn it is", async () => {
        const { projectId } = await world(harness);

        await seedRelease(projectId);

        for (const context of [await runContext(projectId, HIDDEN), await runContext(projectId, OWNER, { startedBy: HIDDEN })]) {
            expect(JSON.stringify(context)).not.toContain(SECRET_NOTE);
        }
    });

    it("counts a block as untrusted text on its own", () => {
        expect(injectsUntrustedContext({ teamNotes: "block" })).toBe(true);
        expect(injectsUntrustedContext({})).toBe(false);
    });
});

const BLOCK = teamNotesBlock([`- note, 2026-10-12 (a teammate): Releases — ${SECRET_NOTE}.`])!;
const WITHOUT_BLOCK = "You are a helpful assistant.\n\nPROJECT CONTEXT:\nShip.";
const SAVED = `${WITHOUT_BLOCK}\n\n${BLOCK}`;

/** Resumes an approval whose saved prompt holds the block, and returns the system prompt the continuation sends. */
const resumedSystem = async (config: Record<string, unknown>, userId = OWNER) => {
    let sent: unknown;
    const agent = {
        approveToolCall: vi.fn(async (_ctx: unknown, _thread: unknown, _approval: unknown, args: { system?: unknown }) => {
            sent = args.system ?? agent.options.instructions;

            throw new Error("stop after the model call is made");
        }),
        options: {} as { instructions?: string },
    };

    vi.mocked(getAgent).mockResolvedValue(agent as never);

    await resumeApprovedRun(
        actionContext((reference) => (reference === internal.auth.functions.getUserPreferencesQuery ? { memoryEnabled: false } : { toolName: null })) as never,
        {
            approvalId: "approval-1",
            approved: true,
            config: {
                autoMediaEnrichment: false,
                instructions: SAVED,
                mcpServerNames: [],
                model: "gpt-4o",
                searchMode: "chat",
                toolNames: [],
                ...config,
            } as never,
            streamId: "stream-1",
            threadId: PREFIX,
            userId,
        },
    ).catch(() => undefined);

    expect(agent.approveToolCall).toHaveBeenCalledTimes(1);

    return sent;
};

describe("an approval's continuation", () => {
    /** The note the saved block's line was made from. */
    const seedSaved = async (projectId: string) => await seedRelease(projectId);

    it("sends the saved block while its entries read the same, whatever else was added", async () => {
        const { projectId } = await world(harness);

        await seedSaved(projectId);
        await seedRelease(projectId, { title: "Something newer" });

        expect(await resumedSystem({ projectId })).toBe(SAVED);
    });

    it("sends no block once an entry in it was retired or edited, even with the revision unmoved", async () => {
        const { projectId } = await world(harness);
        const id = await seedSaved(projectId);
        const patch = async (fields: Record<string, unknown>) =>
            await harness.run((async (ctx: any) => await ctx.db.patch("projectNotes", id, fields)) as never);

        await patch({ body: "Releases go out on any day." });
        expect(await resumedSystem({ projectId })).toBe(WITHOUT_BLOCK);
        await patch({ body: `${SECRET_NOTE}.`, status: "retired" });
        expect(await resumedSystem({ projectId })).toBe(WITHOUT_BLOCK);
    });

    it("sends no block once the level dropped, the member left, the switch went off, or the snapshot names no project", async () => {
        const { members, projectId, stateId } = await world(harness);

        await seedSaved(projectId);

        expect(await resumedSystem({})).toBe(WITHOUT_BLOCK);
        expect(await resumedSystem({ projectId, startedBy: HIDDEN })).toBe(WITHOUT_BLOCK);

        await removeMember(harness, members[EDITOR]!);
        expect(await resumedSystem({ projectId, startedBy: EDITOR })).toBe(WITHOUT_BLOCK);

        await harness.run((async (ctx: any) => await ctx.db.patch("projectNoteState", stateId, { enabled: false })) as never);
        expect(await resumedSystem({ projectId })).toBe(WITHOUT_BLOCK);
    });
});
