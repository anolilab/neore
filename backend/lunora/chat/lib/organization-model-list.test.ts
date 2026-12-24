/**
 * An organization's model list on every run path: merged into the run's rules, refused for a user's own endpoint, and failing closed
 * when its policy cannot be read. The list is read for the thread's owner's membership, once per call, and not at all for a personal run.
 */
import { DEFAULT_SPEECH_MODEL, getModelRejectionReason, MODEL_LOOKUP, MODEL_REGISTRY, parseCustomModelId, VOICE_TRANSCRIPTION_MODEL } from "@neore/ai/models";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { hostOrganizationRefusalCode } from "../../acp/lib/organization-cap";
import { ORGANIZATION_ENDPOINT_MESSAGE } from "./custom-providers";
import { resolveBackgroundModel } from "./background-model";
import { getUtilityModelForUser, loadModelFilterRules, loadSharedModelFilterRules, organizationModelListApplies } from "./model-filter-rules";
import {
    jobPolicySpace,
    ORGANIZATION_MODEL_POLICY_MESSAGE,
    OrganizationModelPolicyError,
    spaceOfSession,
    spaceOfThread,
    threadPolicySpace,
} from "./policy-space";
import { assertOrganizationAllowsModel, ORGANIZATION_MODEL_NOT_LISTED_MESSAGE } from "./organization-model-list";
import { resolveRunModel } from "./agent-run";
import { toUserFacingError } from "./user-facing-error";

