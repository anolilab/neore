/**
 * A person's own choice of servers for a project: kept on their settings row (never the project), set only for a project they can read,
 * validated as server keys, read back to them alone, found by a run through its chat (a sub-agent child's lead included), and erased with
 * the project's owner's account, with the project, and when reset.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const { default: schema } = await import("../schema");
const choice = await import("./tool-choice");
const { readRunProjectId } = await import("./run-project");
const { eraseProjectToolChoiceOf } = await import("./tool-choice-erase");
const { deleteProject } = await import("../agent/projects");
const { deleteUserSettingRows } = await import("../auth/gdpr");
const { connectorServerKey, mcpServerKey } = await import("../bots/tool-selectors");
const { MAX_PROJECT_TOOL_CHOICES, MAX_PROJECT_TOOL_KEYS } = await import("./tool-choice-rules");

const NOT_FOUND_TEXT = /not found/iu;
const KEY_TEXT = /key/iu;
const AT_MOST_TEXT = /at most/iu;
const TOO_MANY_TEXT = /too many/iu;
const UNREADABLE_TEXT = /could not be read/iu;

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;

const DOCS = mcpServerKey("https://docs.example/mcp") ?? "";
const GMAIL = connectorServerKey("gmail") ?? "";

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(read: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(read)) as T;

const insertUser = async () =>
    (await run(
        async (ctx: any) =>
            await ctx.db.insert("user", { createdAt: 0, email: `u${String(Math.random())}@example.com`, emailVerified: true, name: "U", updatedAt: 0 }),
    )) as string;

const insertProject = async (fields: Row = {}): Promise<string> =>
    (await run(async (ctx) => await ctx.db.insert("projects", { createdAt: 0, title: "Billing", userId: ownerId, ...fields }))) as string;

const insertThread = async (fields: Row = {}): Promise<string> =>
    (await run(async (ctx) => await ctx.db.insert("threads", { createdAt: 0, title: "t", updatedAt: 0, userId: ownerId, ...fields }))) as string;

const joinOrganization = async (userId: string, organizationId = "org-a") => {
    await run(async (ctx) => {
        await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId });
    });
};

const set = async (userId: string, projectId: string, serverKeys: string[] | null) =>
    await as(userId).mutation(choice.setProjectToolChoice as never, { projectId, serverKeys } as never);

const get = async (userId: string, projectId: string): Promise<string[] | null> =>
    (await as(userId).query(choice.getProjectToolChoice as never, { projectId } as never)) as string[] | null;

/** An internal query, called as a run calls it: through `ctx.runQuery`. */
const internalQuery = async (function_: unknown, args: Row): Promise<unknown> => await run(async (ctx) => await ctx.runQuery(function_, args));

