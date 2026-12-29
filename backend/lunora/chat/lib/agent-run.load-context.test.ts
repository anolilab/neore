import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { loadRunContext, longestContextCharacters } from "./agent-run";

// The agent and tool builders pull in the whole agent client, which this pure
// data-loading path never touches.
vi.mock("./get-agent", () => {
    return { default: vi.fn() };
});
vi.mock("./agent-tools", () => {
    return { buildAgentTools: vi.fn() };
});

/** A promise the test settles by hand, to observe what starts before what. */
const deferred = <T>() => {
    const settle: { resolve?: (value: T) => void } = {};
    const promise = new Promise<T>((resolve) => {
        settle.resolve = resolve;
    });

    return { promise, resolve: (value: T) => settle.resolve?.(value) };
};

const NOTES = {
    byOthers: false,
    instructions: [] as { content: string; description: string; id: string; title: string }[],
    text: "Project notes" as string | null,
};

const makeCtx = (
    prefs: Promise<{ learnedSkillsEnabled?: boolean; memoryEnabled: boolean; timezone?: string }>,
    settings: Promise<{ projectId?: string } | null>,
    project = NOTES,
    cachedMemories?: unknown[],
    /** What the chat check answers: `null` for a chat that is the owner's alone, a reason otherwise, an error for a failed read. */
    memoryChat: Error | string | null = null,
    /** What the learned procedures read answers: rows, or an error for a failed read. */
    procedureRows: Error | { _id: string; title: string; whenToUse: string }[] = [],
    /** The bot the thread runs as, when it has one. */
    botId?: string,
) => {
    const runQuery = vi.fn(async (reference: unknown) => {
        switch (reference) {
            case internal.auth.functions.getDecryptedProviderKeysQuery: {
                return {};
            }
            case internal.auth.functions.getUserPreferencesQuery: {
                return await prefs;
            }
            case internal.bots.functions.getBotForRun: {
                return botId ? { instructions: "Be kind.", name: "Helper" } : null;
            }
            case internal.chat.functions.getThreadSettings: {
                return await settings;
            }
            case internal.chat.memory_chat.getMemoryChatRefusal: {
                if (memoryChat instanceof Error) {
                    throw memoryChat;
                }

                return memoryChat;
            }
            case internal.lib.action_cache.get: {
                // The memory cache misses unless a test hands it what an earlier run stored.
                return cachedMemories ? { kind: "hit", value: cachedMemories } : { kind: "miss" };
            }
            case internal.projects.functions.getProjectContextForRun: {
                return project;
            }
            case internal.skills.learned_run.listRunProcedures: {
                if (procedureRows instanceof Error) {
                    throw procedureRows;
                }

                return procedureRows;
            }
            case internal.sub_agents.role_settings.getRoleCatalogForRun: {
                return null;
            }
            default: {
                throw new Error("unexpected query");
            }
        }
    });
    const runAction = vi.fn(async (reference: unknown) => {
        if (reference === internal.knowledge.retrieve.search) {
            return [{ chunkId: "c1", chunkIndex: 2, content: "Excerpt", fileId: "f1", fileName: "doc.pdf", score: 0.8 }];
        }

        if (reference === internal.memory.retrieve.retrieveRelevantMemories) {
            return [{ category: "preference", confidence: 1, memory: "Likes tea", memoryId: "m1", score: 0.9 }];
        }

        throw new Error("unexpected action");
    });

    const runMutation = vi.fn(async () => null);

    return { ctx: { runAction, runMutation, runQuery } as unknown as Parameters<typeof loadRunContext>[0], runAction, runQuery };
};

const args = { promptText: "What should I drink?", threadId: "t1", userId: "u1" };

