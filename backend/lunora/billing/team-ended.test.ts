/**
 * The mail to owners when Team ends: queued once per ending, from the transition itself, and only while the limit holds.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => {
    return { CREEM_API_KEY: "creem_key", CREEM_PRODUCT_TEAM: "prod_team", CREEM_PRODUCT_TEAM_YEARLY: "", CREEM_YEARLY_CHECKOUT: "", TEAM_PLAN_LIMITS: true };
});

vi.mock("../env", async (importOriginal) => {
    const original = await importOriginal<typeof import("../env")>();

    return Object.defineProperties(
        { ...original },
        Object.fromEntries(Object.keys(env).map((key) => [key, { enumerable: true, get: () => env[key as keyof typeof env] }])),
    );
});

const enqueue = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../lib/job-queue", () => {
    return { enqueueJobAfterCommit: enqueue };
});

const { endsTeam, queueTeamEndedMail, teamEndingPatch } = await import("./team-ended");

const scheduler = {} as never;
const organization = { _id: "org_1" };
const NOW = 1_768_176_000_000;

beforeEach(() => {
    enqueue.mockClear();
    env.CREEM_API_KEY = "creem_key";
    env.CREEM_PRODUCT_TEAM = "prod_team";
    env.TEAM_PLAN_LIMITS = true;
});

describe("endsTeam", () => {
    it.each([
        ["pro", "free", true],
        ["enterprise", "free", true],
        ["pro", "enterprise", false],
        ["free", "free", false],
        ["free", "pro", false],
        [undefined, "free", false],
        [null, "free", false],
    ])("%s to %s: %s", (before, after, expected) => {
        expect(endsTeam(before, after)).toBe(expected);
    });
});

describe("teamEndingPatch", () => {
    it.each([
        ["pro", "free", { teamEndedAt: NOW }],
        ["enterprise", "free", { teamEndedAt: NOW }],
        ["free", "pro", { teamEndedAt: null }],
        ["pro", "enterprise", { teamEndedAt: null }],
        [undefined, "free", {}],
    ])("%s to %s", (before, after, expected) => {
        expect(teamEndingPatch({ after, before }, NOW)).toEqual(expected);
    });
});

describe("queueTeamEndedMail", () => {
    it("queues one job when Team ends, claimed under the organization and the moment it ended", async () => {
        await queueTeamEndedMail({ scheduler }, organization, { after: "free", before: "pro" }, NOW);

        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(enqueue.mock.calls[0]).toMatchObject([
            {},
            expect.anything(),
            { organizationId: "org_1" },
            { once: { jobId: `team-ended:org_1:${String(NOW)}` } },
        ]);
    });

    it("claims two endings apart, however soon the second follows, so neither swallows the other", async () => {
        await queueTeamEndedMail({ scheduler }, organization, { after: "free", before: "pro" }, NOW);
        await queueTeamEndedMail({ scheduler }, organization, { after: "free", before: "pro" }, NOW + 60_000);

        const jobIds = enqueue.mock.calls.map((call) => (call as unknown as [unknown, unknown, unknown, { once: { jobId: string } }])[3].once.jobId);

        expect(new Set(jobIds).size).toBe(2);
    });

    it("sends nothing when the tier does not change from Team to free (a webhook that repeats, past_due keeps the tier)", async () => {
        await queueTeamEndedMail({ scheduler }, organization, { after: "free", before: "free" }, NOW);
        await queueTeamEndedMail({ scheduler }, organization, { after: "pro", before: "pro" }, NOW);
        await queueTeamEndedMail({ scheduler }, organization, { after: "pro", before: "free" }, NOW);

        expect(enqueue).not.toHaveBeenCalled();
    });

    it("sends nothing while the limit is off", async () => {
        env.TEAM_PLAN_LIMITS = false;
        await queueTeamEndedMail({ scheduler }, organization, { after: "free", before: "pro" }, NOW);

        expect(enqueue).not.toHaveBeenCalled();
    });

    it("sends nothing where Team cannot be bought", async () => {
        env.CREEM_PRODUCT_TEAM = "";
        await queueTeamEndedMail({ scheduler }, organization, { after: "free", before: "pro" }, NOW);

        expect(enqueue).not.toHaveBeenCalled();
    });
});
