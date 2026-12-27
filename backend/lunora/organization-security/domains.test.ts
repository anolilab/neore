/** Who may list a domain, what proves it, and that the identity provider signs in the proved ones alone. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { domainOfEmail, normalizeDomain } from "./domain-name";
import { checkDomainProof } from "./domain-proof";
import { listProvedDomains, recheckDomains, recordRecheck } from "./domain-recheck";
import { addDomain, checkDomain, listDomains, removeDomain } from "./domains";
import { deleteOrganizationSecurity, sweepOrphanedOrganizationSecurity } from "./erase";

const ORG = "org-1";
const RIVAL = "org-2";
const OWNER = "user-owner";
const ADMIN = "user-admin-member";
const RIVAL_OWNER = "user-rival";

const { dns, flag, languages, mailer, mails, sessionFrom, sessions } = vi.hoisted(() => {
    const sessionByUser = new Map<string, { id: string; role: string }>();

    return {
        /** TXT records by name; `null` for a resolver that is down. */
        dns: { records: new Map<string, string[]>() as Map<string, string[]> | null },
        flag: { on: true },
        /** The language stored for each person (`userSettings.appLanguage`), by user id. */
        languages: new Map<string, string | null>(),
        mailer: { isDown: false },
        mails: [] as object[],
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: sessionByUser.get(userId) ?? null, email: `${userId}@example.com`, isAdmin: false, name: userId, userId }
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
// The owner's language is read on their own shard; here it comes from `languages`.
vi.mock("../lib/cross-shard", () => {
    return { callOnShard: async (_reference: unknown, { userId }: { userId: string }) => languages.get(userId) ?? null };
});
vi.mock("../email/functions", () => {
    return {
        sendDomainProofMissing: async (mail: object) => {
            if (mailer.isDown) {
                throw new Error("queue down");
            }

            mails.push(mail);
        },
    };
});
vi.mock("../lib/feature-flag", () => {
    return { readFeatureFlag: async () => flag.on };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => {} };
});

const resolver = async (input: RequestInfo | URL): Promise<Response> => {
    if (dns.records === null) {
        return new Response("down", { status: 502 });
    }

    const name = new URL(String(input)).searchParams.get("name") ?? "";
    const records = dns.records.get(name);

    return Response.json(
        records
            ? {
                  Answer: records.map((data) => {
                      return { data, type: 16 };
                  }),
                  Status: 0,
              }
            : { Status: 3 },
    );
};

describe(normalizeDomain, () => {
    it.each([
        ["Acme.COM", "acme.com"],
        [" acme.co.uk. ", "acme.co.uk"],
        ["mail.acme.com", "mail.acme.com"],
        ["bücher.de", "xn--bcher-kva.de"],
    ])("reads %s as %s", (value, expected) => {
        expect(normalizeDomain(value)).toBe(expected);
    });

    it.each([
        "",
        "com",
        "co.uk",
        "localhost",
        "acme.internal",
        "127.0.0.1",
        "[::1]",
        "https://acme.com",
        "acme.com/x",
        "acme.com:80",
        "a@acme.com",
        "acme .com",
        "victim.com,b.attacker.com",
        "acme_.com",
        "ａｃｍｅ.com",
        "ａcme.рф",
    ])("refuses %s", (value) => {
        expect(normalizeDomain(value)).toBeUndefined();
    });
});

it("refuses a name whose proof would not fit in DNS", () => {
    const label = "a".repeat(60);

    expect(normalizeDomain(`${label}.${label}.${label}.${"b".repeat(50)}.com`)).toBeDefined();
    expect(normalizeDomain(`${label}.${label}.${label}.${"b".repeat(58)}.com`)).toBeUndefined();
});

describe(domainOfEmail, () => {
    it("reads one address, in the same form", () => {
        expect(domainOfEmail("Ada@Bücher.DE")).toBe("xn--bcher-kva.de");
        expect(domainOfEmail("ada@evil.com@acme.com")).toBeUndefined();
        expect(domainOfEmail("acme.com")).toBeUndefined();
    });
});

describe(checkDomainProof, () => {
    const ask = async (records: string[] | null, status = 0) =>
        await checkDomainProof("acme.com", "t0ken", async () =>
            records === null
                ? new Response("no", { status: 500 })
                : Response.json({
                      Answer: records.map((data) => {
                          return { data, type: 16 };
                      }),
                      Status: status,
                  }),
        );

    it("finds the exact record, split into parts or beside others", async () => {
        await expect(ask(['"v=spf1 -all"', '"neore-verify=t0ken"'])).resolves.toBe("found");
        await expect(ask(['"neore-ver" "ify=t0ken"'])).resolves.toBe("found");
    });

    it("tells no proof from no answer", async () => {
        await expect(ask(['"neore-verify=t0ken2"'])).resolves.toBe("missing");
        await expect(ask([], 3)).resolves.toBe("missing");
        await expect(ask([], 2)).resolves.toBe("unknown");
        await expect(ask(null)).resolves.toBe("unknown");
    });
});

