/**
 * Suggested changes to a project's rule files: the owner sets the level and decides, a member offers, a suggestion is bound to one
 * file, and an accept goes through the owner's own save.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { eraseProposalsOfProject, sweepContentProposals, voidItemProposals, voidUntakenProposals } from "../content-proposals/jobs";
import { CLAIM_TTL_MS, PENDING_TTL_MS } from "../content-proposals/limits";
import { compareStrings } from "../lib/collections";
import { updateProject } from "../agent/projects";
import { collectOwnedProjectsForExport } from "./gdpr";
import { systemDb } from "../lib/rls/scope";
import schema from "../schema";
import { eraseSharingEventsOfProject } from "../sharing-history/gdpr";
import { listProjectRuleFiles, setProjectRuleFiles, setRuleFileOrgAccess } from "./functions";
import { DELETION_MARKER_URL } from "./repositories";
import { createRuleFileProposal, decideRuleFileProposal, getRuleFileProposal, listRuleFileProposals } from "./rule-file-proposals";

const { cleaned, impersonation, meanwhile, organizations, sessionFrom } = vi.hoisted(() => {
    const memberOf = new Map<string, { id: string; role: string }>();
    const acting: { by: string | undefined } = { by: undefined };

    // What someone else does between a read and the write that follows it, once.
    const between: { recorded?: (ctx: any) => Promise<unknown>; settle?: (ctx: any) => Promise<unknown> } = {};

    // What the database holds once the history cleanup has run.
    const afterCleanup: { events?: any[]; proposals?: any[] } = {};

    return {
        cleaned: afterCleanup,
        impersonation: acting,
        meanwhile: between,
        organizations: memberOf,
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: memberOf.get(userId) ?? null, id: userId, impersonatedBy: acting.by, isAdmin: false, plan: "premium", userId }
                : null;
        },
    };
});

// The harness's identities carry no session row: only an admin acting as the person is a sign-in not their own here.
vi.mock("../auth/lib/caller-session", async (importOriginal) => {
    return { ...(await importOriginal<Record<string, unknown>>()), callerSessionNotOwn: async () => impersonation.by !== undefined };
});
vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../content-proposals/rows", async (importOriginal) => {
    const original = await importOriginal<typeof import("../content-proposals/rows")>();

    return {
        ...original,
        recordProposalEvent: async (...args: Parameters<typeof original.recordProposalEvent>) => {
            await original.recordProposalEvent(...args);

            if (args[2].kind !== "proposal.requested") {
                return;
            }

            const write = meanwhile.recorded;

            meanwhile.recorded = undefined;
            await write?.(args[0]);
        },
        settleProposal: async (...args: Parameters<typeof original.settleProposal>) => {
            const write = meanwhile.settle;

            meanwhile.settle = undefined;
            await write?.(args[0]);

            return await original.settleProposal(...args);
        },
    };
});

vi.mock("../sharing-history/record", async (importOriginal) => {
    const original = await importOriginal<typeof import("../sharing-history/record")>();

    return {
        ...original,
        removeProposalEvents: async (...args: Parameters<typeof original.removeProposalEvents>) => {
            await original.removeProposalEvents(...args);

            const db = systemDb<any>(args[0]);
            const events = await db.sharingEvents.findMany({ consistency: "primary" });
            const proposals = await db.contentProposals.findMany({ consistency: "primary" });

            cleaned.events = events.page;
            cleaned.proposals = proposals.page;
        },
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const NOW = 1_900_000_000_000;
const OWNER = "user-owner";
const MEMBER = "user-member";
const OTHER = "user-other";
const ADMIN = "user-admin";
const OUTSIDER = "user-outsider";
const ORG = "org-1";

const STYLE = { content: "Use tabs.", id: "style", mode: "always" as const, title: "Style" };
const TESTS = { content: "Write tests.", id: "tests", mode: "always" as const, title: "Tests" };

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body as never);
const as = (userId: string) => harness.withIdentity({ userId } as never);
const call = async (userId: string, procedure: unknown, args: Record<string, unknown>): Promise<any> => {
    vi.setSystemTime(Date.now() + 1000);

    return await as(userId).mutation(procedure as never, args as never);
};
const read = async (userId: string, procedure: unknown, args: Record<string, unknown>): Promise<any> =>
    await as(userId).query(procedure as never, args as never);
const internal = async (procedure: unknown, args: Record<string, unknown> = {}): Promise<any> =>
    await run(async (ctx) => await ctx.runMutation(procedure, args));
const stored = async (table: string, id: string): Promise<any> => await run(async (ctx) => await ctx.db.get(table, id));
const rows = async (table: "contentProposalBodies" | "contentProposals" | "sharingEvents"): Promise<any[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({});

        return page;
    });

const files = async (projectId: string): Promise<any[]> => {
    const list = await read(OWNER, listProjectRuleFiles, { projectId });

    return list.files;
};

const contents = async (projectId: string): Promise<string[][]> => {
    const list = await files(projectId);

    return list.map((file) => [file.id, file.content]);
};
const fileIds = async (projectId: string): Promise<string[]> => {
    const list = await files(projectId);

    return list.map((file) => file.id);
};
const fileAt = async (projectId: string, index: number): Promise<any> => {
    const list = await files(projectId);

    return list[index];
};

const save = async (projectId: string, ruleFiles: object[]): Promise<void> => {
    const { revision } = await read(OWNER, listProjectRuleFiles, { projectId });

    await call(OWNER, setProjectRuleFiles, { projectId, revision, ruleFiles });
};

/** A project of the organization with two rule files, taking suggestions. */
const project = async (fields: Record<string, unknown> = {}): Promise<string> => {
    const projectId = await run(
        async (ctx) => await ctx.db.insert("projects", { createdAt: NOW, organizationId: ORG, title: "P", updatedAt: NOW, userId: OWNER, ...fields }),
    );

    await save(projectId, [STYLE, TESTS]);
    await call(OWNER, setRuleFileOrgAccess, { access: "suggest", projectId });

    return projectId;
};

