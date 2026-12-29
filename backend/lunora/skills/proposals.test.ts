/**
 * Suggested changes to an organization skill: who may offer, read and decide one, the revision it is bound to, the states it ends in,
 * and what the queue keeps.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
    BODY_KEEP_MS,
    CLAIM_TTL_MS,
    HEADER_RETENTION_MS,
    MAX_PROPOSAL_BODY_BYTES,
    PENDING_PER_ITEM,
    PENDING_PER_PERSON,
    PENDING_TTL_MS,
} from "../content-proposals/limits";
import { eraseContentProposals, listProposalsForExport } from "../content-proposals/gdpr";
import { sweepContentProposals, voidItemProposals, voidUntakenProposals } from "../content-proposals/jobs";
import { settleProposal } from "../content-proposals/rows";
import { compareStrings } from "../lib/collections";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import schema from "../schema";
import { deleteSkill, setSkillOrgAccess, updateSkill } from "./functions";
import { createSkillProposal, decideSkillProposal, getSkillProposal, listSkillProposals } from "./proposals";

const { impersonation, meanwhile, organizations, sessionFrom } = vi.hoisted(() => {
    const memberOf = new Map<string, { id: string; role: string }>();
    const acting: { by: string | undefined } = { by: undefined };

    // What someone else does between a decision's read and its claim or settlement, once.
    const between: { claim?: (ctx: any) => Promise<unknown>; settle?: (ctx: any) => Promise<unknown> } = {};

    return {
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
    const run = async (step: "claim" | "settle", ctx: unknown) => {
        const write = meanwhile[step];

        meanwhile[step] = undefined;
        await write?.(ctx);
    };

    return {
        ...original,
        claimProposal: async (...args: Parameters<typeof original.claimProposal>) => {
            await run("claim", args[0]);

            return await original.claimProposal(...args);
        },
        settleProposal: async (...args: Parameters<typeof original.settleProposal>) => {
            await run("settle", args[0]);

            return await original.settleProposal(...args);
        },
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const NOW = 1_900_000_000_000;
const OWNER = "user-owner";
const ADMIN = "user-admin";
const MEMBER = "user-member";
const OTHER = "user-other";
const OUTSIDER = "user-outsider";
const ORG = "org-1";

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body as never);
const as = (userId: string) => harness.withIdentity({ userId } as never);

/** Each call moves the held clock on, so rows written in turn keep their order. */
const tick = (): void => {
    vi.setSystemTime(Date.now() + 1000);
};
const call = async (userId: string, procedure: unknown, args: Record<string, unknown>): Promise<any> => {
    tick();

    return await as(userId).mutation(procedure as never, args as never);
};
const read = async (userId: string, procedure: unknown, args: Record<string, unknown>): Promise<any> =>
    await as(userId).query(procedure as never, args as never);
const internal = async (procedure: unknown, args: Record<string, unknown> = {}): Promise<any> =>
    await run(async (ctx) => await ctx.runMutation(procedure, args));

const skill = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("skills", {
                config: { additionalTools: ["webSearch"] },
                createdAt: NOW,
                currentVersion: 1,
                description: "d",
                instructions: "v1",
                name: "Skill",
                orgAccess: "suggest",
                organizationId: ORG,
                slug: "skill",
                source: { type: "editor" },
                userId: OWNER,
                visibility: "organization",
                ...fields,
            }),
    );

const NEW_TEXT: Record<string, unknown> = { instructions: "v2" };
const suggest = async (skillId: string, userId = MEMBER, args = NEW_TEXT): Promise<string> =>
    await call(userId, createSkillProposal, { baseVersion: 1, skillId, ...args });
const decide = async (userId: string, proposalId: string, decision: string): Promise<string> => {
    const { status } = await call(userId, decideSkillProposal, { decision, proposalId });

    return status;
};

const stored = async (table: string, id: string): Promise<any> => await run(async (ctx) => await ctx.db.get(table, id));
const rows = async (table: "contentProposalBodies" | "contentProposals" | "sharingEvents"): Promise<any[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db[table].findMany({});

        return page;
    });
