import { describe, expect, it, vi } from "vitest";

import { PublicApiError } from "./errors";
import { ROUTES } from "./routes";

const route = ROUTES.find((candidate) => candidate.operationId === "getOrganizationPolicy")!;

const call = async (query: Record<string, string | undefined>, entries: unknown[]) => {
    const runQuery = vi.fn(async () => {
        return { continueCursor: null, entries, isDone: true };
    });
    const result = await route.handler({
        body: undefined,
        ctx: { runQuery } as never,
        identity: { userId: "user-key-owner" } as never,
        params: {},
        query,
        signal: new AbortController().signal,
    });

    return { result, runQuery };
};

describe("GET /policy", () => {
    it("is read with models:read, the scope of the lists it reports, and is a plain GET", () => {
        expect(route.method).toBe("get");
        expect(route.path).toBe("/policy");
        expect(route.scopes).toEqual([["models", "read"]]);
    });

    it("reads the key owner's organizations, whoever the query names", async () => {
        const entries = [{ organizationId: "org_a" }];
        const { result, runQuery } = await call({}, entries);

        expect(runQuery).toHaveBeenCalledWith(expect.anything(), { cursor: null, limit: 20, userId: "user-key-owner" });
        expect(result).toEqual({ data: { data: entries, nextCursor: null } });
    });

    it("narrows to one organization when it is named", async () => {
        const { runQuery } = await call({ organization: "org_a" }, [{ organizationId: "org_a" }]);

        expect(runQuery).toHaveBeenCalledWith(expect.anything(), { cursor: null, limit: 20, organizationId: "org_a", userId: "user-key-owner" });
    });

    it("answers an organization the owner is not a member of as not found", async () => {
        await expect(call({ organization: "org_b" }, [])).rejects.toMatchObject({ code: "not_found" });
        await expect(call({ organization: "org_b" }, [])).rejects.toBeInstanceOf(PublicApiError);
    });

    it("refuses a malformed organization id before any read", async () => {
        const runQuery = vi.fn();

        await expect(
            route.handler({
                body: undefined,
                ctx: { runQuery } as never,
                identity: { userId: "u" } as never,
                params: {},
                query: { organization: "a b/c" },
                signal: new AbortController().signal,
            }),
        ).rejects.toMatchObject({ code: "invalid_request" });
        expect(runQuery).not.toHaveBeenCalled();
    });

    it("hands a continuation back as an opaque cursor, and takes it and the page size from the query", async () => {
        const runQuery = vi.fn(async () => {
            return { continueCursor: "native-next", entries: [{ organizationId: "org_a" }], isDone: false };
        });
        const first = (await route.handler({
            body: undefined,
            ctx: { runQuery } as never,
            identity: { userId: "u" } as never,
            params: {},
            query: { limit: "1" },
            signal: new AbortController().signal,
        })) as { data: { nextCursor: string | null } };

        expect(first.data.nextCursor).toEqual(expect.any(String));
        expect(first.data.nextCursor).not.toContain("native-next");

        await route.handler({
            body: undefined,
            ctx: { runQuery } as never,
            identity: { userId: "u" } as never,
            params: {},
            query: { cursor: first.data.nextCursor!, limit: "1" },
            signal: new AbortController().signal,
        });

        expect(runQuery).toHaveBeenLastCalledWith(expect.anything(), { cursor: "native-next", limit: 1, userId: "u" });
    });

    it("answers an empty list for a user with no organization", async () => {
        const { result } = await call({}, []);

        expect(result).toEqual({ data: { data: [], nextCursor: null } });
    });
});