const replace = async (projectId: string, content: string, userId = MEMBER, file = STYLE): Promise<string> =>
    await call(userId, createRuleFileProposal, { base: file, file: { ...file, content }, fileId: file.id, op: "replace", projectId });

const decide = async (userId: string, proposalId: string, decision: string): Promise<string> => {
    const { status } = await call(userId, decideRuleFileProposal, { decision, proposalId });

    return status;
};

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    impersonation.by = undefined;
    meanwhile.recorded = undefined;
    meanwhile.settle = undefined;
    cleaned.events = undefined;
    cleaned.proposals = undefined;
    organizations.clear();
    harness = lunoraTest(schema as never);

    for (const [userId, role] of [
        [OWNER, "member"],
        [MEMBER, "member"],
        [OTHER, "member"],
        [ADMIN, "admin"],
    ] as const) {
        organizations.set(userId, { id: ORG, role });
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: NOW, organizationId: ORG, role, userId }));
    }

    organizations.set(OUTSIDER, { id: "org-2", role: "owner" });
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("the level", () => {
    it("is part of the owner's export", async () => {
        const projectId = await project();
        const exported = await run(async (ctx) => await ctx.runQuery(collectOwnedProjectsForExport, { userId: OWNER }));

        expect(exported.projects).toMatchObject([{ projectId, ruleFileOrgAccess: "suggest" }]);
    });

    it("is the owner's alone, of an organization project, and records each change once", async () => {
        const projectId = await project();
        const personal = await run(async (ctx) => await ctx.db.insert("projects", { createdAt: NOW, title: "Mine", updatedAt: NOW, userId: OWNER }));

        for (const userId of [MEMBER, ADMIN, OUTSIDER]) {
            await expect(call(userId, setRuleFileOrgAccess, { access: "view", projectId })).rejects.toThrow("Project not found");
        }

        await expect(call(OWNER, setRuleFileOrgAccess, { access: "suggest", projectId: personal })).rejects.toThrow("Only a project of an organization");

        await call(OWNER, setRuleFileOrgAccess, { access: "suggest", projectId });
        await call(OWNER, setRuleFileOrgAccess, { access: "none", projectId });

        expect(await stored("projects", projectId)).toMatchObject({ ruleFileOrgAccess: "none" });

        const events = await rows("sharingEvents");

        expect(events.map((event) => [event.kind, event.levelFrom, event.levelTo, event.projectId])).toStrictEqual([
            ["ruleFile.access_changed", "none", "suggest", projectId],
            ["ruleFile.access_changed", "suggest", "none", projectId],
        ]);

        impersonation.by = "user-support";

        await expect(call(OWNER, setRuleFileOrgAccess, { access: "view", projectId })).rejects.toThrow("impersonating");
    });

    it("tells a member what they may do with the files, and never lets them save", async () => {
        const projectId = await project();

        await expect(read(MEMBER, listProjectRuleFiles, { projectId })).resolves.toMatchObject({ access: "suggest", canEdit: false, canSuggest: true });
        await expect(read(OWNER, listProjectRuleFiles, { projectId })).resolves.toMatchObject({ canEdit: true, canSuggest: false });

        const personal = await run(async (ctx) => await ctx.db.insert("projects", { createdAt: NOW, title: "Mine", updatedAt: NOW, userId: OWNER }));

        await expect(read(OWNER, listProjectRuleFiles, { projectId: personal })).resolves.not.toHaveProperty("access");
        await expect(call(MEMBER, setProjectRuleFiles, { projectId, revision: "x", ruleFiles: [] })).rejects.toThrow("Project not found");
    });
});