const kinds = async (): Promise<string[]> => {
    const events = await rows("sharingEvents");

    return events.map((event) => event.kind).toSorted(compareStrings);
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    impersonation.by = undefined;
    meanwhile.claim = undefined;
    meanwhile.settle = undefined;
    organizations.clear();

    for (const userId of [OWNER, MEMBER, OTHER]) {
        organizations.set(userId, { id: ORG, role: "member" });
    }

    organizations.set(ADMIN, { id: ORG, role: "admin" });
    organizations.set(OUTSIDER, { id: "org-2", role: "owner" });
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("offering a suggestion", () => {
    it("is for a member who may not write the skill, only at level suggest", async () => {
        const skillId = await skill();

        for (const userId of [OWNER, ADMIN]) {
            await expect(suggest(skillId, userId)).rejects.toThrow("does not take suggestions");
        }

        await expect(suggest(skillId, OUTSIDER)).rejects.toThrow("Skill not found");

        for (const orgAccess of ["none", "view", "edit"]) {
            const other = await skill({ orgAccess, slug: orgAccess });

            await expect(suggest(other)).rejects.toThrow("does not take suggestions");
        }

        await expect(suggest(skillId)).resolves.toEqual(expect.any(String));
        await expect(rows("sharingEvents")).resolves.toMatchObject([
            { actorId: MEMBER, kind: "proposal.requested", organizationId: ORG, ownerId: OWNER, subjectId: MEMBER },
        ]);
    });

    it("refuses a change of tools, a change of nothing, a plugin's skill, too large a text and impersonation", async () => {
        const skillId = await skill();
        const plugin = await skill({ pluginInstallId: "install-1", slug: "plugin", source: { type: "plugin", version: "1" } });

        await expect(suggest(skillId, MEMBER, { config: { additionalTools: ["codeExecution"] } })).rejects.toThrow("which tools");
        await expect(suggest(skillId, MEMBER, { config: { additionalTools: ["webSearch"], searchMode: "chat" } })).rejects.toThrow("which tools");
        await expect(suggest(skillId, MEMBER, { instructions: "v1", note: "nothing" })).rejects.toThrow("changes nothing");
        await expect(suggest(plugin)).rejects.toThrow("installed by a plugin");
        await expect(suggest(skillId, MEMBER, { instructions: "x".repeat(MAX_PROPOSAL_BODY_BYTES) })).rejects.toThrow("too large");

        impersonation.by = "user-support";

        await expect(suggest(skillId)).rejects.toThrow("impersonating");
        expect(await rows("contentProposals")).toStrictEqual([]);
    });

    it("refuses a text written against an older version, and leaves one being applied alone", async () => {
        const skillId = await skill();

        await call(OWNER, updateSkill, { instructions: "owner's", skillId });

        await expect(suggest(skillId)).rejects.toThrow("changed while you were writing");

        const other = await skill({ slug: "other" });
        const id = await suggest(other);

        await run(async (ctx) => await ctx.db.patch("contentProposals", id, { claimedAt: Date.now() }));

        await expect(suggest(other, MEMBER, { instructions: "v3" })).rejects.toThrow("being applied");
        expect(await stored("contentProposals", id)).toMatchObject({ status: "pending" });
    });

    it("keeps one pending per person per item, and caps an item and a person", async () => {
        const skillId = await skill();
        const first = await suggest(skillId);
        const second = await suggest(skillId, MEMBER, { instructions: "v3" });

        expect(await stored("contentProposals", first)).toMatchObject({ status: "withdrawn" });
        expect(await stored("contentProposals", second)).toMatchObject({ status: "pending" });
        const bodies = await rows("contentProposalBodies");

        expect(bodies.map((body) => body.proposalId)).toStrictEqual([second]);

        for (let index = 1; index < PENDING_PER_ITEM; index += 1) {
            organizations.set(`user-${String(index)}`, { id: ORG, role: "member" });
            await suggest(skillId, `user-${String(index)}`);
        }

        await expect(suggest(skillId, OTHER)).rejects.toThrow("too many suggestions waiting");
        // Replacing one's own is still possible on a full item.
        await expect(suggest(skillId, MEMBER, { instructions: "v4" })).resolves.toEqual(expect.any(String));

        for (let index = 1; index < PENDING_PER_PERSON; index += 1) {
            await suggest(await skill({ slug: `s-${String(index)}` }));
        }

        await expect(suggest(await skill({ slug: "one-more" }))).rejects.toThrow("You have too many");
    });
});

describe("reading", () => {
    it("shows the queue and the text to those who may decide, and a member only their own", async () => {
        const skillId = await skill();
        const mine = await suggest(skillId);
        const theirs = await suggest(skillId, OTHER, { instructions: "other", note: "why" });
        const listed = async (userId: string, args?: Record<string, unknown>) => {
            const page = await read(userId, listSkillProposals, args ?? { skillId });

            return page.map((row: any) => row.id);
        };

        expect(await listed(OWNER)).toStrictEqual([theirs, mine]);
        expect(await listed(ADMIN)).toStrictEqual([theirs, mine]);
        expect(await listed(MEMBER)).toStrictEqual([mine]);
        expect(await listed(OWNER, {})).toStrictEqual([theirs, mine]);
        // The session says admin, the membership row is what counts.
        const membership = await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: ADMIN }));

        expect(await listed(ADMIN, {})).toStrictEqual([]);
        await run(async (ctx) => await ctx.db.patch("member", membership, { role: "member,admin" }));
        expect(await listed(ADMIN, {})).toStrictEqual([theirs, mine]);
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: MEMBER }));
        expect(await listed(MEMBER, {})).toStrictEqual([]);
        // An owner of another organization is no admin of this one.
        await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId: "org-2", role: "owner", userId: OUTSIDER }));
        expect(await listed(OUTSIDER, {})).toStrictEqual([]);
        await expect(listed(OUTSIDER)).rejects.toThrow("Skill not found");

        await expect(read(OWNER, getSkillProposal, { proposalId: theirs })).resolves.toMatchObject({
            canDecide: true,
            current: { instructions: "v1" },
            stale: false,
            suggestion: { instructions: "other", note: "why" },
        });
        await expect(read(OTHER, getSkillProposal, { proposalId: theirs })).resolves.toMatchObject({ canDecide: false, isMine: true });
        await expect(read(MEMBER, getSkillProposal, { proposalId: theirs })).rejects.toThrow("Suggestion not found");
        await expect(read(OUTSIDER, getSkillProposal, { proposalId: theirs })).rejects.toThrow("Suggestion not found");

        // A decided one leaves the inbox.
        await decide(OWNER, theirs, "reject");
        expect(await listed(ADMIN, {})).toStrictEqual([mine]);
    });
});

