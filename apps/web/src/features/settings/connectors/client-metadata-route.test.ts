import { connectorClientMetadataUrl } from "@neore/backend/connectors/client-metadata";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
    return { siteUrl: "https://app.example.com" };
});

vi.mock("@/lib/env", () => {
    return {
        default: {
            get VITE_SITE_URL() {
                return mocks.siteUrl;
            },
        },
    };
});

const SECRET_WORDS = /secret|password|private/iu;

const { Route } = await import("@/routes/oauth/client[.]json");

const get = (): Response => (Route.options.server as unknown as { handlers: { GET: () => Response } }).handlers.GET();

beforeEach(() => {
    mocks.siteUrl = "https://app.example.com";
});

describe("GET /oauth/client.json", () => {
    it("serves a document whose client_id is the URL it is served from and whose redirect is the app's callback", async () => {
        const response = get();
        const document = (await response.json()) as Record<string, unknown>;

        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toContain("application/json");
        expect(document["client_id"]).toBe("https://app.example.com/oauth/client.json");
        expect(document["client_id"]).toBe(connectorClientMetadataUrl("https://app.example.com"));
        expect(document["redirect_uris"]).toStrictEqual(["https://app.example.com/dashboard/settings/connectors/callback"]);
        expect(document["token_endpoint_auth_method"]).toBe("none");
    });

    it("holds no secret", async () => {
        const text = await get().text();

        expect(text).not.toMatch(SECRET_WORDS);
    });

    it("is not found for a site an authorization server cannot reach", () => {
        mocks.siteUrl = "http://localhost:5173";

        expect(get().status).toBe(404);
    });
});