describe("offering a suggestion", () => {
    it("is for a member of the project's organization at level suggest", async () => {
        const projectId = await project();

        await expect(replace(projectId, "x", OWNER)).rejects.toThrow("does not take rule-file suggestions");
        await expect(replace(projectId, "x", OUTSIDER)).rejects.toThrow("Project not found");
        await call(OWNER, setRuleFileOrgAccess, { access: "view", projectId });
        await expect(replace(projectId, "x")).rejects.toThrow("does not take rule-file suggestions");
    });

    it("refuses a change of nothing, a file that is not there, one that already is, and a limit the save would refuse", async () => {
        const projectId = await project();

        await expect(replace(projectId, STYLE.content)).rejects.toThrow("changes nothing");
        await expect(replace(projectId, "x", MEMBER, { ...STYLE, id: "gone" })).rejects.toThrow("changed meanwhile");
        await expect(call(MEMBER, createRuleFileProposal, { file: STYLE, fileId: "style", op: "add", projectId })).rejects.toThrow("changed meanwhile");
        await expect(
            call(MEMBER, createRuleFileProposal, { base: STYLE, file: { ...STYLE, globs: [], mode: "glob" }, fileId: "style", op: "replace", projectId }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "A rule file applied by pattern needs 1 to 10 patterns" });
        expect(await rows("contentProposals")).toStrictEqual([]);
    });

    it("never reaches the legacy text the owner has not saved into the list", async () => {
        const projectId = await run(
            async (ctx) =>
                await ctx.db.insert("projects", {
                    context: "Old instructions.",
                    createdAt: NOW,
                    organizationId: ORG,
                    ruleFileOrgAccess: "suggest",
                    title: "Old",
                    updatedAt: NOW,
                    userId: OWNER,
                }),
        );

        await expect(call(MEMBER, createRuleFileProposal, { fileId: "context", op: "remove", projectId })).rejects.toThrow("once the owner has saved");

        // Another file beside it can be suggested, and accepting it leaves the legacy text where it is.
        const id = await call(MEMBER, createRuleFileProposal, { file: TESTS, fileId: "tests", op: "add", projectId });

        await expect(decide(OWNER, id, "accept")).resolves.toBe("accepted");
        expect(await stored("projects", projectId)).toMatchObject({ context: "Old instructions." });
        await expect(fileIds(projectId)).resolves.toStrictEqual(["context", "tests"]);
    });
});

