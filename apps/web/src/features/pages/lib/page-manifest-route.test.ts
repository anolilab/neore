import { describe, expect, it } from "vitest";

import { Route } from "@/routes/page-manifest/$pageId";

type Handler = (context: { params: { pageId: string } }) => Response;

const get = (pageId: string): Response => (Route.options.server as unknown as { handlers: { GET: Handler } }).handlers.GET({ params: { pageId } });

describe("GET /page-manifest/$pageId", () => {
    it("serves the manifest revalidated on every use, so a later change reaches installed pages", async () => {
        const response = get("legacy-page-1");

        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("application/manifest+json; charset=utf-8");
        expect(response.headers.get("Cache-Control")).toBe("no-cache");
        expect(await response.json()).toMatchObject({ id: "/pages/legacy-page-1", start_url: "/pages/legacy-page-1" });
    });

    it("answers 404 for an id that is not a plain URL segment, without echoing it", async () => {
        const response = get("a#b");

        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain("a#b");
    });
});