describe("deciding", () => {
    it("applies an accepted suggestion once, moving the version and keeping a revision", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await expect(decide(OWNER, id, "accept")).resolves.toBe("accepted");

        // The suggester's words: the skill reads as another's from now on, whoever accepted them.
        expect(await stored("skills", skillId)).toMatchObject({
            config: { additionalTools: ["webSearch"] },
            currentVersion: 2,
            instructions: "v2",
            othersWroteAt: expect.any(Number),
        });
        expect(await run(async (ctx) => await ctx.db.query("skillHistory").collect())).toMatchObject([
            { changeType: "suggestion", note: `Suggestion ${id}`, userId: OWNER, version: 2 },
        ]);
        expect(await kinds()).toStrictEqual(["proposal.accepted", "proposal.requested"]);
        await expect(decide(ADMIN, id, "accept")).rejects.toThrow("already decided");
        await expect(decide(ADMIN, id, "reject")).rejects.toThrow("already decided");
    });

    it("never takes the proposer's own decision, nor another member's", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await call(OWNER, setSkillOrgAccess, { access: "edit", skillId });

        // Now able to write the skill, and still not their own suggestion.
        await expect(decide(MEMBER, id, "accept")).rejects.toThrow("your own suggestion");

        await call(OWNER, setSkillOrgAccess, { access: "suggest", skillId });

        await expect(decide(OTHER, id, "accept")).rejects.toThrow("Suggestion not found");
        await expect(decide(OWNER, id, "withdraw")).rejects.toThrow("Only the person who suggested it");
        await expect(decide(MEMBER, id, "withdraw")).resolves.toBe("withdrawn");
        expect(await rows("contentProposalBodies")).toStrictEqual([]);
    });

    it("answers stale when the skill moved, and applies nothing", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await call(OWNER, updateSkill, { instructions: "owner's", skillId });

        await expect(read(OWNER, getSkillProposal, { proposalId: id })).resolves.toMatchObject({ stale: true });
        await expect(decide(OWNER, id, "accept")).resolves.toBe("stale");
        expect(await stored("skills", skillId)).toMatchObject({ currentVersion: 2, instructions: "owner's" });
        expect(await stored("contentProposals", id)).toMatchObject({ status: "stale" });
        expect(await kinds()).toContain("proposal.stale");
    });

    it("leaves pending once: a second decision finds nothing to change, whatever it read before", async () => {
        const id = await suggest(await skill());
        const before = await stored("contentProposals", id);
        const settle = async (status: "accepted" | "rejected") =>
            await run(async (ctx) => await settleProposal({ db: ctx.db, now: Date.now() }, before, { decidedBy: OWNER, status }));

        await expect(settle("rejected")).resolves.toBe(true);
        await expect(settle("accepted")).resolves.toBe(false);
        expect(await stored("contentProposals", id)).toMatchObject({ status: "rejected" });
    });

    it("gives a reject or withdraw no way past an accept that claimed it", async () => {
        const id = await suggest(await skill());

        await run(async (ctx) => await ctx.db.patch("contentProposals", id, { claimedAt: Date.now() }));

        await expect(decide(ADMIN, id, "reject")).rejects.toThrow("being applied");
        await expect(decide(MEMBER, id, "withdraw")).rejects.toThrow("being applied");

        // The accept died before it wrote the skill: the claim lapses.
        vi.setSystemTime(Date.now() + CLAIM_TTL_MS + 1000);

        await expect(decide(ADMIN, id, "reject")).resolves.toBe("rejected");
    });

    it("lets one of two deciders win", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);
        const results = await Promise.allSettled([decide(OWNER, id, "accept"), decide(ADMIN, id, "accept")]);
        const won = results.filter((result) => result.status === "fulfilled");

        expect(won).toHaveLength(1);
        expect(await stored("skills", skillId)).toMatchObject({ currentVersion: 2, instructions: "v2" });
    });

    it.each(["accept", "reject", "withdraw"])("finishes an accept that wrote the skill and stopped, whatever is asked next: %s", async (decision) => {
        const skillId = await skill();
        const id = await suggest(skillId);

        // What that accept left in D1: its claim and the skill. Its shard rows rolled back.
        await run(async (ctx) => await ctx.db.patch("contentProposals", id, { claimedAt: Date.now() }));
        await run(async (ctx) => await ctx.db.patch("skills", skillId, { currentVersion: 2, instructions: "v2" }));
        vi.setSystemTime(Date.now() + CLAIM_TTL_MS + 1000);

        await expect(read(OWNER, getSkillProposal, { proposalId: id })).resolves.toMatchObject({ stale: false });
        await expect(decide(decision === "withdraw" ? MEMBER : OWNER, id, decision)).resolves.toBe("accepted");
        expect(await stored("skills", skillId)).toMatchObject({ currentVersion: 2 });
        expect(await stored("contentProposals", id)).toMatchObject({ status: "accepted" });
        await expect(run(async (ctx) => await ctx.db.query("skillHistory").collect())).resolves.toHaveLength(decision === "withdraw" ? 0 : 1);
    });

    it("never counts words written another way as an accept", async () => {
        const skillId = await skill();
        const first = await suggest(skillId);
        const second = await suggest(skillId, OTHER);

        await decide(OWNER, first, "accept");

        await expect(decide(OWNER, second, "accept")).resolves.toBe("stale");
    });

    it("marks an applied one accepted in the sweep, not expired", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await run(async (ctx) => await ctx.db.patch("contentProposals", id, { claimedAt: Date.now() }));
        await run(async (ctx) => await ctx.db.patch("skills", skillId, { currentVersion: 2, instructions: "v2" }));
        vi.setSystemTime(Date.now() + PENDING_TTL_MS + 1000);
        await internal(sweepContentProposals);

        expect(await stored("contentProposals", id)).toMatchObject({ decidedBy: "system", status: "accepted" });
    });

    it("rejects without touching the skill, and keeps the text for a while", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await expect(decide(ADMIN, id, "reject")).resolves.toBe("rejected");
        expect(await stored("skills", skillId)).toMatchObject({ currentVersion: 1, instructions: "v1" });
        expect(await rows("contentProposalBodies")).toHaveLength(1);

        vi.setSystemTime(Date.now() + BODY_KEEP_MS + 1000);
        await internal(sweepContentProposals);

        expect(await rows("contentProposalBodies")).toStrictEqual([]);
        expect(await stored("contentProposals", id)).toMatchObject({ bodyDeleteAt: 0, status: "rejected" });
    });

    it("expires a suggestion nobody decided, at the sweep or at the decision", async () => {
        const skillId = await skill();
        const swept = await suggest(skillId);
        const tried = await suggest(skillId, OTHER);

        vi.setSystemTime(Date.now() + PENDING_TTL_MS + 1000);

        await expect(decide(OWNER, tried, "accept")).resolves.toBe("expired");
        await internal(sweepContentProposals);

        expect(await stored("contentProposals", swept)).toMatchObject({ decidedBy: "system", status: "expired" });
        expect(await stored("skills", skillId)).toMatchObject({ currentVersion: 1 });
        expect(await kinds()).toStrictEqual(["proposal.expired", "proposal.expired", "proposal.requested", "proposal.requested"]);
    });

    it("deletes a header past retention", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await decide(OWNER, id, "reject");
        vi.setSystemTime(Date.now() + HEADER_RETENTION_MS + 1000);

        // Its text first, then the header.
        await internal(sweepContentProposals);
        await internal(sweepContentProposals);

        expect(await rows("contentProposals")).toStrictEqual([]);
    });
});