const stored = async (userId: string): Promise<Record<string, string[]> | undefined> =>
    await run(async (ctx) => {
        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });

        return settings?.projectToolChoices;
    });

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("a person's choice of servers for a project", () => {
    it("is absent until chosen, then keeps the listed servers, and an empty list stays distinct from none", async () => {
        const projectId = await insertProject();

        expect(await get(ownerId, projectId)).toBeNull();

        await set(ownerId, projectId, [DOCS, GMAIL]);
        expect(await get(ownerId, projectId)).toStrictEqual([DOCS, GMAIL]);

        await set(ownerId, projectId, []);
        expect(await get(ownerId, projectId)).toStrictEqual([]);

        await set(ownerId, projectId, null);
        expect(await get(ownerId, projectId)).toBeNull();
        expect(await stored(ownerId)).toStrictEqual({});
    });

    it("is stored on the person's settings, never on the project row", async () => {
        const projectId = await insertProject();

        await set(ownerId, projectId, [DOCS]);

        const project = await run(async (ctx) => await ctx.db.projects.findFirst({ where: { _id: projectId } }));

        expect(JSON.stringify(project)).not.toContain(DOCS);
        expect(await stored(ownerId)).toStrictEqual({ [projectId]: [DOCS] });
    });

    it("is refused for a project the person cannot read, and reads as none", async () => {
        const stranger = await insertUser();
        const projectId = await insertProject();

        await expect(set(stranger, projectId, [DOCS])).rejects.toThrow(NOT_FOUND_TEXT);
        expect(await get(stranger, projectId)).toBeNull();
        expect(await stored(stranger)).toBeUndefined();
    });

    it("is each member's own in a shared project: one's choice never reaches another", async () => {
        const member = await insertUser();

        await joinOrganization(ownerId);
        await joinOrganization(member);

        const projectId = await insertProject({ organizationId: "org-a" });

        await set(member, projectId, [GMAIL]);
        await set(ownerId, projectId, [DOCS]);

        expect(await get(member, projectId)).toStrictEqual([GMAIL]);
        expect(await get(ownerId, projectId)).toStrictEqual([DOCS]);
        expect(await stored(member)).toStrictEqual({ [projectId]: [GMAIL] });
    });

    it("refuses a name, a computer's key and a malformed key, without echoing the key", async () => {
        const projectId = await insertProject();

        for (const bad of ["Docs", "device=abc", "mcp=%", "mcp=https://docs.example/mcp"]) {
            await expect(set(ownerId, projectId, [bad])).rejects.toThrow(KEY_TEXT);
        }

        await expect(set(ownerId, projectId, [`${DOCS}x`.replace("mcp=", "mcp=%zz")])).rejects.not.toThrow(DOCS);
    });

    it("refuses more servers than a project can name", async () => {
        const projectId = await insertProject();
        const many = Array.from({ length: MAX_PROJECT_TOOL_KEYS + 1 }, (_, index) => mcpServerKey(`https://s${String(index)}.example/mcp`) ?? "");

        await expect(set(ownerId, projectId, many)).rejects.toThrow(AT_MOST_TEXT);
    });

    it("refuses a new project past the cap, and makes room from a project that is gone", async () => {
        const projectId = await insertProject();
        const stale = Object.fromEntries(Array.from({ length: MAX_PROJECT_TOOL_CHOICES }, (_, index) => [`gone-${String(index)}`, [DOCS]]));

        await run(async (ctx) => await ctx.db.insert("userSettings", { projectToolChoices: stale, userId: ownerId }));

        // The oldest entries name no project: they go to make room.
        await set(ownerId, projectId, [GMAIL]);

        const after = (await stored(ownerId)) ?? {};

        expect(Object.keys(after)).toHaveLength(MAX_PROJECT_TOOL_CHOICES - 7);
        expect(after[projectId]).toStrictEqual([GMAIL]);
    });

    it("keeps the entry of a live project of another organization the person belongs to, whatever space they are in, when making room", async () => {
        await joinOrganization(ownerId, "org-b");

        const otherSpace = await insertProject({ organizationId: "org-b", userId: await insertUser() });
        const projectId = await insertProject();
        const entries: Record<string, string[]> = { [otherSpace]: [DOCS] };

        for (let index = 0; index < MAX_PROJECT_TOOL_CHOICES - 1; index += 1) {
            entries[`gone-${String(index)}`] = [DOCS];
        }

        await run(async (ctx) => await ctx.db.insert("userSettings", { projectToolChoices: entries, userId: ownerId }));

        await set(ownerId, projectId, [GMAIL]);

        const after = (await stored(ownerId)) ?? {};

        // The seven entries of projects that are gone made room for the new one; the live one in the other space did not.
        expect(after[otherSpace]).toStrictEqual([DOCS]);
        expect(after[projectId]).toStrictEqual([GMAIL]);
        expect(Object.keys(after)).toHaveLength(MAX_PROJECT_TOOL_CHOICES - 6);
    });

    it("refuses a project past the cap when its oldest entries are live ones", async () => {
        const projectId = await insertProject();
        const live: Record<string, string[]> = {};

        for (let index = 0; index < 8; index += 1) {
            live[await insertProject()] = [DOCS];
        }

        for (let index = 0; index < MAX_PROJECT_TOOL_CHOICES - 8; index += 1) {
            live[`gone-${String(index)}`] = [DOCS];
        }

        await run(async (ctx) => await ctx.db.insert("userSettings", { projectToolChoices: live, userId: ownerId }));

        await expect(set(ownerId, projectId, [GMAIL])).rejects.toThrow(TOO_MANY_TEXT);
    });
});

