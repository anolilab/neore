import { createHmac } from "node:crypto";

import { apiKey } from "@better-auth/api-key";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { admin, magicLink, organization, twoFactor } from "better-auth/plugins";
import { beforeEach, describe, expect, it } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { createSqliteD1 } from "../../test/sqlite-d1";
import { organizationAccessGuard, SESSION_PROOF_FIELDS } from "./organization-access-guard";
import type { RouteAuditEvent } from "./organization-audit";
import { createAuditSink, organizationAudit } from "./organization-audit";

/** What the real better-auth routes tell the audit log: the right event, organization and people, and never what a person typed. */
const BASE = "https://app.test";
const PASSWORD = "correct horse battery";
const ENDED_COOKIE = /max-age=0/iu;

interface Row {
    [column: string]: unknown;
    id: string;
}

const createWorld = () => {
    const database: Record<string, Row[]> = Object.fromEntries(
        ["account", "apikey", "invitation", "member", "organization", "session", "team", "teamMember", "twoFactor", "user", "verification"].map((name) => [
            name,
            [],
        ]),
    );
    const events: RouteAuditEvent[] = [];
    const links: string[] = [];
    const auth = betterAuth({
        baseURL: BASE,
        database: memoryAdapter(database),
        emailAndPassword: { enabled: true },
        plugins: [
            apiKey({ rateLimit: { enabled: false } }),
            magicLink({
                sendMagicLink: async ({ url }) => {
                    links.push(url);
                },
            }),
            organization({ teams: { enabled: true } }),
            admin(),
            twoFactor({ allowPasswordless: true }),
            organizationAccessGuard({
                onTwoFactorChanged: async ({ enabled, userId }) => {
                    events.push({ accountId: userId, actorId: userId, kind: enabled ? "two_factor.turned_on" : "two_factor.turned_off" });
                },
            }),
            organizationAudit(async (event) => {
                events.push(event);
            }),
        ],
        rateLimit: { enabled: false },
        secret: "test-secret-test-secret-test-secret-00",
        session: { additionalFields: { clientGrant: { input: false, required: false, type: "string" }, ...SESSION_PROOF_FIELDS } },
    });

    const person = (email: string) => {
        const cookies = new Map<string, string>();
        const send = async (path: string, body?: unknown): Promise<Record<string, any>> => {
            const response = await auth.handler(
                new Request(path.startsWith("http") ? path : `${BASE}/api/auth${path}`, {
                    headers: { "content-type": "application/json", cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "), origin: BASE },
                    ...(body !== undefined && { body: JSON.stringify(body), method: "POST" }),
                }),
            );

            for (const cookie of response.headers.getSetCookie()) {
                const [pair = ""] = cookie.split(";", 1);
                const at = pair.indexOf("=");

                if (at === pair.length - 1 || ENDED_COOKIE.test(cookie)) {
                    cookies.delete(pair.slice(0, at));
                } else {
                    cookies.set(pair.slice(0, at), pair.slice(at + 1));
                }
            }

            return ((await response.json().catch(() => null)) ?? {}) as Record<string, any>;
        };

        return {
            email,
            forget: () => {
                cookies.clear();
            },
            id: () => database.user!.find((row) => row.email === email)!.id,
            send,
            signUp: async () => await send("/sign-up/email", { email, name: "Ada Lovelace", password: PASSWORD }),
        };
    };

    return {
        auth,
        database,
        events,
        links,
        person,
        /** The events since the last call. */
        taken: () => {
            const taken = [...events];

            events.length = 0;

            return taken;
        },
    };
};

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const codeOf = (totpURI: string): string => {
    const bits = [...new URL(totpURI).searchParams.get("secret")!].map((letter) => BASE32.indexOf(letter).toString(2).padStart(5, "0")).join("");
    const key = Buffer.from((bits.match(/.{8}/gu) ?? []).map((byte) => Number.parseInt(byte, 2)));
    const counter = Buffer.alloc(8);

    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));

    const digest = createHmac("sha1", key).update(counter).digest();

    return String((digest.readUInt32BE(digest.at(-1)! % 16) % 2 ** 31) % 1_000_000).padStart(6, "0");
};