describe("a skill that stops taking suggestions", () => {
    it("voids what is pending when it leaves the organization, and refuses a decision before the job ran", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);
        const other = await suggest(skillId, OTHER);

        await call(OWNER, updateSkill, { skillId, visibility: "private" });

        await expect(decide(OWNER, id, "accept")).resolves.toBe("void");
        await internal(voidItemProposals, { before: Date.now(), itemId: skillId, kind: "skill" });

        expect(await stored("contentProposals", other)).toMatchObject({ status: "void" });
        expect(await rows("contentProposalBodies")).toStrictEqual([]);
    });

    it("takes no decision once the owner lowers the level", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await call(OWNER, setSkillOrgAccess, { access: "view", skillId });

        await expect(decide(OWNER, id, "accept")).resolves.toBe("void");
        expect(await stored("skills", skillId)).toMatchObject({ currentVersion: 1 });
    });

    it.each([{ orgAccess: "view" }, { visibility: "private" }])("writes nothing when the skill stops taking it as the accept claims (%o)", async (change) => {
        const skillId = await skill();
        const id = await suggest(skillId);

        meanwhile.claim = async (ctx) => await ctx.db.patch("skills", skillId, change);

        await expect(decide(OWNER, id, "accept")).rejects.toThrow("changed while you were approving");
        expect(await stored("skills", skillId)).toMatchObject({ currentVersion: 1, instructions: "v1" });
        expect(await stored("contentProposals", id)).toMatchObject({ claimedAt: 0, status: "pending" });
    });

    it("adds no replacement when an accept claims the earlier one first", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        meanwhile.settle = async (ctx) => await ctx.db.patch("contentProposals", id, { claimedAt: Date.now() });

        await expect(suggest(skillId, MEMBER, { instructions: "v3" })).rejects.toThrow("is being applied");
        expect(await rows("contentProposals")).toHaveLength(1);
    });

    it.each([
        ["void", async (skillId: string) => await run(async (ctx) => await ctx.db.patch("skills", skillId, { orgAccess: "view" }))],
        ["expired", async () => vi.setSystemTime(Date.now() + PENDING_TTL_MS + 1000)],
        ["stale", async (skillId: string) => await run(async (ctx) => await ctx.db.patch("skills", skillId, { instructions: "moved" }))],
    ] as const)("reports no %s decision when someone else decided first", async (_outcome, arrange) => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await arrange(skillId);
        meanwhile.settle = async (ctx) => await ctx.db.patch("contentProposals", id, { status: "withdrawn" });

        await expect(decide(OWNER, id, "reject")).rejects.toThrow("already decided");
    });

    it("walks past one page, sparing what is still taken and what is being applied", async () => {
        const skills: string[] = [];
        const ids: string[] = [];

        for (let index = 0; index < 7; index += 1) {
            skills.push(await skill({ slug: `walk-${String(index)}` }));
            ids.push(await suggest(skills[index]!));
        }

        for (const index of [1, 2, 5, 6]) {
            await run(async (ctx) => await ctx.db.patch("skills", skills[index]!, { orgAccess: "view" }));
        }

        await run(async (ctx) => await ctx.db.patch("contentProposals", ids[5]!, { claimedAt: Date.now() + 1000 }));
        await internal(voidUntakenProposals);

        // The first page is four rows; the rest wait for the scheduled cursor.
        expect(await stored("contentProposals", ids[6]!)).toMatchObject({ status: "pending" });
        const queued = harness.scheduler.list().find((job) => job.functionPath?.includes("voidUntakenProposals"));

        expect(queued?.args).toHaveProperty("cursor");
        await internal(voidUntakenProposals, queued?.args as Record<string, unknown>);

        const statuses = await Promise.all(
            ids.map(async (id) => {
                const row = await stored("contentProposals", id);

                return row.status;
            }),
        );

        expect(statuses).toStrictEqual(["pending", "void", "void", "pending", "pending", "pending", "void"]);
    });

    it("takes one being applied again once its claim lapses, with the same cutoff", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await run(async (ctx) => await ctx.db.patch("contentProposals", id, { claimedAt: Date.now() }));
        await internal(voidItemProposals, { before: Date.now(), itemId: skillId, kind: "skill" });

        expect(await stored("contentProposals", id)).toMatchObject({ status: "pending" });
        const retry = harness.scheduler.list().findLast((job) => job.functionPath?.includes("voidItemProposals"));

        // Put off by the claim's length on the scheduler's own clock, which started at `NOW`: no hot loop while claimed.
        expect(retry?.scheduledFor).toBeGreaterThanOrEqual(NOW + CLAIM_TTL_MS);
        vi.setSystemTime(Date.now() + CLAIM_TTL_MS + 1000);
        await internal(voidItemProposals, retry?.args as Record<string, unknown>);

        expect(await stored("contentProposals", id)).toMatchObject({ status: "void" });
    });

    it("voids one that was being applied although the owner offers suggestions again before the retry", async () => {
        const skillId = await skill();
        const held = await suggest(skillId);

        await run(async (ctx) => await ctx.db.patch("contentProposals", held, { claimedAt: Date.now() }));
        await call(OWNER, setSkillOrgAccess, { access: "view", skillId });
        const lowered = harness.scheduler.list().findLast((job) => job.functionPath?.includes("voidItemProposals"));

        await internal(voidItemProposals, lowered?.args as Record<string, unknown>);
        const retry = harness.scheduler.list().findLast((job) => job.functionPath?.includes("voidItemProposals"));

        await call(OWNER, setSkillOrgAccess, { access: "suggest", skillId });
        const fresh = await suggest(skillId, OTHER, { instructions: "other" });

        vi.setSystemTime(Date.now() + CLAIM_TTL_MS + 1000);
        await internal(voidItemProposals, retry?.args as Record<string, unknown>);

        expect(await stored("contentProposals", held)).toMatchObject({ status: "void" });
        expect(await stored("contentProposals", fresh)).toMatchObject({ status: "pending" });
    });

    it("applies none from an earlier period that the owner decides before the void has run", async () => {
        const skillId = await skill();
        const old = await suggest(skillId);
        const claimed = await suggest(skillId, OTHER, { instructions: "other" });

        // One an accept left claimed: the void passes it over, and it must not come back with the next period either.
        await run(async (ctx) => await ctx.db.patch("contentProposals", claimed, { claimedAt: Date.now() }));
        await call(OWNER, setSkillOrgAccess, { access: "view", skillId });
        await call(OWNER, setSkillOrgAccess, { access: "suggest", skillId });
        vi.setSystemTime(Date.now() + CLAIM_TTL_MS + 1000);

        await expect(decide(OWNER, old, "accept")).resolves.toBe("void");
        await expect(decide(OWNER, claimed, "accept")).resolves.toBe("void");
        await expect(decide(OWNER, await suggest(skillId), "accept")).resolves.toBe("accepted");
    });

    it("voids an earlier period's in the daily walk, when its job never ran", async () => {
        const skillId = await skill();
        const old = await suggest(skillId);

        await run(async (ctx) => await ctx.db.patch("skills", skillId, { suggestingSince: Date.now() + 1 }));
        await internal(voidUntakenProposals);

        expect(await stored("contentProposals", old)).toMatchObject({ status: "void" });
    });

    it("carries no suggestion over to a new period at suggest", async () => {
        const skillId = await skill();
        const old = await suggest(skillId);

        // Lowered without its job having run, then offered again by the owner.
        await run(async (ctx) => await ctx.db.patch("skills", skillId, { orgAccess: "view" }));
        await call(OWNER, setSkillOrgAccess, { access: "suggest", skillId });
        const queued = harness.scheduler.list().findLast((job) => job.functionPath?.includes("voidItemProposals"));

        // Before the owner's write, so one offered in the same instant stays.
        expect(queued?.args).toHaveProperty("before", Date.now() - 1);
        const fresh = await suggest(skillId, OTHER, { instructions: "other" });

        await internal(voidItemProposals, queued?.args as Record<string, unknown>);

        expect(await stored("contentProposals", old)).toMatchObject({ status: "void" });
        expect(await stored("contentProposals", fresh)).toMatchObject({ status: "pending" });
    });

    it("voids in the daily walk what the queued job never did, and leaves what is still taken", async () => {
        const taken = await skill();
        const left = await skill({ slug: "left" });
        const kept = await suggest(taken);
        const stranded = await suggest(left, OTHER);

        // Written straight to the row: no job was queued.
        await run(async (ctx) => await ctx.db.patch("skills", left, { orgAccess: "view" }));
        await internal(voidUntakenProposals);

        expect(await stored("contentProposals", stranded)).toMatchObject({ decidedBy: "system", status: "void" });
        expect(await stored("contentProposals", kept)).toMatchObject({ status: "pending" });
    });

    it("voids what was pending when it is deleted", async () => {
        const skillId = await skill();
        const id = await suggest(skillId);

        await call(OWNER, deleteSkill, { skillId });
        await internal(voidItemProposals, { before: Date.now(), itemId: skillId, kind: "skill" });

        expect(await stored("contentProposals", id)).toMatchObject({ status: "void" });
        await expect(decide(OWNER, id, "accept")).rejects.toThrow("Suggestion not found");
    });
});