describe("a suggestion's starting point", () => {
    it("refuses a change written against an older file", async () => {
        const projectId = await project();

        await save(projectId, [{ ...STYLE, content: "The owner's." }, TESTS]);

        await expect(replace(projectId, "Use spaces.")).rejects.toThrow("changed meanwhile");
        await expect(call(MEMBER, createRuleFileProposal, { base: STYLE, fileId: "style", op: "remove", projectId })).rejects.toThrow("changed meanwhile");
    });

    it("takes suggestions against the carried file once the owner saved it", async () => {
        const projectId = await run(
            async (ctx) =>
                await ctx.db.insert("projects", {
                    context: "Old instructions.",
                    createdAt: NOW,
                    organizationId: ORG,
                    title: "Old",
                    updatedAt: NOW,
                    userId: OWNER,
                }),
        );
        const listed = await files(projectId);

        await save(projectId, listed);
        await call(OWNER, setRuleFileOrgAccess, { access: "suggest", projectId });

        const [carried] = await files(projectId);
        const id = await call(MEMBER, createRuleFileProposal, {
            base: carried,
            file: { ...carried, content: "New instructions." },
            fileId: carried.id,
            op: "replace",
            projectId,
        });

        await expect(decide(OWNER, id, "accept")).resolves.toBe("accepted");
        await expect(contents(projectId)).resolves.toStrictEqual([[carried.id, "New instructions."]]);
    });

    it("leaves one being applied alone", async () => {
        const projectId = await project();
        const id = await replace(projectId, "Use spaces.");

        await run(async (ctx) => await ctx.db.patch("contentProposals", id, { claimedAt: Date.now() }));

        await expect(replace(projectId, "Use two spaces.")).rejects.toThrow("being applied");
        expect(await stored("contentProposals", id)).toMatchObject({ status: "pending" });
    });

    it("takes no decision once the owner lowers the level, or the project moved through its own update", async () => {
        const lowered = await project();
        const first = await replace(lowered, "a");

        await call(OWNER, setRuleFileOrgAccess, { access: "view", projectId: lowered });

        await expect(decide(OWNER, first, "accept")).resolves.toBe("void");

        const movedProject = await project();

        await run(async (ctx) => await ctx.runMutation(updateProject, { patch: { organizationId: "org-2" }, projectId: movedProject }));

        expect(await stored("projects", movedProject)).toMatchObject({ ruleFileOrgAccess: "none" });
    });
});