describe(loadRunContext, () => {
    it("dates a cached memory in the run's own timezone, and states today only for a run without one", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.UTC(2026, 10, 27, 23, 30));

        // Cached by a run in another timezone: it holds the time, never a day.
        const cached = [
            { category: "preference", confidence: 1, lastConfirmedAt: Date.UTC(2026, 10, 20, 12), memory: "Likes tea", memoryId: "m1", score: 0.9 },
        ];
        const block = async (timezone?: string): Promise<string | undefined> => {
            const { ctx } = makeCtx(Promise.resolve({ memoryEnabled: true, timezone }), Promise.resolve(null), NOTES, cached);

            const { contextParts } = await loadRunContext(ctx, args);

            return contextParts[0];
        };

        try {
            const auckland = await block("Pacific/Auckland");

            expect(auckland).toContain("- [preference] Likes tea (2026-11-21)");
            expect(auckland).not.toContain("Today is");
            expect(await block()).toContain("Today is 2026-11-27.");
            expect(await block()).toContain("- [preference] Likes tea (2026-11-20)");
        } finally {
            vi.useRealTimers();
        }
    });

    it("checks the chat and injects memories in a chat the check allows", async () => {
        const { ctx, runQuery } = makeCtx(Promise.resolve({ memoryEnabled: true }), Promise.resolve(null));

        const result = await loadRunContext(ctx, args);

        expect(runQuery).toHaveBeenCalledWith(internal.chat.memory_chat.getMemoryChatRefusal, { now: expect.any(Number), threadId: "t1", userId: "u1" });
        expect(result.contextParts[0]).toContain("Likes tea");
        expect(result.retrievedMemories).toStrictEqual([{ memoryId: "m1", score: 0.9 }]);
    });

    it("records the memories kind of a block that holds a memory a sign-in not the owner's own wrote, and only then", async () => {
        const kinds = async (cached: unknown[]): Promise<string[]> => {
            const { ctx } = makeCtx(Promise.resolve({ memoryEnabled: true }), Promise.resolve(null), NOTES, cached);

            const { systemContext } = await loadRunContext(ctx, args);

            return systemContext;
        };
        const tea = { category: "preference", confidence: 1, lastConfirmedAt: 0, memory: "Likes tea", memoryId: "m1", score: 0.9 };

        expect(await kinds([tea, { ...tea, memory: "Likes coffee", memoryId: "m2", othersWrote: true }])).toContain("memories-by-others");
        expect(await kinds([tea])).toStrictEqual(expect.arrayContaining(["memories"]));
        expect(await kinds([tea])).not.toContain("memories-by-others");
    });

    it.each([
        ["shared", "not_private"],
        ["failed", new Error("shard unavailable")],
    ])("injects no memory block and searches no memory when the chat check is %s", async (_case, memoryChat) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const { ctx, runAction } = makeCtx(Promise.resolve({ memoryEnabled: true }), Promise.resolve(null), NOTES, undefined, memoryChat);

        try {
            const result = await loadRunContext(ctx, args);

            expect(runAction).not.toHaveBeenCalledWith(internal.memory.retrieve.retrieveRelevantMemories, expect.anything());
            expect(result.contextParts.join("\n")).not.toContain("Likes tea");
            expect(result.retrievedMemories).toStrictEqual([]);
            expect(result.systemContext).not.toContain("memories");
        } finally {
            warn.mockRestore();
        }
    });

    it("reads the preferences under the organization the run is in, and under none for a personal run", async () => {
        const preferenceArgs = async (extra: { organizationId?: string | null }): Promise<unknown[]> => {
            const { ctx, runQuery } = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve(null));

            await loadRunContext(ctx, { ...args, ...extra });

            return (runQuery.mock.calls as unknown as [unknown, unknown][])
                .filter(([reference]) => reference === internal.auth.functions.getUserPreferencesQuery)
                .map(([, query]) => query);
        };

        expect(await preferenceArgs({ organizationId: "org-1" })).toEqual([{ organizationId: "org-1", threadId: args.threadId, userId: "u1" }]);
        expect(await preferenceArgs({ organizationId: null })).toEqual([{ threadId: args.threadId, userId: "u1" }]);
        expect(await preferenceArgs({})).toEqual([{ threadId: args.threadId, userId: "u1" }]);
    });

    it("does not search memories for a prompt of two words or fewer", async () => {
        const prefs = deferred<{ memoryEnabled: boolean }>();
        const settings = deferred<{ projectId?: string } | null>();
        const { ctx, runAction } = makeCtx(prefs.promise, settings.promise);

        const loading = loadRunContext(ctx, { ...args, promptText: "thanks again" });

        prefs.resolve({ memoryEnabled: true });
        settings.resolve(null);
        await loading;

        expect(runAction).not.toHaveBeenCalledWith(internal.memory.retrieve.retrieveRelevantMemories, expect.anything());
    });

    it("searches memories for a short prompt that names a time, never for a short one that names none", async () => {
        const searched = async (promptText: string): Promise<boolean> => {
            const prefs = deferred<{ memoryEnabled: boolean }>();
            const settings = deferred<{ projectId?: string } | null>();
            const { ctx, runAction } = makeCtx(prefs.promise, settings.promise);
            const loading = loadRunContext(ctx, { ...args, promptText });

            prefs.resolve({ memoryEnabled: true });
            settings.resolve(null);
            await loading;

            return runAction.mock.calls.some(([reference]) => reference === internal.memory.retrieve.retrieveRelevantMemories);
        };

        // "guten Morgen" greets: its `Morgen` is no tomorrow. "31 February" names a day that does not exist.
        const prompts = ["tomorrow?", "appointments tomorrow?", "morgen?", "thanks again", "guten Morgen", "31 February"];

        expect(await Promise.all(prompts.map(async (text) => await searched(text)))).toEqual([true, true, true, false, false, false]);
    });

    it("starts knowledge retrieval before the preferences and settings are read", async () => {
        const prefs = deferred<{ memoryEnabled: boolean }>();
        const settings = deferred<{ projectId?: string } | null>();
        const { ctx, runAction, runQuery } = makeCtx(prefs.promise, settings.promise);

        const loading = loadRunContext(ctx, args);

        await vi.waitFor(() => {
            expect(runAction).toHaveBeenCalledWith(internal.knowledge.retrieve.search, { query: args.promptText, threadId: "t1", userId: "u1" });
        });
        // Memory is opt-in: nothing is retrieved before the preference is known.
        expect(runAction).not.toHaveBeenCalledWith(internal.memory.retrieve.retrieveRelevantMemories, expect.anything());

        prefs.resolve({ memoryEnabled: true });
        settings.resolve({ projectId: "p1" });

        const result = await loading;

        expect(result.contextParts).toHaveLength(3);
        expect(result.contextParts[0]).toContain("Likes tea");
        expect(result.contextParts[1]).toContain("[1] doc.pdf (passage 3):\nExcerpt");
        expect(result.knowledgeSources).toHaveLength(1);
        expect(result.contextParts[2]).toBe("PROJECT CONTEXT:\nProject notes");
        // Loaded for the run's user under createThread's access rule, not through the owner-only read.
        expect(runQuery).toHaveBeenCalledWith(internal.projects.functions.getProjectContextForRun, { projectId: "p1", userId: "u1" });
        expect(result.retrievedMemories).toStrictEqual([{ memoryId: "m1", score: 0.9 }]);
    });

    it("tells the knowledge search a run was admitted only when the caller says so", async () => {
        const admitted = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve(null));

        await loadRunContext(admitted.ctx, { ...args, admittedRun: true });

        expect(admitted.runAction).toHaveBeenCalledWith(internal.knowledge.retrieve.search, {
            admittedRun: true,
            query: args.promptText,
            threadId: "t1",
            userId: "u1",
        });

        // A headless run (task, trigger, messenger) has no admission: the flag must not appear.
        const headless = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve(null));

        await loadRunContext(headless.ctx, args);

        expect(headless.runAction).toHaveBeenCalledWith(internal.knowledge.retrieve.search, { query: args.promptText, threadId: "t1", userId: "u1" });
        expect(headless.runAction).not.toHaveBeenCalledWith(internal.knowledge.retrieve.search, expect.objectContaining({ admittedRun: true }));
    });

    it("tells the knowledge search which organization the run started in, so its model list can apply, and nothing for a personal run", async () => {
        const inOrganization = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve(null));

        await loadRunContext(inOrganization.ctx, { ...args, organizationId: "org-1" });

        expect(inOrganization.runAction).toHaveBeenCalledWith(internal.knowledge.retrieve.search, {
            organizationId: "org-1",
            query: args.promptText,
            threadId: "t1",
            userId: "u1",
        });

        const personal = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve(null));

        await loadRunContext(personal.ctx, { ...args, organizationId: null });

        expect(personal.runAction).toHaveBeenCalledWith(internal.knowledge.retrieve.search, { query: args.promptText, threadId: "t1", userId: "u1" });
    });

    it("retrieves no memories for a user who has not opted in, and reads no project without one", async () => {
        const { ctx, runAction, runQuery } = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve(null));

        const result = await loadRunContext(ctx, args);

        expect(runAction).not.toHaveBeenCalledWith(internal.memory.retrieve.retrieveRelevantMemories, expect.anything());
        expect(runQuery).not.toHaveBeenCalledWith(internal.projects.functions.getProjectContextForRun, expect.anything());
        expect(result.memoryEnabled).toBe(false);
        expect(result.retrievedMemories).toStrictEqual([]);
    });

    it("reports untrusted context when retrieved knowledge went into the prompt", async () => {
        const { ctx } = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve(null));

        const result = await loadRunContext(ctx, args);

        expect(result.untrustedContext).toBe(true);
    });

    it("reports untrusted context for project context alone", async () => {
        const { ctx } = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve({ projectId: "p1" }));

        const result = await loadRunContext(ctx, { ...args, promptText: undefined });

        expect(result.untrustedContext).toBe(true);
    });

    it("records the project as the person's own, or as another member's when someone else owns it", async () => {
        for (const [byOthers, kind] of [
            [false, "project"],
            [true, "project-shared"],
        ] as const) {
            const { ctx } = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve({ projectId: "p1" }), { ...NOTES, byOthers });
            const result = await loadRunContext(ctx, { ...args, promptText: undefined });

            expect(result.systemContext).toContain(kind);
            expect(result.systemContext).not.toContain(kind === "project" ? "project-shared" : "project");
        }
    });

    it("hands back a project's auto files apart from its context, as untrusted context too", async () => {
        const instructions = [{ content: "Run the script.", description: "How to deploy", id: "d", title: "Deploy" }];
        const { ctx } = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve({ projectId: "p1" }), {
            byOthers: false,
            instructions,
            text: null,
        });

        const result = await loadRunContext(ctx, { ...args, promptText: undefined });

        expect(result.projectInstructions).toStrictEqual(instructions);
        expect(result.contextParts.join("\n")).not.toContain("Deploy");
        expect(result.untrustedContext).toBe(true);
    });

    it("reads the sub-agent role catalog only when the run asks for it", async () => {
        const without = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve(null));
        const asked = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve({ projectId: "p1" }));

        await loadRunContext(without.ctx, args);
        await loadRunContext(asked.ctx, { ...args, roleCatalog: true });

        expect(without.runQuery).not.toHaveBeenCalledWith(internal.sub_agents.role_settings.getRoleCatalogForRun, expect.anything());
        expect(asked.runQuery).toHaveBeenCalledWith(internal.sub_agents.role_settings.getRoleCatalogForRun, { threadId: args.threadId, userId: "u1" });
    });

    it("reports none when nothing was retrieved", async () => {
        const { ctx } = makeCtx(Promise.resolve({ memoryEnabled: false }), Promise.resolve(null));

        const result = await loadRunContext(ctx, { ...args, promptText: undefined });

        expect(result.untrustedContext).toBe(false);
    });
});