describe("an entry for a project the person can no longer read", () => {
    /** An entry for a project someone else owns, in no organization the person is in: they hold the entry but cannot read the project. */
    const strandedEntry = async (): Promise<string> => {
        const other = await insertUser();
        const projectId = await insertProject({ userId: other });

        await run(async (ctx) => await ctx.db.insert("userSettings", { projectToolChoices: { [projectId]: [DOCS] }, userId: ownerId }));

        return projectId;
    };

    it("can still be reset, with no access to the project, but not set", async () => {
        const projectId = await strandedEntry();

        await expect(set(ownerId, projectId, [GMAIL])).rejects.toThrow(NOT_FOUND_TEXT);

        await set(ownerId, projectId, null);

        expect(await stored(ownerId)).toStrictEqual({});
    });

    it("blocks no app call that names no chat, while a live entry does", async () => {
        const projectId = await strandedEntry();

        expect(await internalQuery(choice.hasProjectToolChoice, { userId: ownerId })).toBe(false);

        const mine = await insertProject();

        await set(ownerId, mine, [DOCS]);

        expect(await internalQuery(choice.hasProjectToolChoice, { userId: ownerId })).toBe(true);

        await set(ownerId, mine, null);
        await set(ownerId, projectId, null);

        expect(await internalQuery(choice.hasProjectToolChoice, { userId: ownerId })).toBe(false);
    });

    it("counts none of any number of stale entries as a live choice, and the one live entry among them", async () => {
        const stale = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`gone-${String(index)}`, [DOCS]]));

        await run(async (ctx) => await ctx.db.insert("userSettings", { projectToolChoices: stale, userId: ownerId }));

        expect(await internalQuery(choice.hasProjectToolChoice, { userId: ownerId })).toBe(false);

        // The live entry sits past the first batch that is looked up.
        const mine = await insertProject();

        await run(async (ctx) => {
            const row = await ctx.db.userSettings.findFirst({ where: { userId: ownerId } });

            await ctx.db.patch("userSettings", row._id, { projectToolChoices: { ...stale, [mine]: [DOCS] } });
        });

        expect(await internalQuery(choice.hasProjectToolChoice, { userId: ownerId })).toBe(true);
    });

    it("counts an organization project's entry while the person is a member, and not once they have left", async () => {
        const member = await insertUser();

        await joinOrganization(ownerId);
        await joinOrganization(member);

        const projectId = await insertProject({ organizationId: "org-a" });

        await set(member, projectId, [DOCS]);
        expect(await internalQuery(choice.hasProjectToolChoice, { userId: member })).toBe(true);

        await run(async (ctx) => {
            const row = await ctx.db.member.findFirst({ where: { organizationId: "org-a", userId: member } });

            await ctx.db.delete("member", row._id);
        });

        expect(await internalQuery(choice.hasProjectToolChoice, { userId: member })).toBe(false);
    });
});