describe("deciding", () => {
    it("is the owner's alone; a member sees only their own", async () => {
        const projectId = await project();
        const mine = await replace(projectId, "mine");
        const theirs = await replace(projectId, "theirs", OTHER);
        const listed = async (userId: string) => {
            const page = await read(userId, listRuleFileProposals, { projectId });

            return page.map((row: any) => row.id);
        };

        expect(await listed(OWNER)).toStrictEqual([theirs, mine]);
        expect(await listed(MEMBER)).toStrictEqual([mine]);
        expect(await listed(ADMIN)).toStrictEqual([]);
        await expect(listed(OUTSIDER)).rejects.toThrow("Project not found");
        await expect(read(MEMBER, getRuleFileProposal, { proposalId: theirs })).rejects.toThrow("Suggestion not found");
        await expect(read(ADMIN, getRuleFileProposal, { proposalId: theirs })).rejects.toThrow("Suggestion not found");
        await expect(read(OWNER, getRuleFileProposal, { proposalId: theirs })).resolves.toMatchObject({
            canDecide: true,
            current: { content: STYLE.content },
            stale: false,
            suggestion: { file: { content: "theirs" } },
        });
        await expect(decide(ADMIN, mine, "accept")).rejects.toThrow("Suggestion not found");
        await expect(decide(MEMBER, mine, "accept")).rejects.toThrow("Only the project's owner");
    });

    it("applies an accepted change through the save, keeping the order", async () => {
        const projectId = await project();
        const id = await replace(projectId, "Use spaces.");

        await expect(decide(OWNER, id, "accept")).resolves.toBe("accepted");
        await expect(contents(projectId)).resolves.toStrictEqual([
            ["style", "Use spaces."],
            ["tests", TESTS.content],
        ]);
        await expect(decide(OWNER, id, "accept")).rejects.toThrow("already decided");
    });

    it("marks the project as holding another member's words once one of their changes is accepted, and not for the owner's own save", async () => {
        const projectId = await project();
        const byOthersAt = async () =>
            ((await harness.run(async (ctx: any) => await ctx.db.projects.findFirst({ where: { _id: projectId } }))) as { ruleFilesByOthersAt?: number })
                .ruleFilesByOthersAt;

        await save(projectId, [{ ...STYLE, content: "The owner's." }, TESTS]);
        await expect(byOthersAt()).resolves.toBeUndefined();

        const id = await replace(projectId, "Use spaces.", MEMBER, { ...STYLE, content: "The owner's." });

        await expect(byOthersAt()).resolves.toBeUndefined();
        await expect(decide(OWNER, id, "accept")).resolves.toBe("accepted");
        await expect(byOthersAt()).resolves.toEqual(expect.any(Number));
    });

    it("adds and removes a file", async () => {
        const projectId = await project();
        const added = await call(MEMBER, createRuleFileProposal, { file: { ...STYLE, id: "new", title: "New" }, fileId: "new", op: "add", projectId });
        const removed = await call(MEMBER, createRuleFileProposal, { base: TESTS, fileId: "tests", op: "remove", projectId });

        await expect(decide(OWNER, added, "accept")).resolves.toBe("accepted");
        await expect(decide(OWNER, removed, "accept")).resolves.toBe("accepted");
        await expect(fileIds(projectId)).resolves.toStrictEqual(["style", "new"]);
    });

    it("is not stale for a change to another file, and is for a change to the same one", async () => {
        const projectId = await project();
        const id = await replace(projectId, "Use spaces.");

        await save(projectId, [STYLE, { ...TESTS, content: "More tests." }]);

        await expect(read(OWNER, getRuleFileProposal, { proposalId: id })).resolves.toMatchObject({ stale: false });
        await expect(decide(OWNER, id, "accept")).resolves.toBe("accepted");
        await expect(fileAt(projectId, 1)).resolves.toMatchObject({ content: "More tests." });

        const second = await replace(projectId, "Use two spaces.", MEMBER, { ...STYLE, content: "Use spaces." });

        await save(projectId, [{ ...STYLE, content: "The owner's." }, TESTS]);

        await expect(decide(OWNER, second, "accept")).resolves.toBe("stale");
        await expect(fileAt(projectId, 0)).resolves.toMatchObject({ content: "The owner's." });
    });

    it("answers stale for an added file whose id has since been taken", async () => {
        const projectId = await project();
        const id = await call(MEMBER, createRuleFileProposal, { file: { ...STYLE, id: "new", title: "New" }, fileId: "new", op: "add", projectId });

        await save(projectId, [STYLE, TESTS, { ...TESTS, id: "new", title: "Taken" }]);

        await expect(decide(OWNER, id, "accept")).resolves.toBe("stale");
    });

    it("refuses while the project is being deleted, and keeps the suggestion decidable", async () => {
        const projectId = await project();
        const id = await replace(projectId, "Use spaces.");

        await run(
            async (ctx) =>
                await ctx.db.insert("projectRepositories", {
                    createdAt: Date.now(),
                    deletingAt: Date.now(),
                    projectId,
                    url: DELETION_MARKER_URL,
                    userId: OWNER,
                }),
        );

        await expect(decide(OWNER, id, "accept")).rejects.toThrow("Project not found");
        expect(await stored("contentProposals", id)).toMatchObject({ claimedAt: 0, status: "pending" });
    });

    it.each(["accept", "reject", "withdraw"])("finishes an accept that wrote the file and stopped, whatever is asked next: %s", async (decision) => {
        const projectId = await project();
        const id = await replace(projectId, "Use spaces.");

        await run(async (ctx) => await ctx.db.patch("contentProposals", id, { claimedAt: Date.now() }));
        await save(projectId, [{ ...STYLE, content: "Use spaces." }, TESTS]);
        vi.setSystemTime(Date.now() + CLAIM_TTL_MS + 1000);

        await expect(decide(decision === "withdraw" ? MEMBER : OWNER, id, decision)).resolves.toBe("accepted");
        expect(await stored("contentProposals", id)).toMatchObject({ status: "accepted" });
    });

    it("voids a suggestion when the project moved to another organization", async () => {
        const projectId = await project();
        const id = await replace(projectId, "Use spaces.");

        await run(async (ctx) => await ctx.db.patch("projects", projectId, { organizationId: "org-2" }));

        await expect(decide(OWNER, id, "accept")).resolves.toBe("void");
    });

    it("applies none from an earlier period that the owner decides before the void has run", async () => {
        const projectId = await project();
        const old = await replace(projectId, "Use spaces.");
        const claimed = await replace(projectId, "Use two spaces.", OTHER);

        // One an accept left claimed: the void passes it over, and it must not come back with the next period either.
        await run(async (ctx) => await ctx.db.patch("contentProposals", claimed, { claimedAt: Date.now() }));
        await call(OWNER, setRuleFileOrgAccess, { access: "view", projectId });
        await call(OWNER, setRuleFileOrgAccess, { access: "suggest", projectId });
        vi.setSystemTime(Date.now() + CLAIM_TTL_MS + 1000);

        await expect(decide(OWNER, old, "accept")).resolves.toBe("void");
        await expect(decide(OWNER, claimed, "accept")).resolves.toBe("void");
        await expect(decide(OWNER, await replace(projectId, "Use spaces."), "accept")).resolves.toBe("accepted");
    });

    it("carries no suggestion over to a new period at suggest", async () => {
        const projectId = await project();
        const old = await replace(projectId, "Use spaces.");

        // Lowered without its job having run, then offered again by the owner.
        await run(async (ctx) => await ctx.db.patch("projects", projectId, { ruleFileOrgAccess: "view" }));
        await call(OWNER, setRuleFileOrgAccess, { access: "suggest", projectId });
        const queued = harness.scheduler.list().findLast((job) => job.functionPath?.includes("voidItemProposals"));
        const fresh = await replace(projectId, "Use two spaces.", OTHER);

        await internal(voidItemProposals, queued?.args as Record<string, unknown>);

        expect(await stored("contentProposals", old)).toMatchObject({ status: "void" });
        expect(await stored("contentProposals", fresh)).toMatchObject({ status: "pending" });
    });

    it("voids in the daily walk what a project no longer takes, and leaves the rest", async () => {
        const left = await project();
        const taken = await project();
        const stranded = await replace(left, "Use spaces.");
        const kept = await replace(taken, "Use spaces.", OTHER);

        // Written straight to the row: no job was queued.
        await run(async (ctx) => await ctx.db.patch("projects", left, { ruleFileOrgAccess: "view" }));
        await internal(voidUntakenProposals);

        expect(await stored("contentProposals", stranded)).toMatchObject({ status: "void" });
        expect(await stored("contentProposals", kept)).toMatchObject({ status: "pending" });
    });

    it("adds no replacement when an accept claims the earlier one first", async () => {
        const projectId = await project();
        const id = await replace(projectId, "Use spaces.");

        meanwhile.settle = async (ctx) => await ctx.db.patch("contentProposals", id, { claimedAt: Date.now() });

        await expect(replace(projectId, "Use two spaces.")).rejects.toThrow("is being applied");
        expect(await rows("contentProposals")).toHaveLength(1);
    });

    it.each([
        ["void", "reject", async (projectId: string) => await run(async (ctx) => await ctx.db.patch("projects", projectId, { ruleFileOrgAccess: "view" }))],
        ["expired", "reject", async () => vi.setSystemTime(Date.now() + PENDING_TTL_MS + 1000)],
        ["stale", "accept", async (projectId: string) => await save(projectId, [{ ...STYLE, content: "Moved." }, TESTS])],
    ] as const)("reports no %s decision when someone else decided first", async (_outcome, decision, arrange) => {
        const projectId = await project();
        const id = await replace(projectId, "Use spaces.");

        await arrange(projectId);
        meanwhile.settle = async (ctx) => await ctx.db.patch("contentProposals", id, { status: "withdrawn" });

        await expect(decide(OWNER, id, decision)).rejects.toThrow("already decided");
    });

    it("voids in the daily walk one whose project moved, and keeps the mark of one already written", async () => {
        const moved = await project();
        const written = await project();
        const stranded = await replace(moved, "Use spaces.");
        const applied = await replace(written, "Use spaces.", OTHER);

        await run(async (ctx) => await ctx.db.patch("projects", moved, { organizationId: "org-2" }));
        // An accept that claimed it, wrote the file and stopped; the owner lowered the level afterwards.
        await run(async (ctx) => await ctx.db.patch("contentProposals", applied, { claimedAt: Date.now() }));
        await save(written, [{ ...STYLE, content: "Use spaces." }, TESTS]);
        await run(async (ctx) => await ctx.db.patch("projects", written, { ruleFileOrgAccess: "view" }));
        vi.setSystemTime(Date.now() + CLAIM_TTL_MS + 1000);
        await internal(voidUntakenProposals);

        expect(await stored("contentProposals", stranded)).toMatchObject({ status: "void" });
        expect(await stored("contentProposals", applied)).toMatchObject({ status: "accepted" });
    });

    it("expires a suggestion nobody decided", async () => {
        const projectId = await project();
        const id = await replace(projectId, "Use spaces.");

        vi.setSystemTime(Date.now() + PENDING_TTL_MS + 1000);
        await internal(sweepContentProposals);

        expect(await stored("contentProposals", id)).toMatchObject({ status: "expired" });
    });
});

