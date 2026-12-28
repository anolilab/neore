import { describe, expect, it, vi } from "vitest";

import { ORGANIZATION_ACCESS_REFUSED, watchAccessRefusal } from "./access-refusal";

const answering =
    (status: number, body: unknown): typeof fetch =>
    async () =>
        Response.json(body, { status });

describe(watchAccessRefusal, () => {
    it("tells of the refusal and passes the answer on, still readable", async () => {
        const onRefused = vi.fn();
        const body = { error: { code: ORGANIZATION_ACCESS_REFUSED, message: "Acme requires two-factor sign-in." } };
        const response = await watchAccessRefusal(answering(403, body), onRefused)("https://x");

        expect(onRefused).toHaveBeenCalledTimes(1);
        await expect(response.json()).resolves.toStrictEqual(body);
    });

    it.each([
        ["another 403", 403, { error: { code: "FORBIDDEN" } }],
        ["the same code under another status", 500, { error: { code: ORGANIZATION_ACCESS_REFUSED } }],
        ["a 403 without a body to read", 403, null],
        ["a success", 200, { ok: true }],
    ])("says nothing for %s", async (_name, status, body) => {
        const onRefused = vi.fn();

        await watchAccessRefusal(answering(status, body), onRefused)("https://x");

        expect(onRefused).not.toHaveBeenCalled();
    });
});