vi.mock("ai", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("ai")>()), generateText: vi.fn() };
});
vi.mock("@neore/ai/providers", async () => {
    const { MODEL_REGISTRY: registry } = await import("@neore/ai/models");

    return { buildAgents: () => Object.fromEntries(registry.map((model) => [model.id, { chat: { modelId: model.id } }])) };
});
vi.mock("../../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});

const ORG_REF = "getOrganizationModelListQuery";
const PLAN_REF = "getUserRunPlanQuery";
const THREAD_REF = "getThreadInternal";
const FREE = { isAdmin: false, plan: null };
const ORG = "org-1";
const MINI = "openai/gpt-4.1-mini";
const HAIKU = "anthropic/claude-haiku-4.5";

type OrgAnswer = Error | { allowed?: string[]; kind: "list"; providers?: string[] } | { kind: "none" } | { kind: "refused" };

/** A ctx that answers each of the loader's three reads, and records what the organization read was asked. */
const ctxOf = (organization: OrgAnswer, userRules: Record<string, object> = {}, thread: object | null = null) => {
    const orgReads: unknown[] = [];
    const runQuery = vi.fn(async (reference: unknown, args: { userId?: string }) => {
        const name = JSON.stringify(reference) + String(reference);

        if (name.includes(ORG_REF)) {
            orgReads.push(args);

            if (organization instanceof Error) {
                throw organization;
            }

            return organization;
        }

        if (name.includes(PLAN_REF)) {
            return FREE;
        }

        if (name.includes(THREAD_REF)) {
            return thread;
        }

        return { modelFilterRules: userRules[args.userId ?? ""] ?? {} };
    });

    return { ctx: { runQuery } as never, orgReads, runQuery };
};

describe("loadModelFilterRules with an organization's model list", () => {
    it("puts the list in force, and narrows it to what the user's own list also allows", async () => {
        const { ctx, orgReads } = ctxOf({ allowed: [MINI, HAIKU], kind: "list" });
        const rules = await loadModelFilterRules(ctx, "member", { organizationId: ORG });

        expect(rules.allowedModels).toEqual([MINI, HAIKU]);
        expect(organizationModelListApplies(rules)).toBe(true);
        expect(orgReads).toEqual([{ organizationId: ORG, policyUserId: "member" }]);

        const narrowed = await loadModelFilterRules(
            ctxOf({ allowed: [MINI, HAIKU], kind: "list" }, { member: { allowedModels: [HAIKU, "other/model"] } }).ctx,
            "member",
            {
                organizationId: ORG,
            },
        );

        expect(narrowed.allowedModels).toEqual([HAIKU]);
    });

    it("keeps the user's own rules and adds nothing for an organization with no list", async () => {
        const { ctx } = ctxOf({ kind: "none" }, { member: { blockedRegions: ["CN"] } });
        const rules = await loadModelFilterRules(ctx, "member", { organizationId: ORG });

        expect(rules).toEqual({ blockedRegions: ["CN"] });
        expect(organizationModelListApplies(rules)).toBe(false);
    });

    it("makes two lists with nothing in common allow no model, never every model", async () => {
        const { ctx } = ctxOf({ allowed: [MINI], kind: "list" }, { member: { allowedModels: [HAIKU] } });
        const rules = await loadModelFilterRules(ctx, "member", { organizationId: ORG });

        expect(rules.allowedModels).toHaveLength(1);
        expect(rules.allowedModels).not.toContain(MINI);
        expect(rules.allowedModels).not.toContain(HAIKU);
    });

    it("reads no policy for a personal run", async () => {
        const { ctx, orgReads } = ctxOf(new Error("must not be read"));

        await expect(loadModelFilterRules(ctx, "member", { organizationId: null })).resolves.toEqual({});
        expect(orgReads).toEqual([]);
    });

    it("judges a collaborator's run on the owner's thread by the owner's membership", async () => {
        const { ctx, orgReads } = ctxOf({ allowed: [MINI], kind: "list" });

        await loadModelFilterRules(ctx, "collaborator", { organizationId: ORG, policyUserId: "owner" });

        expect(orgReads).toEqual([{ organizationId: ORG, policyUserId: "owner" }]);
    });

    it("refuses when the policy cannot be read to a list", async () => {
        await expect(loadModelFilterRules(ctxOf({ kind: "refused" }).ctx, "member", { organizationId: ORG })).rejects.toBeInstanceOf(
            OrganizationModelPolicyError,
        );
    });

    it("refuses when the policy read throws, never carrying on unrestricted", async () => {
        await expect(loadModelFilterRules(ctxOf(new Error("D1 down")).ctx, "member", { organizationId: ORG })).rejects.toMatchObject({
            message: ORGANIZATION_MODEL_POLICY_MESSAGE,
            name: "OrganizationModelPolicyError",
        });
    });

    it("refuses a run whose organization could not be confirmed", async () => {
        await expect(loadModelFilterRules(ctxOf({ kind: "none" }).ctx, "member", spaceOfSession({ sessionOrganizationUnknown: true }))).rejects.toBeInstanceOf(
            OrganizationModelPolicyError,
        );
        await expect(
            loadModelFilterRules(ctxOf({ kind: "none" }).ctx, "member", spaceOfSession({ organizationId: ORG, sessionOrganizationUnknown: true })),
        ).resolves.toEqual({});
    });
});

describe("loadModelFilterRules with an organization's provider list", () => {
    it("puts the providers in force as the run's allowed providers, alone or beside models", async () => {
        const alone = await loadModelFilterRules(ctxOf({ kind: "list", providers: ["openrouter", "google"] }).ctx, "member", { organizationId: ORG });

        expect(alone.allowedProviders).toEqual(["openrouter", "google"]);
        expect(alone.allowedModels).toBeUndefined();
        expect(organizationModelListApplies(alone)).toBe(true);

        const both = await loadModelFilterRules(ctxOf({ allowed: [MINI], kind: "list", providers: ["openai"] }).ctx, "member", { organizationId: ORG });

        expect(both.allowedModels).toEqual([MINI]);
        expect(both.allowedProviders).toEqual(["openai"]);
    });

    it("narrows to what the user's own provider list also allows, and to nothing when they share none", async () => {
        const narrowed = await loadModelFilterRules(
            ctxOf({ kind: "list", providers: ["openrouter", "google"] }, { member: { allowedProviders: ["google", "groq"] } }).ctx,
            "member",
            { organizationId: ORG },
        );

        expect(narrowed.allowedProviders).toEqual(["google"]);

        const none = await loadModelFilterRules(
            ctxOf({ kind: "list", providers: ["openrouter"] }, { member: { allowedProviders: ["google"] } }).ctx,
            "member",
            {
                organizationId: ORG,
            },
        );

        expect(none.allowedProviders).toHaveLength(1);
        expect(none.allowedProviders).not.toContain("openrouter");
        expect(none.allowedProviders).not.toContain("google");
    });

    it("refuses a model of a provider outside the list in the run's rules, and allows one inside it", async () => {
        const rules = await loadModelFilterRules(ctxOf({ kind: "list", providers: ["openrouter"] }).ctx, "member", { organizationId: ORG });
        const openrouter = MODEL_REGISTRY.find((model) => model.provider === "openrouter")!;
        const other = MODEL_REGISTRY.find((model) => model.provider !== "openrouter" && model.provider !== "external")!;

        expect(getModelRejectionReason({ modelId: openrouter.id, provider: openrouter.provider }, rules)).toBeNull();
        expect(getModelRejectionReason({ modelId: other.id, provider: other.provider }, rules)).not.toBeNull();
    });

    it("refuses when the policy cannot be read, and reads nothing for a personal run", async () => {
        await expect(loadModelFilterRules(ctxOf({ kind: "refused" }).ctx, "member", { organizationId: ORG })).rejects.toBeInstanceOf(
            OrganizationModelPolicyError,
        );

        const { ctx, orgReads } = ctxOf(new Error("must not be read"));

        await expect(loadModelFilterRules(ctx, "member", { organizationId: null })).resolves.toEqual({});
        expect(orgReads).toEqual([]);
    });

    it("applies to the shared rules of a collaborator's call and to a background model", async () => {
        const rules = await loadSharedModelFilterRules(ctxOf({ kind: "list", providers: ["openrouter"] }).ctx, "collaborator", "owner", {
            organizationId: ORG,
            policyUserId: "owner",
        });

        expect(rules.allowedProviders).toEqual(["openrouter"]);
        await expect(
            resolveBackgroundModel(ctxOf({ kind: "list", providers: ["no-such-provider"] }).ctx, "member", MINI, { organizationId: ORG }),
        ).resolves.toBeUndefined();
    });
});

describe("a provider list in every space a run can be in", () => {
    const LIST: OrgAnswer = { kind: "list", providers: ["openrouter"] };

    it("holds a chat with no organization of its own to the organization the run started in (a summary, compaction, goal review, learned capture, /chat/edit)", async () => {
        const { ctx, orgReads } = ctxOf(LIST, {}, { userId: "owner" });

        const rules = await loadSharedModelFilterRules(ctx, "owner", "owner", await threadPolicySpace(ctx, "t1", ORG));

        expect(rules.allowedProviders).toEqual(["openrouter"]);
        expect(orgReads).toEqual([{ organizationId: ORG, policyUserId: "owner" }]);
    });

    it("holds a chat to its own organization rather than the one the run started in", async () => {
        const { ctx, orgReads } = ctxOf(LIST, {}, { organizationId: "thread-org", userId: "owner" });

        const rules = await loadModelFilterRules(ctx, "owner", await threadPolicySpace(ctx, "t1", ORG));

        expect(rules.allowedProviders).toEqual(["openrouter"]);
        expect(orgReads).toEqual([{ organizationId: "thread-org", policyUserId: "owner" }]);
    });

    it("holds a job that carries the run's space to it, on a shard that does not hold the chat", async () => {
        const { ctx } = ctxOf(LIST, {}, null);

        const rules = await loadModelFilterRules(ctx, "owner", await jobPolicySpace(ctx, "t1", { organizationId: ORG, policyUserId: "owner" }));

        expect(rules.allowedProviders).toEqual(["openrouter"]);
    });

    it("holds a grant sign-in's session space, and refuses one that cannot be placed", async () => {
        const rules = await loadModelFilterRules(ctxOf(LIST).ctx, "member", spaceOfSession({ organizationId: ORG }));

        expect(rules.allowedProviders).toEqual(["openrouter"]);
        await expect(loadModelFilterRules(ctxOf(LIST).ctx, "member", spaceOfSession({ sessionOrganizationUnknown: true }))).rejects.toBeInstanceOf(
            OrganizationModelPolicyError,
        );
    });

    it("holds a media call that carries only the starting organization, on a chat with none of its own", async () => {
        const { ctx, orgReads } = ctxOf(LIST, {}, { userId: "owner" });

        await expect(
            assertOrganizationAllowsModel(ctx, { modelId: "fal-ai/flux/dev", organizationId: ORG, threadId: "t1", userId: "member" }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(orgReads).toEqual([{ organizationId: ORG, policyUserId: "owner" }]);
    });

    it("refuses a media call whose sign-in could not be placed on a chat with no organization of its own, and reads nothing for a placed personal one", async () => {
        const unplaced = ctxOf(LIST, {}, { userId: "owner" });

        await expect(
            assertOrganizationAllowsModel(unplaced.ctx, { modelId: "fal-ai/flux/dev", organizationUnknown: true, threadId: "t1", userId: "owner" }),
        ).rejects.toBeInstanceOf(OrganizationModelPolicyError);
        expect(unplaced.orgReads).toEqual([]);

        // The chat's own organization still decides, whether or not the sign-in was placed.
        const filed = ctxOf(LIST, {}, { organizationId: ORG, userId: "owner" });

        await expect(
            assertOrganizationAllowsModel(filed.ctx, { modelId: "fal-ai/flux/dev", organizationUnknown: true, threadId: "t1", userId: "owner" }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // A placed personal sign-in reads no policy.
        const personal = ctxOf(LIST, {}, { userId: "owner" });

        await expect(assertOrganizationAllowsModel(personal.ctx, { modelId: "fal-ai/flux/dev", threadId: "t1", userId: "owner" })).resolves.toBeUndefined();
        expect(personal.orgReads).toEqual([]);
    });

    it("refuses a call with no chat whose sign-in could not be placed", async () => {
        await expect(
            assertOrganizationAllowsModel(ctxOf(LIST).ctx, { modelId: "fal-ai/flux/dev", organizationUnknown: true, userId: "owner" }),
        ).rejects.toBeInstanceOf(OrganizationModelPolicyError);
    });
});

describe("loadSharedModelFilterRules", () => {
    it("reads the organization's list once for both users, under the thread owner's membership", async () => {
        const { ctx, orgReads } = ctxOf(
            { allowed: [MINI, HAIKU], kind: "list" },
            { collaborator: { allowedModels: [MINI, HAIKU] }, owner: { allowedModels: [HAIKU] } },
        );
        const rules = await loadSharedModelFilterRules(ctx, "collaborator", "owner", { organizationId: ORG, policyUserId: "owner" });

        expect(rules.allowedModels).toEqual([HAIKU]);
        expect(orgReads).toEqual([{ organizationId: ORG, policyUserId: "owner" }]);
    });

    it("judges a call with no thread of its own by the caller's membership, never the content owner's", async () => {
        const { ctx, orgReads } = ctxOf({ allowed: [MINI], kind: "list" });

        await loadSharedModelFilterRules(ctx, "caller", "page-owner", { organizationId: ORG });

        expect(orgReads).toEqual([{ organizationId: ORG, policyUserId: "caller" }]);
    });

    it("refuses when the organization's policy cannot be read", async () => {
        await expect(loadSharedModelFilterRules(ctxOf({ kind: "refused" }).ctx, "collaborator", "owner", { organizationId: ORG })).rejects.toBeInstanceOf(
            OrganizationModelPolicyError,
        );
    });
});

describe("the space of a call on a thread", () => {
    it("is the thread's organization, else the one the run started in, judged by the thread's owner", async () => {
        const stored = { organizationId: ORG, userId: "owner" };
        const capped = { capOrganizationId: "cap-org", userId: "owner" };

        expect(spaceOfThread(stored, "started")).toEqual({ organizationId: ORG, policyUserId: "owner" });
        expect(spaceOfThread(capped, "started")).toEqual({ organizationId: "cap-org", policyUserId: "owner" });
        expect(spaceOfThread({ userId: "owner" }, "started")).toEqual({ organizationId: "started", policyUserId: "owner" });
        await expect(threadPolicySpace(ctxOf({ kind: "none" }, {}, stored).ctx, "t1")).resolves.toEqual({ organizationId: ORG, policyUserId: "owner" });
    });

    it("refuses a thread that cannot be read, which is not a personal chat", async () => {
        await expect(threadPolicySpace(ctxOf({ kind: "none" }, {}, null).ctx, "t1")).rejects.toBeInstanceOf(OrganizationModelPolicyError);
        await expect(threadPolicySpace({ runQuery: vi.fn().mockRejectedValue(new Error("down")) } as never, "t1")).rejects.toBeInstanceOf(
            OrganizationModelPolicyError,
        );
    });

    it("marks a thread with no organization of its own, in a session that could not be placed, as unknown", () => {
        expect(spaceOfThread({ userId: "owner" }, null, true)).toMatchObject({ organizationId: null, organizationUnknown: true });
        expect(spaceOfThread({ organizationId: ORG, userId: "owner" }, null, true)).not.toHaveProperty("organizationUnknown");
    });
});

describe("a user's own endpoint", () => {
    const CUSTOM = "custom:abc/some-model";

    it("is outside an organization's model list", async () => {
        expect(parseCustomModelId(CUSTOM)).not.toBeNull();

        const rules = await loadModelFilterRules(ctxOf({ allowed: [MINI], kind: "list" }).ctx, "member", { organizationId: ORG });

        await expect(resolveRunModel({ runQuery: vi.fn() } as never, CUSTOM, "member", rules)).rejects.toMatchObject({
            kind: "organization-policy",
            message: ORGANIZATION_ENDPOINT_MESSAGE,
        });
    });

    it("is reached as before in an organization with no list", async () => {
        const rules = await loadModelFilterRules(ctxOf({ kind: "none" }).ctx, "member", { organizationId: ORG });
        const runQuery = vi.fn(async () => null);

        // No endpoint is stored here, so the run gets as far as the lookup the list would have stopped it before.
        await expect(resolveRunModel({ runQuery } as never, CUSTOM, "member", rules)).rejects.toMatchObject({ kind: "custom-endpoint" });
    });
});

describe("a user's own endpoint under a provider list", () => {
    it("is outside an organization that lists only providers", async () => {
        const rules = await loadModelFilterRules(ctxOf({ kind: "list", providers: ["openrouter"] }).ctx, "member", { organizationId: ORG });

        await expect(resolveRunModel({ runQuery: vi.fn() } as never, "custom:abc/some-model", "member", rules)).rejects.toMatchObject({
            kind: "organization-policy",
            message: ORGANIZATION_ENDPOINT_MESSAGE,
        });
    });
});

describe("background and utility models", () => {
    it("skips a background step when the organization's policy cannot be read", async () => {
        await expect(resolveBackgroundModel(ctxOf({ kind: "refused" }).ctx, "member", MINI, { organizationId: ORG })).resolves.toBeUndefined();
    });

    it("picks only a model the organization's list allows", async () => {
        const free = MODEL_REGISTRY.find((model) => model.id === MINI);

        expect(free).toBeDefined();
        await expect(resolveBackgroundModel(ctxOf({ allowed: [MINI], kind: "list" }).ctx, "member", MINI, { organizationId: ORG })).resolves.toMatchObject({
            model: MINI,
        });
        await expect(
            resolveBackgroundModel(ctxOf({ allowed: ["no/such-model"], kind: "list" }).ctx, "member", MINI, { organizationId: ORG }),
        ).resolves.toBeUndefined();
    });

    it("answers a refused policy to a person as a BAD_REQUEST naming the organization's policy", async () => {
        await expect(
            getUtilityModelForUser(ctxOf({ kind: "refused" }).ctx, async () => new Response("{}"), { space: { organizationId: ORG }, userId: "member" }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST", message: ORGANIZATION_MODEL_POLICY_MESSAGE });
    });
});

describe("a collaborator's side question or page edit", () => {
    it("is judged by the content owner's membership when the call's space names the owner", async () => {
        const { ctx, orgReads } = ctxOf({ allowed: [MINI], kind: "list" });

        await getUtilityModelForUser(ctx, async () => new Response("{}"), {
            filterUserId: "owner",
            space: { organizationId: ORG, policyUserId: "owner" },
            userId: "collaborator",
        });

        expect(orgReads).toEqual([{ organizationId: ORG, policyUserId: "owner" }]);
    });
});

describe("a job on the sender's shard, for a chat on another", () => {
    it("uses the space the run handed over for a chat this shard does not hold (a collaborator's memory job)", async () => {
        await expect(jobPolicySpace(ctxOf({ kind: "none" }, {}, null).ctx, "t1", { organizationId: ORG, policyUserId: "owner" })).resolves.toEqual({
            organizationId: ORG,
            policyUserId: "owner",
        });
    });

    it("is personal for a chat this shard does not hold, when no space came with the job (no policy)", async () => {
        await expect(jobPolicySpace(ctxOf({ kind: "none" }, {}, null).ctx, "t1", {})).resolves.toEqual({ organizationId: null });
    });

    it("lets the chat decide when this shard holds it: the organization the run started in only fills a chat with none", async () => {
        const filed = ctxOf({ kind: "none" }, {}, { organizationId: ORG, userId: "owner" }).ctx;
        const unfiled = ctxOf({ kind: "none" }, {}, { userId: "owner" }).ctx;

        // A chat filed under org A, run from a session in org B: A's list holds, never B's.
        await expect(jobPolicySpace(filed, "t1", { organizationId: "org-b", policyUserId: "someone" })).resolves.toEqual({
            organizationId: ORG,
            policyUserId: "owner",
        });
        await expect(jobPolicySpace(unfiled, "t1", { organizationId: "org-b" })).resolves.toEqual({ organizationId: "org-b", policyUserId: "owner" });
    });

    it("refuses only a read that fails", async () => {
        await expect(jobPolicySpace({ runQuery: vi.fn().mockRejectedValue(new Error("down")) } as never, "t1", {})).rejects.toBeInstanceOf(
            OrganizationModelPolicyError,
        );
    });
});

describe("media and voice models", () => {
    const call = { modelId: "fal-ai/flux/dev", organizationId: ORG, threadId: "workflow", userId: "member" };

    it("refuses a model the list does not name, and allows one it does", async () => {
        await expect(assertOrganizationAllowsModel(ctxOf({ allowed: [MINI], kind: "list" }).ctx, call)).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: ORGANIZATION_MODEL_NOT_LISTED_MESSAGE,
        });
        await expect(assertOrganizationAllowsModel(ctxOf({ allowed: [call.modelId], kind: "list" }).ctx, call)).resolves.toBeUndefined();
    });

    it("allows any model when there is no list, and reads nothing for a personal call", async () => {
        const { ctx, orgReads } = ctxOf(new Error("must not be read"));

        await expect(assertOrganizationAllowsModel(ctxOf({ kind: "none" }).ctx, call)).resolves.toBeUndefined();
        await expect(assertOrganizationAllowsModel(ctx, { ...call, organizationId: null })).resolves.toBeUndefined();
        expect(orgReads).toEqual([]);
    });

    it("holds a media or voice model to the provider list: refused outside it, allowed inside it, an unknown model refused", async () => {
        const fal = { ...call, modelId: MODEL_REGISTRY.find((model) => model.provider === "fal")!.id };
        const refusal = { code: "FORBIDDEN", message: ORGANIZATION_MODEL_NOT_LISTED_MESSAGE };

        await expect(assertOrganizationAllowsModel(ctxOf({ kind: "list", providers: ["openrouter"] }).ctx, fal)).rejects.toMatchObject(refusal);
        await expect(assertOrganizationAllowsModel(ctxOf({ kind: "list", providers: ["fal"] }).ctx, fal)).resolves.toBeUndefined();
        await expect(
            assertOrganizationAllowsModel(ctxOf({ kind: "list", providers: ["fal"] }).ctx, { ...fal, modelId: "no/such-model" }),
        ).rejects.toMatchObject(refusal);
        // Both lists must allow it.
        await expect(assertOrganizationAllowsModel(ctxOf({ allowed: [MINI], kind: "list", providers: ["fal"] }).ctx, fal)).rejects.toMatchObject(refusal);
        await expect(assertOrganizationAllowsModel(ctxOf({ allowed: [fal.modelId], kind: "list", providers: ["fal"] }).ctx, fal)).resolves.toBeUndefined();
    });

    it("lets a provider-only list name the provider of the speech model and of the voice transcription model", async () => {
        // The speech model is a registry model; the transcription model is not, so its provider is the one the gateway route runs.
        expect(MODEL_LOOKUP.get(DEFAULT_SPEECH_MODEL)?.provider).toBe("fal");
        expect(MODEL_LOOKUP.get(VOICE_TRANSCRIPTION_MODEL)).toBeUndefined();

        for (const [modelId, provider] of [
            [DEFAULT_SPEECH_MODEL, "fal"],
            [VOICE_TRANSCRIPTION_MODEL, "openai"],
        ] as const) {
            await expect(assertOrganizationAllowsModel(ctxOf({ kind: "list", providers: [provider] }).ctx, { ...call, modelId })).resolves.toBeUndefined();
            await expect(assertOrganizationAllowsModel(ctxOf({ kind: "list", providers: ["openrouter"] }).ctx, { ...call, modelId })).rejects.toMatchObject({
                code: "FORBIDDEN",
            });
        }

        // A model list naming the transcription model is judged as before.
        await expect(
            assertOrganizationAllowsModel(ctxOf({ allowed: [VOICE_TRANSCRIPTION_MODEL], kind: "list" }).ctx, { ...call, modelId: VOICE_TRANSCRIPTION_MODEL }),
        ).resolves.toBeUndefined();
    });

    it("refuses when the policy cannot be read", async () => {
        await expect(assertOrganizationAllowsModel(ctxOf({ kind: "refused" }).ctx, call)).rejects.toBeInstanceOf(OrganizationModelPolicyError);
        await expect(assertOrganizationAllowsModel(ctxOf(new Error("down")).ctx, call)).rejects.toBeInstanceOf(OrganizationModelPolicyError);
    });

    it("takes the space of the chat the call is for when it names one", async () => {
        const { ctx, orgReads } = ctxOf({ allowed: [call.modelId], kind: "list" }, {}, { organizationId: "thread-org", userId: "owner" });

        await assertOrganizationAllowsModel(ctx, { ...call, organizationId: null, threadId: "t1" });

        expect(orgReads).toEqual([{ organizationId: "thread-org", policyUserId: "owner" }]);
    });
});

describe("what a person is told", () => {
    it("names the organization's policy when its model calls are refused", () => {
        expect(toUserFacingError(new OrganizationModelPolicyError())).toBe(ORGANIZATION_MODEL_POLICY_MESSAGE);
        expect(ORGANIZATION_MODEL_POLICY_MESSAGE).toContain("organization");
        expect(ORGANIZATION_MODEL_POLICY_MESSAGE).toContain("policy");
    });
});

describe("coding agents on a paired computer", () => {
    const ctxWith = (document: string | null) =>
        ({
            db: {
                member: {
                    findFirst: async () => {
                        return { _id: "m" };
                    },
                },
                organizationPolicies: { findFirst: async () => (document === null ? null : { document, organizationId: ORG }) },
            },
            runQuery: vi.fn(),
        }) as never;

    beforeEach(() => {
        vi.resetModules();
    });

    it("are refused while the organization lists the models, whatever its cap, and when its policy cannot be read", async () => {
        const policy = (extra: object) => JSON.stringify({ permissionCap: "auto", schemaVersion: 1, ...extra });

        expect(await hostOrganizationRefusalCode(ctxWith(policy({ models: { allowed: [MINI] } })), ORG, "member")).toBe("not_allowed");
        expect(await hostOrganizationRefusalCode(ctxWith(policy({ providers: { allowed: ["openrouter"] } })), ORG, "member")).toBe("not_allowed");
        expect(await hostOrganizationRefusalCode(ctxWith("{ not json"), ORG, "member")).toBe("not_allowed");
        expect(await hostOrganizationRefusalCode(ctxWith(policy({})), ORG, "member")).toBeNull();
        expect(await hostOrganizationRefusalCode(ctxWith(null), ORG, "member")).toBeNull();
        expect(await hostOrganizationRefusalCode(ctxWith(null), null, "member")).toBeNull();
    });
});
