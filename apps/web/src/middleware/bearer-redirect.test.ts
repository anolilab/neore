import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { PATHS, TOKEN } from "@/lib/snapshot-link-test-kit";

import { withBearerRedirectReferrerPolicy } from "./bearer-redirect";

const IMPORT_OR_EXPORT = /^(?:import|export)\b/u;

const requestFor = (path: string): Request => new Request(`https://app.example${path}`);

// What Start answers for a protocol-relative address: `Response.redirect` has immutable headers.
const redirectTo = (location: string, status = 308): Response => Response.redirect(`https://app.example${location}`, status);

describe("withBearerRedirectReferrerPolicy", () => {
    it.each(PATHS)("sends no referrer from the redirect of a snapshot link's address, and leaves any other redirect alone: $name", (spelling) => {
        const path = spelling.path(TOKEN);
        const response = withBearerRedirectReferrerPolicy(requestFor(path), redirectTo("/elsewhere"));

        expect(response.status).toBe(308);
        expect(response.headers.get("Location")).toBe("https://app.example/elsewhere");
        expect(response.headers.get("Referrer-Policy")).toBe(spelling.snapshot ? "no-referrer" : null);
    });

    it("sends no referrer from the redirect of the protocol-relative spelling to the single-slash address", () => {
        const response = withBearerRedirectReferrerPolicy(requestFor(`//snapshot/${TOKEN}`), redirectTo(`/snapshot/${TOKEN}`));

        expect(response.status).toBe(308);
        expect(response.headers.get("Location")).toBe(`https://app.example/snapshot/${TOKEN}`);
        expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    });

    it("sends no referrer from a redirect of the sign-in page that returns to a snapshot link", () => {
        const search = `?redirectTo=${encodeURIComponent(`/snapshot/${TOKEN}`)}`;
        const response = withBearerRedirectReferrerPolicy(requestFor(`//auth/sign-in${search}`), redirectTo(`/auth/sign-in${search}`));

        expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    });

    it("hands back any response that is not a redirect as it is", () => {
        const page = new Response("<html></html>", { status: 200 });

        expect(withBearerRedirectReferrerPolicy(requestFor(`/snapshot/${TOKEN}`), page)).toBe(page);
    });

    it("hands back a redirect that already carries the policy as it is", () => {
        const response = new Response(null, { headers: { Location: "/x", "Referrer-Policy": "no-referrer" }, status: 308 });

        expect(withBearerRedirectReferrerPolicy(requestFor(`//snapshot/${TOKEN}`), response)).toBe(response);
    });

    it("does not import the security middleware, so the Worker's entry does not load its environment and preview shell at start-up", () => {
        const source = readFileSync(resolve("src/middleware/bearer-redirect.ts"), "utf8");
        const importing = source.split("\n").filter((line) => IMPORT_OR_EXPORT.test(line) && line.includes("security-middleware"));

        expect(source).toContain("@/lib/snapshot-link");
        expect(importing).toEqual([]);
    });
});
