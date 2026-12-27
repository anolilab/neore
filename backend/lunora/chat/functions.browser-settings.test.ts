/**
 * The lists of sites the person lets the browser open or keeps it off: each entry is saved as the host a URL has, one that names no
 * host is dropped, and a list is capped.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import schema from "../schema";
import { MAX_SITE_ENTRIES } from "./tools/utilities";
import { getBrowserSettings, updateBrowserSettings } from "./functions";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "chat_functions", await import("./functions"));
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? {
                      activeOrganization: null,
                      email: `${context.auth.userId}@example.com`,
                      id: context.auth.userId,
                      isAdmin: false,
                      name: context.auth.userId,
                      userId: context.auth.userId,
                  }
                : null,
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

let harness: ReturnType<typeof lunoraTest>;

const owner = () => harness.withIdentity({ userId: "owner" } as never);
const save = async (browserSettings: Record<string, unknown>) => await owner().mutation(updateBrowserSettings as never, { browserSettings } as never);

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("updateBrowserSettings", () => {
    it("saves each entry as the host a URL has, and drops one that names no host", async () => {
        await save({ domainAllowlist: ["https://Shop.example/a", "bücher.de", "no host here"], domainBlocklist: ["ads.example:443", "*.track.example", "::"] });

        await expect(owner().query(getBrowserSettings as never, {} as never)).resolves.toMatchObject({
            domainAllowlist: ["shop.example", "xn--bcher-kva.de"],
            domainBlocklist: ["ads.example", "*.track.example"],
        });
    });

    it("refuses an allowlist none of whose entries is a site, which would read as no list and allow every site", async () => {
        await expect(save({ domainAllowlist: ["no host here"] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it.each(["*", ".example.com", "*.*.x.com", "*..x.com"])("refuses an allowlist whose only entry, %j, can never match an address", async (entry) => {
        await expect(save({ domainAllowlist: [entry] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("refuses a list over the cap", async () => {
        const entries = Array.from({ length: MAX_SITE_ENTRIES + 1 }, (_, index) => `site${String(index)}.example`);

        await expect(save({ domainBlocklist: entries })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(save({ domainBlocklist: entries.slice(1) })).resolves.toBeUndefined();
    });
});