describe("an organization's domains", () => {
    let t: ReturnType<typeof lunoraTest>;

    beforeAll(async () => {
        registerModule(registry, "organization_security_domain_store", await import("./domain-store"));
        registerModule(registry, "organization_security_domain_recheck", { listProvedDomains, recheckDomains, recordRecheck });
        registerModule(registry, "organization_security_erase", { deleteOrganizationSecurity, sweepOrphanedOrganizationSecurity });
    });

    const as = (userId: string) => t.withIdentity({ sessionId: `s-${userId}`, userId } as never);
    const add = async (domain: string, userId = OWNER, organizationId = ORG) =>
        await as(userId).action(addDomain as never, { domain, organizationId } as never);
    const list = async (userId = OWNER): Promise<{ domain: string; id: string; isVerified: boolean; recordName: string; recordValue: string }[]> =>
        (await as(userId).query(listDomains as never, {} as never)) as never;
    const check = async (domainId: string, userId = OWNER, organizationId = ORG) =>
        await as(userId).action(checkDomain as never, { domainId, organizationId } as never);
    const rowsOf = async (table: string) => {
        const result = await t.run(async (ctx: any) => await ctx.db[table].findMany({ where: {} }));

        return result.page;
    };

    /** Adds a domain and publishes its record, unproved yet. */
    const addWithRecord = async (domain: string, userId = OWNER, organizationId = ORG): Promise<string> => {
        await add(domain, userId, organizationId);

        const listed = await list(userId);
        const row = listed.find((candidate) => candidate.domain === domain)!;

        dns.records!.set(row.recordName, [...(dns.records!.get(row.recordName) ?? []), `"${row.recordValue}"`]);

        return row.id;
    };

    beforeEach(async () => {
        vi.stubGlobal("fetch", resolver);
        flag.on = true;
        languages.clear();
        mails.length = 0;
        dns.records = new Map();
        sessions.clear();
        sessions.set(OWNER, { id: ORG, role: "owner" });
        sessions.set(ADMIN, { id: ORG, role: "admin" });
        sessions.set(RIVAL_OWNER, { id: RIVAL, role: "owner" });
        t = lunoraTest(schema);
        await t.run(async (ctx: any) => {
            for (const [organizationId, userId, role] of [
                [ORG, OWNER, "owner"],
                [ORG, ADMIN, "admin"],
                [RIVAL, RIVAL_OWNER, "owner"],
            ]) {
                await ctx.db.insert("member", { createdAt: 1, organizationId, role, userId });
            }

            for (const [userId, fields] of [
                [OWNER, {}],
                [ADMIN, {}],
                [RIVAL_OWNER, {}],
                ["phone", { clientGrant: "mobile", userId: OWNER }],
            ] as const) {
                await ctx.db.insert(
                    "session",
                    { _id: `s-${userId}`, createdAt: 1, expiresAt: Date.now() + 3_600_000, token: `t-${userId}`, updatedAt: 1, userId, ...fields },
                    { allowExplicitId: true },
                );
                await ctx.db.insert(
                    "user",
                    { _id: userId, createdAt: 1, email: `${userId}@example.com`, emailVerified: true, name: userId, updatedAt: 1 },
                    { allowExplicitId: true },
                );
            }

            await ctx.db.insert("organization", { _id: ORG, createdAt: 1, name: "Acme", slug: "acme" }, { allowExplicitId: true });
        });
    });

    it("is proved by its DNS record and nothing else", async () => {
        await add("Acme.com");

        const [row] = await list();

        expect(row).toMatchObject({ domain: "acme.com", isVerified: false, recordName: "_neore-verify.acme.com" });
        await expect(check(row!.id)).resolves.toStrictEqual({ result: "missing" });

        dns.records = null;
        await expect(check(row!.id)).resolves.toStrictEqual({ result: "unknown" });
        await expect(list()).resolves.toMatchObject([{ isVerified: false }]);

        dns.records = new Map([[row!.recordName, [`"${row!.recordValue}"`]]]);
        await expect(check(row!.id)).resolves.toStrictEqual({ result: "found" });
        await expect(list()).resolves.toMatchObject([{ isVerified: true }]);
    });

    it("is one organization's at a time, though anybody may list it", async () => {
        const mine = await addWithRecord("acme.com");
        const theirs = await addWithRecord("acme.com", RIVAL_OWNER, RIVAL);

        await check(mine);
        await expect(check(theirs, RIVAL_OWNER, RIVAL)).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(list(RIVAL_OWNER)).resolves.toMatchObject([{ isVerified: false }]);
    });

    it("cannot be proved with another organization's record, nor through its id", async () => {
        const mine = await addWithRecord("acme.com");

        await add("acme.com", RIVAL_OWNER, RIVAL);

        const [theirs] = await list(RIVAL_OWNER);

        await expect(check(theirs!.id, RIVAL_OWNER, RIVAL)).resolves.toStrictEqual({ result: "missing" });
        await expect(check(mine, RIVAL_OWNER, RIVAL)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(as(RIVAL_OWNER).action(removeDomain as never, { domainId: mine, organizationId: RIVAL } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
        });
        await expect(check(mine, RIVAL_OWNER, ORG)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("is an owner's alone to list, see, check and remove", async () => {
        const id = await addWithRecord("acme.com");

        await expect(add("other.com", ADMIN)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(list(ADMIN)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(check(id, ADMIN)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(as(ADMIN).action(removeDomain as never, { domainId: id, organizationId: ORG } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("is not changed by an app's sign-in", async () => {
        const id = await addWithRecord("acme.com");
        const phone = t.withIdentity({ grantSessionId: "s-phone", userId: OWNER } as never);

        await expect(phone.action(removeDomain as never, { domainId: id, organizationId: ORG } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(phone.action(addDomain as never, { domain: "other.com", organizationId: ORG } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(list()).resolves.toHaveLength(1);
    });

    describe("checked again every day", () => {
        const DAY = 24 * 60 * 60 * 1000;
        const recheck = async (now: number) => {
            vi.setSystemTime(now);
            await t.action(async (ctx: any) => await ctx.runAction(recheckDomains, {}));
        };

        beforeEach(() => {
            vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it("is taken back a week after its record went, with a mail at both ends", async () => {
            const id = await addWithRecord("acme.com");

            await check(id);
            await t.run(async (ctx: any) => {
                await ctx.db.insert("ssoProvider", {
                    domain: "acme.com",
                    domainVerified: true,
                    issuer: "https://idp.acme.com",
                    organizationId: ORG,
                    providerId: "org-sso-1",
                    userId: OWNER,
                });
            });

            const start = Date.now();

            await recheck(start);
            await expect(list()).resolves.toMatchObject([{ isVerified: true, lapsesAt: null }]);

            dns.records!.clear();
            await recheck(start + DAY);
            await recheck(start + 2 * DAY);
            await expect(list()).resolves.toMatchObject([{ isVerified: true, lapsesAt: start + 8 * DAY }]);
            expect(mails).toStrictEqual([{ domain: "acme.com", isLapsed: false, lapsesAt: start + 8 * DAY, locale: "en", to: `${OWNER}@example.com` }]);

            await recheck(start + 8 * DAY);
            await expect(list()).resolves.toMatchObject([{ isVerified: false, lapsesAt: null }]);
            await expect(rowsOf("ssoProvider")).resolves.toMatchObject([{ domainVerified: false }]);
            expect(mails).toHaveLength(2);
            expect(mails[1]).toMatchObject({ isLapsed: true });

            await recheck(start + 9 * DAY);
            expect(mails).toHaveLength(2);
        });

        it.each([
            ["de", "de"],
            ["ja", "ja"],
            [null, "en"],
            ["xx", "en"],
            ["../", "en"],
        ])("writes to the owner in the language stored for them (%j gives %s), not in one of the request", async (stored, expected) => {
            languages.set(OWNER, stored);

            const id = await addWithRecord("acme.com");

            await check(id);
            dns.records!.clear();
            await recheck(Date.now());

            expect(mails).toHaveLength(1);
            expect(mails[0]).toMatchObject({ locale: expected, to: `${OWNER}@example.com` });
        });

        it("starts the week again when the warning could not be sent", async () => {
            const id = await addWithRecord("acme.com");

            await check(id);
            dns.records!.clear();

            const start = Date.now();

            mailer.isDown = true;
            await recheck(start);
            await expect(list()).resolves.toMatchObject([{ isVerified: true, lapsesAt: null }]);

            mailer.isDown = false;
            await recheck(start + 8 * DAY);
            await expect(list()).resolves.toMatchObject([{ isVerified: true, lapsesAt: start + 15 * DAY }]);
            expect(mails).toHaveLength(1);
        });

        it("is kept while DNS does not answer, and when the record comes back", async () => {
            const id = await addWithRecord("acme.com");

            await check(id);

            const start = Date.now();
            const { records } = dns;

            dns.records = null;
            await recheck(start + 30 * DAY);
            await expect(list()).resolves.toMatchObject([{ isVerified: true, lapsesAt: null }]);

            dns.records = new Map();
            await recheck(start + 31 * DAY);
            dns.records = records;
            await recheck(start + 32 * DAY);
            await expect(list()).resolves.toMatchObject([{ isVerified: true, lapsesAt: null }]);
            dns.records = new Map();
            await recheck(start + 60 * DAY);
            await expect(list()).resolves.toMatchObject([{ isVerified: true, lapsesAt: start + 67 * DAY }]);
        });
    });

    it("needs the feature to list one, and none to take one back", async () => {
        const id = await addWithRecord("acme.com");

        flag.on = false;
        await expect(add("other.com")).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(as(OWNER).action(removeDomain as never, { domainId: id, organizationId: ORG } as never)).resolves.toBeNull();
        await expect(list()).resolves.toStrictEqual([]);
    });

    it("refuses a name nobody can own, one that is listed, and one too many", async () => {
        await expect(add("co.uk")).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await add("acme.com");
        await expect(add("ACME.com")).rejects.toMatchObject({ code: "CONFLICT" });

        for (let index = 1; index < 20; index += 1) {
            await add(`acme${String(index)}.com`);
        }

        await expect(add("one-too-many.com")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    /** The erase as the scheduler runs it: a step at a time, until nothing is left to do. */
    const eraseAll = async () => {
        for (let step = 0; step < 8; step += 1) {
            await t.run(async (ctx: any) => await ctx.runMutation(deleteOrganizationSecurity, { organizationId: ORG }));
        }
    };

    describe("with an identity provider", () => {
        beforeEach(async () => {
            await t.run(async (ctx: any) => {
                await ctx.db.insert("ssoProvider", {
                    domain: "acme.com",
                    domainVerified: true,
                    issuer: "https://idp.acme.com",
                    organizationId: ORG,
                    providerId: "org-sso-1",
                    userId: OWNER,
                });
            });
        });

        it("keeps its domains to the proved ones, and stops it with the last", async () => {
            const first = await addWithRecord("acme.com");
            const second = await addWithRecord("acme.de");

            await check(first);
            await expect(rowsOf("ssoProvider")).resolves.toMatchObject([{ domain: "acme.com", domainVerified: true }]);
            await check(second);
            await expect(rowsOf("ssoProvider")).resolves.toMatchObject([{ domain: "acme.com,acme.de", domainVerified: true }]);

            await as(OWNER).action(removeDomain as never, { domainId: first, organizationId: ORG } as never);
            await expect(rowsOf("ssoProvider")).resolves.toMatchObject([{ domain: "acme.de", domainVerified: true }]);
            await as(OWNER).action(removeDomain as never, { domainId: second, organizationId: ORG } as never);
            await expect(rowsOf("ssoProvider")).resolves.toMatchObject([{ domainVerified: false }]);
        });

        it("goes with the organization, and the sign-ins linked to it", async () => {
            await add("acme.com");
            await t.run(async (ctx: any) => {
                for (const providerId of ["org-sso-1", "google"]) {
                    await ctx.db.insert("account", { accountId: "x", createdAt: 1, providerId, updatedAt: 1, userId: OWNER });
                }
            });
            await eraseAll();

            await expect(rowsOf("organizationDomains")).resolves.toStrictEqual([]);
            await expect(rowsOf("ssoProvider")).resolves.toStrictEqual([]);
            await expect(rowsOf("account")).resolves.toMatchObject([{ providerId: "google" }]);
        });

        it("keeps an erased person's removal for a year", async () => {
            const year = 365 * 24 * 60 * 60 * 1000;

            await t.run(async (ctx: any) => {
                for (const [addressDigest, age, userId] of [
                    ["old-erased", year + 1000, undefined],
                    ["old", year + 1000, ADMIN],
                    ["new-erased", year - 60_000, undefined],
                ] as const) {
                    await ctx.db.insert("organizationExclusions", {
                        addressDigest,
                        createdAt: Date.now() - age,
                        organizationId: ORG,
                        ...(userId && { userId }),
                    });
                }

                await ctx.runMutation(sweepOrphanedOrganizationSecurity, { table: "organizationExclusions" });
            });

            const rows = await rowsOf("organizationExclusions");

            expect(new Set(rows.map((row: { addressDigest: string }) => row.addressDigest))).toStrictEqual(new Set(["new-erased", "old"]));
        });

        it("is swept once the organization is gone, and never before", async () => {
            const sweep = async (table: string) => await t.run(async (ctx: any) => await ctx.runMutation(sweepOrphanedOrganizationSecurity, { table }));

            await add("acme.com");
            await add("rival.com", RIVAL_OWNER, RIVAL);
            await sweep("organizationDomains");
            await expect(rowsOf("organizationDomains")).resolves.toMatchObject([{ organizationId: ORG }]);
            await expect(rowsOf("ssoProvider")).resolves.toHaveLength(1);

            await t.run(async (ctx: any) => await ctx.db.delete("organization", ORG));
            await sweep("ssoProvider");
            await eraseAll();
            await expect(rowsOf("ssoProvider")).resolves.toStrictEqual([]);
        });
    });
});