describe("deleting a project", () => {
    it("keeps nothing of a suggestion made while the project was being deleted, its history included", async () => {
        const projectId = await project();

        await replace(projectId, "Use two spaces.");

        // The owner's delete, from another shard, landing once this member's writes are done. It goes past the policy of the
        // member's own handle.
        meanwhile.recorded = async (ctx) => await systemDb<any>(ctx).delete("projects", projectId);

        await expect(replace(projectId, "Use spaces.")).rejects.toThrow("Project not found");
        // Read before the throw: the harness rolls everything back with it, and D1 keeps what was written. Nothing is left of
        // this suggestion, and neither it nor the one it replaced keeps an event.
        expect(cleaned.proposals?.map((proposal) => proposal.status)).toStrictEqual(["withdrawn"]);
        expect(cleaned.events?.filter((event) => event.proposalId !== undefined)).toStrictEqual([]);
    });

    it("removes its suggestions, their text and its history rows", async () => {
        const projectId = await project();
        const other = await project();

        await replace(projectId, "a");
        await replace(other, "b");
        await internal(eraseProposalsOfProject, { projectId });
        await internal(eraseSharingEventsOfProject, { projectId });

        const proposals = await rows("contentProposals");
        const events = await rows("sharingEvents");

        expect(proposals.map((proposal) => proposal.itemId)).toStrictEqual([other]);
        expect(await rows("contentProposalBodies")).toHaveLength(1);
        expect([...new Set(events.map((event) => event.projectId))].toSorted(compareStrings)).toStrictEqual([other]);
    });
});
