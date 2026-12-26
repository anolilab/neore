/** The audit log: what is written and when, who may read it, that it holds ids and fixed words only, and how it ends. */
import { lunoraTest } from "@lunora/testing";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { anonymiseAuditEvents, eraseAuditEventsOfOrganization, listAuditEventsForExport, sweepExpiredAuditEvents } from "./audit-gdpr";
import { AUDIT_KINDS, AUDIT_RETENTION_MS } from "./audit-kinds";
import { AUDIT_PAGE, listAuditEvents, readAuditExportPage, startAuditExport } from "./audit-log";
import { isFixedWord, recordAccountAuditEvent, recordAuditEvent, writeAuditEvents } from "./audit-record";
import { resetOrganizationSecurity, setAuditLog, setSignInRule } from "./functions";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const OWNER = "user-owner";
const MEMBER = "user-member";

const { sessionFrom, sessions } = vi.hoisted(() => {
    const sessionByUser = new Map<string, { id: string; role: string } | null>();

    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? {
                      activeOrganization: sessionByUser.get(userId) ?? null,
                      email: `${userId}@example.com`,
                      isAdmin: userId === "user-admin",
                      name: userId,
                      userId,
                  }
                : null;
        },
        sessions: sessionByUser,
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

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../lib/feature-flag", () => {
    return { readFeatureFlag: async () => true };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => {} };
});