describe("learned procedures", () => {
    const rows = [{ _id: "p1", title: "Release the app", whenToUse: "when asked to ship" }];
    const on = Promise.resolve({ learnedSkillsEnabled: true, memoryEnabled: true });
    const listing = { ...args, procedures: true };
    const listed = (ctxMock: ReturnType<typeof makeCtx>) =>
        ctxMock.runQuery.mock.calls.filter(([reference]) => reference === internal.skills.learned_run.listRunProcedures);

    it("lists them in the owner's own chat with both opt-ins on, with the block, the scopes and the taint", async () => {
        const made = makeCtx(
            on,
            Promise.resolve({ botId: "bot-1", projectId: "project-1" } as never),
            { byOthers: false, instructions: [], text: null },
            undefined,
            null,
            rows,
            "bot-1",
        );

        // No prompt text: nothing but the procedures can taint the run.
        const result = await loadRunContext(made.ctx, { ...listing, promptText: undefined });

        expect(result.procedures).toStrictEqual(rows);
        expect(result.proceduresBlock).toContain("- Release the app (id: p1): when asked to ship");
        // The bot's own, the project's own and the user's own, each a whole pair.
        expect(result.procedureScopes).toStrictEqual([
            { botId: "bot-1", projectId: null },
            { botId: null, projectId: "project-1" },
            { botId: null, projectId: null },
        ]);
        expect((listed(made)[0] as unknown[])[1]).toStrictEqual({ scopes: result.procedureScopes, userId: "u1" });
        expect(result.untrustedContext).toBe(true);
        expect(result.systemContext).toContain("learned-procedures");
        expect(result.systemContext).not.toContain("learned-procedures-by-others");
    });

    it("names the list by others' words when one listed procedure was edited from a sign-in not the owner's own", async () => {
        const marked = [...rows, { _id: "p2", editedByImpersonator: true, title: "Pay", whenToUse: "when paying" }];
        const made = makeCtx(on, Promise.resolve(null), NOTES, undefined, null, marked);

        const result = await loadRunContext(made.ctx, { ...listing, promptText: undefined });

        expect(result.systemContext).toContain("learned-procedures-by-others");
        expect(result.systemContext).not.toContain("learned-procedures");
    });

    it("lists none, and reads none, when the run does not ask", async () => {
        const made = makeCtx(on, Promise.resolve(null), NOTES, undefined, null, rows);

        const result = await loadRunContext(made.ctx, args);

        expect(result.procedures).toStrictEqual([]);
        expect(result.proceduresBlock).toBeUndefined();
        expect(listed(made)).toHaveLength(0);
        expect(result.systemContext).not.toContain("learned-procedures");
    });

    it.each([
        ["learned procedures are off", { learnedSkillsEnabled: false, memoryEnabled: true }],
        ["memory is off", { learnedSkillsEnabled: true, memoryEnabled: false }],
        ["learned procedures are not set", { memoryEnabled: true }],
    ])("lists none when %s", async (_name, prefs) => {
        const made = makeCtx(Promise.resolve(prefs), Promise.resolve(null), NOTES, undefined, null, rows);

        const result = await loadRunContext(made.ctx, { ...listing, promptText: undefined });

        expect(result.procedures).toStrictEqual([]);
        expect(listed(made)).toHaveLength(0);
        expect(result.untrustedContext).toBe(false);
    });

    it.each([
        ["shared", "shared"],
        ["a sub-agent's", "background_run"],
        ["unreadable", new Error("shard unavailable")],
    ])("lists none, and reads none, when the chat check says the chat is %s", async (_name, refusal) => {
        // No prompt to search memory with: the chat is checked for this purpose, not inferred from retrieved memories.
        const made = makeCtx(on, Promise.resolve(null), NOTES, undefined, refusal, rows);

        const result = await loadRunContext(made.ctx, { ...listing, promptText: undefined });

        expect(result.procedures).toStrictEqual([]);
        expect(result.proceduresBlock).toBeUndefined();
        expect(listed(made)).toHaveLength(0);
        expect(result.untrustedContext).toBe(false);
    });

    it("asks the chat check once for memory and procedures together", async () => {
        const made = makeCtx(on, Promise.resolve(null), NOTES, undefined, null, rows);

        await loadRunContext(made.ctx, listing);

        expect(made.runQuery.mock.calls.filter(([reference]) => reference === internal.chat.memory_chat.getMemoryChatRefusal)).toHaveLength(1);
    });

    it("lists none, and does not fail the run, when the read fails", async () => {
        const made = makeCtx(on, Promise.resolve(null), NOTES, undefined, null, new Error("boom"));

        const result = await loadRunContext(made.ctx, { ...listing, promptText: undefined });

        expect(result.procedures).toStrictEqual([]);
        expect(result.untrustedContext).toBe(false);
    });

    it("lists none when the user has none saved, and the run is not tainted for it", async () => {
        const made = makeCtx(on, Promise.resolve(null), NOTES, undefined, null, []);

        const result = await loadRunContext(made.ctx, { ...listing, promptText: undefined });

        expect(result.proceduresBlock).toBeUndefined();
        expect(result.untrustedContext).toBe(false);
    });
});

describe(longestContextCharacters, () => {
    it("counts the procedures block a run adds on top of the longer context", () => {
        expect(longestContextCharacters({ contextParts: ["AB"], contextPartsWithoutInstructions: ["A"], proceduresBlock: "XYZ" })).toBe(2 + 3 + 2);
    });

    it("counts the longer of the two kinds, so an Auto route fits whichever the run sends", () => {
        const longer = "PROJECT CONTEXT:\nBe brief.\n\nAlso this.";

        // The text without the list can be the longer: a file the list left no room for.
        expect(longestContextCharacters({ contextParts: ["PROJECT CONTEXT:\nBe brief."], contextPartsWithoutInstructions: [longer, "B"] })).toBe(
            longer.length + 3,
        );
        expect(longestContextCharacters({ contextParts: [longer], contextPartsWithoutInstructions: ["A"] })).toBe(longer.length);
    });
});