describe("an account's suggestions", () => {
    const drain = async (userId: string): Promise<void> => {
        for (let round = 0; round < 20; round += 1) {
            const { hasMore } = await internal(eraseContentProposals, { userId });

            if (!hasMore) {
                return;
            }
        }

        throw new Error("the erase never finished");
    };

    it("go on erasure: pending ones deleted, decided ones pseudonymised, and those against its skills with them", async () => {
        const skillId = await skill();
        const decided = await suggest(skillId);

        await decide(OWNER, decided, "reject");

        const pending = await suggest(skillId);

        await drain(MEMBER);

        expect(await stored("contentProposals", pending)).toBeNull();
        expect(await stored("contentProposals", decided)).toMatchObject({ proposerId: DELETED_USER_MARKER });
        expect(await rows("contentProposalBodies")).toStrictEqual([]);

        await suggest(skillId, OTHER);
        await drain(OWNER);

        expect(await rows("contentProposals")).toStrictEqual([]);
        expect(await rows("contentProposalBodies")).toStrictEqual([]);
    });

    it("are exported to the person who wrote them, with the text while it exists", async () => {
        const skillId = await skill();

        await suggest(skillId, MEMBER, { instructions: "mine" });
        await suggest(skillId, OTHER, { instructions: "theirs" });

        const exported = await run(async (ctx) => await ctx.runQuery(listProposalsForExport, { cursor: null, userId: MEMBER }));

        expect(exported).toMatchObject({ isDone: true, page: [{ itemKind: "skill", status: "pending", suggestion: '{"instructions":"mine"}' }] });
    });
});