describe("what better-auth's routes tell the audit log", () => {
    let world: ReturnType<typeof createWorld>;
    let owner: ReturnType<ReturnType<typeof createWorld>["person"]>;
    let member: ReturnType<ReturnType<typeof createWorld>["person"]>;
    let organizationId: string;

    beforeEach(async () => {
        world = createWorld();
        owner = world.person("owner@example.com");
        member = world.person("member@example.com");
        await owner.signUp();
        await member.signUp();
        ({ id: organizationId } = (await owner.send("/organization/create", { name: "Acme", slug: "acme" })) as { id: string });

        const invitation = await owner.send("/organization/invite-member", { email: member.email, organizationId, role: "member" });

        expect(world.taken().at(-1)).toMatchObject({ actorId: owner.id(), itemId: invitation.id, kind: "invitation.sent", organizationId, to: "member" });
        await member.send("/organization/accept-invitation", { invitationId: invitation.id });
        expect(world.taken()).toStrictEqual([
            { accountId: member.id(), actorId: member.id(), itemId: invitation.id, kind: "member.joined", organizationId, to: "member" },
        ]);
    });

    it("records a role change with both roles, a removal, and an update by field name only", async () => {
        const row = world.database.member!.find((entry) => entry.userId === member.id())!;

        await owner.send("/organization/update-member-role", { memberId: row.id, organizationId, role: "admin" });
        await owner.send("/organization/update", { data: { name: "Secret merger with Beta" }, organizationId });
        await owner.send("/organization/remove-member", { memberIdOrEmail: row.id, organizationId });

        const events = world.taken();

        expect(events).toMatchObject([
            { actorId: owner.id(), from: "member", kind: "member.role_changed", subjectId: member.id(), to: "admin" },
            { kind: "organization.updated", organizationId, to: "name" },
            { actorId: owner.id(), kind: "member.removed", organizationId, subjectId: member.id() },
        ]);
        expect(JSON.stringify(events)).not.toContain("Beta");
    });

    it("records that a member left", async () => {
        await member.send("/organization/leave", { organizationId });

        expect(world.taken()).toStrictEqual([{ accountId: member.id(), actorId: member.id(), kind: "member.left", organizationId }]);
    });

    it("records nothing for a refused call", async () => {
        await member.send("/organization/update", { data: { name: "Mine" }, organizationId });
        await member.send("/organization/invite-member", { email: "x@example.com", organizationId, role: "member" });
        await member.send("/change-password", { currentPassword: "wrong", newPassword: "another long password" });

        expect(world.taken()).toStrictEqual([]);
    });

    it("records teams, a removed one from what it was before", async () => {
        const team = await owner.send("/organization/create-team", { name: "Red", organizationId });

        // The organization left out, as better-auth allows: it is the team's own.
        await owner.send("/organization/set-active", { organizationId });
        await owner.send("/organization/add-team-member", { teamId: team.id, userId: member.id() });
        await owner.send("/organization/update-team", { data: { name: "Blue" }, teamId: team.id });
        await owner.send("/organization/remove-team", { organizationId, teamId: team.id });

        expect(world.taken()).toMatchObject([
            { itemId: team.id, kind: "team.created", organizationId },
            { itemId: team.id, kind: "team.member_added", organizationId, subjectId: member.id() },
            { itemId: team.id, kind: "team.updated", organizationId },
            { itemId: team.id, kind: "team.deleted", organizationId },
        ]);
    });

    it("records each sign-in once, by how it was proved, and none while the code is still out", async () => {
        const { totpURI } = await member.send("/two-factor/enable", { password: PASSWORD });

        await member.send("/two-factor/verify-totp", { code: codeOf(totpURI) });
        expect(world.taken().map((event) => event.kind)).toStrictEqual(["two_factor.turned_on"]);

        member.forget();
        await member.send("/sign-in/email", { email: member.email, password: "wrong password" });
        await member.send("/sign-in/email", { email: member.email, password: PASSWORD });
        expect(world.taken()).toStrictEqual([]);

        await member.send("/two-factor/verify-totp", { code: codeOf(totpURI) });
        expect(world.taken()).toStrictEqual([{ accountId: member.id(), actorId: member.id(), kind: "session.started", to: "password+second_factor" }]);

        member.forget();
        await member.send("/sign-in/magic-link", { email: member.email });
        await member.send(world.links.at(-1)!);
        expect(world.taken()).toMatchObject([{ kind: "session.started", to: "magic_link" }]);

        // A step-up in the open session is no new sign-in.
        await member.send("/two-factor/verify-totp", { code: codeOf(totpURI) });
        expect(world.taken()).toStrictEqual([]);
    });

    it("records a password change, and a key by its id, never its name or value", async () => {
        await member.send("/change-password", { currentPassword: PASSWORD, newPassword: "another long password" });

        const key = await member.send("/api-key/create", { name: "deploy bot of Ada" });

        await member.send("/api-key/delete", { keyId: key.id });

        const events = world.taken();

        expect(events).toMatchObject([
            { kind: "password.changed" },
            { accountId: member.id(), itemId: key.id, kind: "api_key.created" },
            { itemId: key.id, kind: "api_key.deleted" },
        ]);
        expect(JSON.stringify(events)).not.toContain("deploy bot");
        expect(JSON.stringify(events)).not.toContain(String(key.key));
    });

    it("records support acting as a member without saying who, and marks what they do", async () => {
        world.database.user!.find((row) => row.email === owner.email)!.role = "admin";
        await owner.send("/admin/impersonate-user", { userId: member.id() });

        const [event] = world.taken();

        expect(event).toStrictEqual({ accountId: member.id(), actorId: "support", kind: "support.acted_as_member", subjectId: member.id() });

        await owner.send("/organization/leave", { organizationId });
        expect(world.taken()).toMatchObject([{ actorId: member.id(), kind: "member.left", viaSupport: true }]);
    });
});

describe(createAuditSink, () => {
    const DDL = `
CREATE TABLE "member" ("userId" TEXT, "organizationId" TEXT);
CREATE TABLE "organizationSecurity" ("organizationId" TEXT, "auditLogSince" REAL);
INSERT INTO "member" VALUES ('u1', 'on'), ('u1', 'off'), ('u1', 'none');
INSERT INTO "organizationSecurity" VALUES ('on', 5), ('off', NULL);
`;

    beforeEach(() => {
        jobsQueueMessages.length = 0;
    });

    it("queues one job for the organizations that keep a log, and none when there is none", async () => {
        const sink = createAuditSink(createSqliteD1(DDL));

        await sink({ accountId: "u1", actorId: "u1", kind: "password.changed" });
        await sink({ accountId: "u1", actorId: "u1", kind: "member.left", organizationId: "off" });
        await sink({ accountId: "stranger", actorId: "stranger", kind: "password.changed" });

        expect(jobsQueueMessages).toHaveLength(1);
        expect(jobsQueueMessages[0]!.body.args).toMatchObject({ actorId: "u1", kind: "password.changed", organizationIds: ["on"] });
        expect(jobsQueueMessages[0]!.body.args).not.toHaveProperty("accountId");
    });

    it("never fails the route it listens to", async () => {
        await expect(createAuditSink(createSqliteD1("SELECT 1"))({ accountId: "u1", actorId: "u1", kind: "password.changed" })).resolves.toBeUndefined();
    });
});