describe("the organization audit log", () => {
    let t: ReturnType<typeof lunoraTest>;

    beforeAll(async () => {
        registerModule(registry, "organization_security_settings", await import("./settings"));
    });

    const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => await t.run(callback as never);
    const as = (userId: string) => t.withIdentity({ sessionId: `s-${userId}`, userId } as never);
    const rows = async () => {
        const { page } = await run(async (ctx) => await ctx.db.organizationAuditEvents.findMany({ orderBy: [{ at: "asc" }], where: {} }));

        return page as Record<string, unknown>[];
    };
    const list = async (userId: string, args: object = {}) =>
        (await as(userId).query(listAuditEvents as never, args as never)) as { continueCursor: string | null; page: Record<string, any>[] };
    const pageOf = async (args: object = {}) => {
        const { page } = await list(OWNER, args);

        return page;
    };
    const turnOn = async (organizationId = ORG) => {
        await run(async (ctx) => await ctx.db.insert("organizationSecurity", { auditLogSince: 1, organizationId, revision: 1, updatedAt: 1 }));
    };
    const insert = async (count: number, fields: object = {}) => {
        await run(async (ctx) => {
            for (let index = 0; index < count; index += 1) {
                await ctx.db.insert("organizationAuditEvents", {
                    actorId: MEMBER,
                    at: 1000 + Math.floor(index / 3),
                    eventKey: crypto.randomUUID(),
                    kind: "member.joined",
                    organizationId: ORG,
                    ...fields,
                });
            }
        });
    };

    beforeEach(async () => {
        sessions.clear();
        sessions.set(OWNER, { id: ORG, role: "owner" });
        sessions.set(MEMBER, { id: ORG, role: "member" });
        t = lunoraTest(schema);

        await run(async (ctx) => {
            for (const id of [OWNER, MEMBER, "user-admin"]) {
                await ctx.db.insert(
                    "user",
                    { _id: id, createdAt: 1, email: `${id}@example.com`, emailVerified: true, name: `Name of ${id}`, twoFactorEnabled: true, updatedAt: 1 },
                    { allowExplicitId: true },
                );
            }

            await ctx.db.insert(
                "session",
                { _id: `s-${OWNER}`, createdAt: 1, expiresAt: Date.now() + 3_600_000, secondFactorKind: "totp", token: "t", updatedAt: 1, userId: OWNER },
                { allowExplicitId: true },
            );

            for (const id of [ORG, OTHER_ORG]) {
                await ctx.db.insert("organization", { _id: id, createdAt: 1, name: id, slug: id }, { allowExplicitId: true });
            }

            await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "owner", userId: OWNER });
            await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "member", userId: MEMBER });
            await ctx.db.insert("member", { createdAt: 1, organizationId: OTHER_ORG, role: "member", userId: MEMBER });
        });
    });

    describe("writing", () => {
        it("writes nothing for an organization that keeps no log", async () => {
            await run(async (ctx) => await recordAuditEvent(ctx, ORG, { actorId: OWNER, kind: "policy.changed" }));
            await run(async (ctx) => await recordAccountAuditEvent(ctx, MEMBER, { actorId: MEMBER, kind: "password.changed" }));

            expect(await rows()).toStrictEqual([]);
        });

        it("writes what a person did to their account into each of their organizations that keeps a log, and no other", async () => {
            await turnOn(ORG);
            await run(async (ctx) => await recordAccountAuditEvent(ctx, MEMBER, { actorId: MEMBER, kind: "password.changed" }));

            expect(await rows()).toMatchObject([{ actorId: MEMBER, kind: "password.changed", organizationId: ORG }]);
        });

        it("writes one row for a job that runs twice", async () => {
            await turnOn();

            const event = { actorId: MEMBER, at: 5, eventKey: "e1", kind: "session.started", organizationIds: [ORG, OTHER_ORG], to: "password+second_factor" };

            await run(async (ctx) => await ctx.runMutation(writeAuditEvents, event));
            await run(async (ctx) => await ctx.runMutation(writeAuditEvents, event));

            expect(await rows()).toHaveLength(1);
            expect(await rows()).toMatchObject([{ at: 5, organizationId: ORG, to: "password+second_factor" }]);
        });

        it("does not bring back the id of an account erased before a late job runs", async () => {
            await turnOn();
            await run(
                async (ctx) =>
                    await ctx.runMutation(writeAuditEvents, {
                        actorId: OWNER,
                        at: 5,
                        eventKey: "late",
                        kind: "member.removed",
                        organizationIds: [ORG],
                        subjectId: "user-erased",
                    }),
            );

            expect(await rows()).toMatchObject([{ actorId: OWNER, subjectId: "deleted-user" }]);
        });

        it.each(["My secret project", "nk_abc def", "Zoë", "", "=1+1", "a".repeat(254), "line\nbreak"])("keeps no text a person typed (%j)", async (text) => {
            await turnOn();
            await run(async (ctx) => await recordAuditEvent(ctx, ORG, { actorId: OWNER, from: text, kind: "policy.changed", to: text }));

            const [row] = await rows();

            expect(row).not.toHaveProperty("from");
            expect(row).not.toHaveProperty("to");
        });

        it("knows the words it is given", () => {
            for (const known of ["owner", "account_deleted", "password+second_factor+app:mobile", "models,permissionCap", "magic_link"]) {
                expect(isFixedWord(known)).toBe(true);
            }
        });
    });

    describe("turning it on and off", () => {
        const change = async (isOn: boolean, expectedRevision: number) =>
            await as(OWNER).action(setAuditLog as never, { expectedRevision, isOn, organizationId: ORG } as never);

        it("starts and ends with an entry, and records a rule change between them", async () => {
            await change(true, 0);
            await as(OWNER).action(setSignInRule as never, { expectedRevision: 1, organizationId: ORG, signInRule: "strong" } as never);
            await change(false, 2);
            await as(OWNER).action(setSignInRule as never, { expectedRevision: 3, organizationId: ORG, signInRule: null } as never);

            const written = await rows();

            expect(written.map((row) => row.kind)).toStrictEqual(["audit_log.turned_on", "security.sign_in_rule_changed", "audit_log.turned_off"]);
            expect(written[1]).toMatchObject({ actorId: OWNER, from: "none", to: "strong" });
        });

        it("survives a reset of the rules by support, which it records without saying who", async () => {
            await change(true, 0);
            await as("user-admin").mutation(resetOrganizationSecurity as never, { organizationId: ORG } as never);

            const written = await rows();

            expect(written.at(-1)).toMatchObject({ actorId: "support", kind: "security.reset_by_support" });
            expect(JSON.stringify(written)).not.toContain("user-admin");
        });
    });

    describe("reading", () => {
        it("is for an owner of the active organization only, by the role as it is now", async () => {
            await insert(1);
            await expect(list(MEMBER)).rejects.toMatchObject({ code: "FORBIDDEN" });
            await expect(as(MEMBER).mutation(startAuditExport as never, { format: "csv" } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
            await expect(as(MEMBER).query(readAuditExportPage as never, { before: 9e15, cursor: null } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });

            await run(async (ctx) => {
                const row = await ctx.db.member.findFirst({ where: { organizationId: ORG, userId: OWNER } });

                await ctx.db.patch("member", row._id, { role: "admin" });
            });
            await expect(list(OWNER)).rejects.toMatchObject({ code: "FORBIDDEN" });
        });

        it("never shows another organization's events, whatever is asked for", async () => {
            await insert(2);
            await insert(3, { organizationId: OTHER_ORG });

            expect(await pageOf()).toHaveLength(2);
            expect(await pageOf({ personId: MEMBER })).toHaveLength(2);
            expect(await pageOf({ cursor: "9999999999999:zzz" })).toHaveLength(2);

            sessions.set(OWNER, { id: OTHER_ORG, role: "owner" });
            await expect(list(OWNER)).rejects.toMatchObject({ code: "FORBIDDEN" });
        });

        it("pages through events that share a time without a gap or a repeat", async () => {
            await insert(AUDIT_PAGE * 2 + 7);

            const seen: string[] = [];
            let cursor: string | null = null;

            do {
                const page: Awaited<ReturnType<typeof list>> = await list(OWNER, { cursor });

                seen.push(...page.page.map((entry) => String(entry.id)));
                cursor = page.continueCursor;
            } while (cursor !== null);

            expect(seen).toHaveLength(AUDIT_PAGE * 2 + 7);
            expect(new Set(seen).size).toBe(seen.length);
        });

        it("names people as they are now, an invitation's address, support and an erased account", async () => {
            await run(async (ctx) => {
                await ctx.db.insert(
                    "invitation",
                    {
                        _id: "inv-1",
                        createdAt: 1,
                        email: "new@example.com",
                        expiresAt: 9e15,
                        inviterId: OWNER,
                        organizationId: ORG,
                        role: "member",
                        status: "pending",
                    },
                    { allowExplicitId: true },
                );
                await ctx.db.insert(
                    "invitation",
                    {
                        _id: "inv-2",
                        createdAt: 1,
                        email: "secret@example.com",
                        expiresAt: 9e15,
                        inviterId: MEMBER,
                        organizationId: OTHER_ORG,
                        role: "member",
                        status: "pending",
                    },
                    { allowExplicitId: true },
                );
            });
            await insert(1, { actorId: OWNER, at: 5, itemId: "inv-1", kind: "invitation.sent" });
            await insert(1, { actorId: OWNER, at: 4, itemId: "inv-2", kind: "invitation.sent" });
            await insert(1, { actorId: "support", at: 3, kind: "support.acted_as_member", subjectId: MEMBER });
            await insert(1, { actorId: "deleted-user", at: 2, kind: "member.left" });

            const { page } = await list(OWNER);

            expect(page[0]).toMatchObject({
                actor: { email: "user-owner@example.com", name: "Name of user-owner", type: "person" },
                invited: "new@example.com",
            });
            // An invitation of another organization is not looked up, even if a row named one.
            expect(page[1]).not.toHaveProperty("invited");
            expect(page[2]).toMatchObject({ actor: { type: "support" }, subject: { id: MEMBER, type: "person" } });
            expect(page[3]).toMatchObject({ actor: { type: "deleted" } });
        });

        it("filters by group, person and time, and refuses a group it does not know", async () => {
            await insert(1, { at: 10, kind: "policy.changed" });
            await insert(1, { actorId: OWNER, at: 20, kind: "member.removed", subjectId: MEMBER });
            await insert(1, { actorId: OWNER, at: 30, kind: "session.started" });

            const kinds = async (args: object) => {
                const page = await pageOf(args);

                return page.map((entry) => String(entry.kind));
            };

            expect(await kinds({ group: "settings" })).toStrictEqual(["policy.changed"]);
            expect(await kinds({ personId: MEMBER })).toStrictEqual(["member.removed", "policy.changed"]);
            expect(await kinds({ after: 20, before: 30 })).toStrictEqual(["member.removed"]);
            await expect(list(OWNER, { group: "everything" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
            await expect(list(OWNER, { cursor: "nonsense" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        });

        it("writes an export down, and leaves that entry out of it", async () => {
            await turnOn();
            await insert(3);

            const { before } = (await as(OWNER).mutation(startAuditExport as never, { format: "csv" } as never)) as { before: number };
            const exported = (await as(OWNER).query(readAuditExportPage as never, { before, cursor: null } as never)) as { page: object[] };

            expect(exported.page).toHaveLength(3);
            const written = await rows();

            expect(written.at(-1)).toMatchObject({ actorId: OWNER, kind: "audit_log.exported", to: "csv" });
        });
    });

    describe("ending", () => {
        it("keeps an erased account's events without its id", async () => {
            await insert(12);
            await insert(1, { actorId: OWNER, kind: "member.removed", subjectId: MEMBER });

            const drain = async (): Promise<number> => {
                const { hasMore } = await run(async (ctx) => await ctx.runMutation(anonymiseAuditEvents, { userId: MEMBER }));

                return hasMore ? 1 + (await drain()) : 1;
            };

            expect(await drain()).toBeGreaterThan(1);
            expect(await rows()).toHaveLength(13);
            expect(JSON.stringify(await rows())).not.toContain(MEMBER);
        });

        it("goes with its organization, and after twelve months", async () => {
            await insert(2, { at: Date.now() - AUDIT_RETENTION_MS - 1000 });
            await insert(2, { at: Date.now() });
            await insert(2, { at: Date.now(), organizationId: OTHER_ORG });
            await run(async (ctx) => await ctx.runMutation(sweepExpiredAuditEvents, {}));
            expect(await rows()).toHaveLength(4);

            await run(async (ctx) => await ctx.runMutation(eraseAuditEventsOfOrganization, { organizationId: ORG }));
            const left = await rows();

            expect(left.map((row) => row.organizationId)).toStrictEqual([OTHER_ORG, OTHER_ORG]);
        });

        it("gives a person what names them, without anyone else in it", async () => {
            await insert(1, { actorId: OWNER, kind: "member.role_changed", subjectId: MEMBER, to: "admin" });

            const exported = await run(async (ctx) => await ctx.runQuery(listAuditEventsForExport, { cursor: null, role: "subject", userId: MEMBER }));

            expect(exported).toMatchObject({ page: [{ kind: "member.role_changed", role: "subject", to: "admin" }] });
            expect(JSON.stringify(exported)).not.toContain(OWNER);
        });
    });

    it("lists each kind in one group", () => {
        const kinds = Object.values(AUDIT_KINDS).flat();

        expect(new Set(kinds).size).toBe(kinds.length);
    });
});