describe("what a run reads", () => {
    it("reads the person's own keys for a project, and whether they keep any choice", async () => {
        const projectId = await insertProject();

        expect(await internalQuery(choice.hasProjectToolChoice, { userId: ownerId })).toBe(false);

        await set(ownerId, projectId, [DOCS]);

        expect(await internalQuery(choice.getProjectToolKeys, { projectId, userId: ownerId })).toStrictEqual([DOCS]);
        expect(await internalQuery(choice.getProjectToolKeys, { projectId: "other", userId: ownerId })).toBeNull();
        expect(await internalQuery(choice.hasProjectToolChoice, { userId: ownerId })).toBe(true);
        expect(await internalQuery(choice.getProjectToolKeys, { projectId, userId: await insertUser() })).toBeNull();
    });

    describe("for a project the server named (a task's own)", () => {
        const keysOf = async (projectId: string, userId = ownerId) => await internalQuery(choice.getProjectToolKeys, { mustExist: true, projectId, userId });

        it("keeps the saved choice while the project lives, and none made while it lives", async () => {
            const projectId = await insertProject();

            expect(await keysOf(projectId)).toBeNull();

            await set(ownerId, projectId, [DOCS]);

            expect(await keysOf(projectId)).toStrictEqual([DOCS]);
        });

        it("answers no external server once the project is deleted, its choice erased with it", async () => {
            const projectId = await insertProject();

            await set(ownerId, projectId, [DOCS]);
            await run(async (ctx) => await ctx.runMutation(deleteProject, { projectId }));

            expect(await stored(ownerId)).toStrictEqual({});
            expect(await keysOf(projectId)).toStrictEqual([]);
            // Without the flag (a chat's own project) an absent choice still reads as none made.
            expect(await internalQuery(choice.getProjectToolKeys, { projectId, userId: ownerId })).toBeNull();
        });

        it("answers no external server for an id that is no project", async () => {
            expect(await keysOf("not-a-project")).toStrictEqual([]);
        });

        it("keeps the saved choice of a live project the person cannot read, which is not a deleted one", async () => {
            const stranger = await insertUser();
            const projectId = await insertProject({ userId: stranger });

            await set(ownerId, await insertProject(), [GMAIL]);
            await run(async (ctx) => {
                const settings = await ctx.db.userSettings.findFirst({ where: { userId: ownerId } });

                await ctx.db.patch("userSettings", settings!._id, { projectToolChoices: { ...settings!.projectToolChoices, [projectId]: [DOCS] } });
            });

            expect(await keysOf(projectId)).toStrictEqual([DOCS]);
        });

        it("keeps a live organization project's choice when its owner is another member, whatever space the person is in", async () => {
            const colleague = await insertUser();

            await joinOrganization(ownerId);
            await joinOrganization(colleague);

            const projectId = await insertProject({ organizationId: "org-a", userId: colleague });

            await set(ownerId, projectId, [DOCS]);

            expect(await keysOf(projectId)).toStrictEqual([DOCS]);
        });
    });

    it("lists a person's saved servers by name and address only, and fails rather than answering none", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("aiUserPreferences", {
                    mcpServers: [
                        {
                            enabled: true,
                            headers: [{ key: "Authorization", value: "Bearer secret-value" }],
                            name: "Docs",
                            protocol: "http",
                            url: "https://docs.example/mcp",
                        },
                        { enabled: false, name: "Off", protocol: "http", url: "https://off.example/mcp" },
                    ],
                    userId: ownerId,
                }),
        );

        const listed = await internalQuery(choice.getSavedServerList, { userId: ownerId });

        expect(listed).toStrictEqual([
            { name: "Docs", url: "https://docs.example/mcp" },
            { name: "Off", url: "https://off.example/mcp" },
        ]);
        expect(JSON.stringify(listed)).not.toContain("secret-value");
        expect(await internalQuery(choice.getSavedServerList, { userId: await insertUser() })).toStrictEqual([]);
    });

    it("finds a chat's project from the chat, and none for a chat with no project", async () => {
        const projectId = await insertProject();
        const inProject = await insertThread({ projectId });
        const alone = await insertThread();

        expect(await run(async (ctx) => await readRunProjectId(ctx, inProject))).toBe(projectId);
        expect(await run(async (ctx) => await readRunProjectId(ctx, alone))).toBeNull();
    });

    it("finds a sub-agent child's project in its lead's chat, through a nested chain", async () => {
        const projectId = await insertProject();
        const lead = await insertThread({ projectId });
        const child = await insertThread();
        const grandchild = await insertThread();

        await run(async (ctx) => {
            await ctx.db.insert("threadRelationships", { branchType: "subagent", createdAt: 0, parentThreadId: lead, threadId: child, userId: ownerId });
            await ctx.db.insert("threadRelationships", { branchType: "subagent", createdAt: 0, parentThreadId: child, threadId: grandchild, userId: ownerId });
        });

        expect(await run(async (ctx) => await readRunProjectId(ctx, child))).toBe(projectId);
        expect(await run(async (ctx) => await readRunProjectId(ctx, grandchild))).toBe(projectId);
    });

    it("throws for a chat it cannot read, so a run keeps no external server", async () => {
        await expect(run(async (ctx) => await readRunProjectId(ctx, "no-such-thread"))).rejects.toThrow(UNREADABLE_TEXT);
    });
});

describe("erasure", () => {
    it("goes with the person's settings", async () => {
        const projectId = await insertProject();

        await set(ownerId, projectId, [DOCS]);
        await run(async (ctx) => {
            await deleteUserSettingRows(ctx, ownerId);
        });

        expect(await stored(ownerId)).toBeUndefined();
        expect(await internalQuery(choice.hasProjectToolChoice, { userId: ownerId })).toBe(false);
    });

    it("goes with the project, for its owner, and leaves the other entries", async () => {
        const gone = await insertProject();
        const kept = await insertProject();

        await set(ownerId, gone, [DOCS]);
        await set(ownerId, kept, [GMAIL]);
        await run(async (ctx) => {
            await eraseProjectToolChoiceOf(ctx, ownerId, gone);
        });

        expect(await stored(ownerId)).toStrictEqual({ [kept]: [GMAIL] });
    });

    it("goes when the project is deleted", async () => {
        const doomed = await insertProject();
        const kept = await insertProject();

        await set(ownerId, doomed, [DOCS]);
        await set(ownerId, kept, [GMAIL]);
        await run(async (ctx) => await ctx.runMutation(deleteProject, { projectId: doomed }));

        expect(await stored(ownerId)).toStrictEqual({ [kept]: [GMAIL] });
    });
});
