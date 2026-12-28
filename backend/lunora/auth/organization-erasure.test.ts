/**
 * What is queued when an organization is deleted: the set `queueOrganizationErasure` names, and that better-auth's own delete route
 * (`/organization/delete`, through the hook in `auth.ts`) queues exactly that set and nothing when it fails.
 */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { queueOrganizationErasure } from "./organization-erasure";

const SITE = "http://localhost:3000";
const PASSWORD = "a-long-enough-password"; // secret-scanner:allow

/** The functions a deleted organization's rows are removed by, in the order they are queued. */
const ERASURE_JOBS = [
    "billing_gdpr:cancelBilling",
    "auth_organization_policy_erase:deleteOrganizationPolicy",
    "auth_organization_teams_erase:deleteOrganizationTeams",
    "organization_security_erase:deleteOrganizationSecurity",
    "organization_security_audit_gdpr:eraseAuditEventsOfOrganization",
    "projects_gdpr:eraseOrganizationRepositories",
    "agent_org_share_jobs:eraseOrganizationShares",
    "sharing_history_gdpr:eraseSharingEventsOfOrganization",
    "acp_gateway_token_eligibility:fanOutOrganizationHostTokens",
    "project_notes_sweep:pruneProjectNoteGrants",
    "content_proposals_jobs:eraseProposalsOfOrganization",
    "auth_organization_invitations_erase:deleteOrganizationInvitations",
    "lib_document_history:eraseHistoryOfOrganization",
];

const queued = (organizationId: string) =>
    jobsQueueMessages
        .map((message) => message.body as { args: Record<string, unknown>; functionPath: string })
        .filter((body) => body.args["organizationId"] === organizationId || body.args["referenceId"] === organizationId);

beforeEach(() => {
    jobsQueueMessages.length = 0;
});

describe(queueOrganizationErasure, () => {
    it("queues the thirteen jobs that remove what belongs to a deleted organization, each for that organization alone", async () => {
        await queueOrganizationErasure("org_1");

        expect(queued("org_1").map((body) => body.functionPath)).toStrictEqual(ERASURE_JOBS);
        expect(jobsQueueMessages).toHaveLength(ERASURE_JOBS.length);
        expect(queued("org_1")[0]?.args).toStrictEqual({ erase: true, referenceId: "org_1" });
    });
});

describe("better-auth's delete route", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", SITE);
        vi.stubEnv("SIGNUP_INVITE_ONLY", "false");
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    const post = (path: string, body: object, cookie?: string) =>
        new Request(`${SITE}/api/auth${path}`, {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json", origin: SITE, ...(cookie && { cookie }) },
            method: "POST",
        });

    const cookieOf = (response: Response): string =>
        response.headers
            .getSetCookie()
            .map((value) => value.split(";", 1)[0])
            .join("; ");

    const createTestAuth = async () => {
        const { buildAuthConfig } = await import("../auth");
        const db: Record<string, Record<string, unknown>[]> = {};
        const namespace = {
            get: () => {
                return { fetch: async () => Response.json({ result: null }) };
            },
            idFromName: (name: string) => name,
            jurisdiction: () => namespace,
        };
        // No organization lists a rule, and no access row exists: the access guard reads this and finds nothing to refuse.
        const statement = {
            all: async () => {
                return { results: [] };
            },
            first: async () => null,
        };
        const database = {
            prepare: () => {
                return { ...statement, bind: () => statement };
            },
        };
        const auth = betterAuth({
            ...buildAuthConfig({ AUTH_SECRET: "s".repeat(48), DB: database as never, SHARD: namespace as never }),
            baseURL: SITE,
            database: memoryAdapter(db),
        });
        const { tables } = await auth.$context;

        for (const table of Object.values(tables)) {
            db[table.modelName] ??= [];
        }

        return { auth, db };
    };

    /** A person with a session and an organization they own, written straight into the store: creating one needs no plan or mail here. */
    const withOrganization = async () => {
        const { auth, db } = await createTestAuth();
        const response = await auth.handler(post("/sign-up/email", { email: "owner@example.com", name: "Owner", password: PASSWORD }));
        const userId = ((await response.json()) as { user: { id: string } }).user.id;

        db.organization!.push({ createdAt: new Date(), id: "org_1", name: "Acme", slug: "acme" });
        db.member!.push({ createdAt: new Date(), id: "m1", organizationId: "org_1", role: "owner", userId });

        return { auth, cookie: cookieOf(response) };
    };

    it("queues the same jobs, for the organization it deleted", async () => {
        const { auth, cookie } = await withOrganization();

        const response = await auth.handler(post("/organization/delete", { organizationId: "org_1" }, cookie));

        const { jobsQueueMessages: sent } = await import("../../test/stubs/cloudflare-workers");

        expect(response.status).toBe(200);
        expect(sent.map((message) => (message.body as { functionPath: string }).functionPath)).toStrictEqual(ERASURE_JOBS);
    });

    it("queues nothing when the delete is refused", async () => {
        const { auth } = await withOrganization();

        const response = await auth.handler(post("/organization/delete", { organizationId: "org_1" }));

        const { jobsQueueMessages: sent } = await import("../../test/stubs/cloudflare-workers");

        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(sent).toHaveLength(0);
    });
});
