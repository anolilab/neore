/**
 * The hosted client metadata document: its `client_id` is its own URL, its only
 * redirect is the app's fixed callback, and a site an authorization server
 * cannot reach offers none.
 */
import { describe, expect, it } from "vitest";

import { connectorRedirectUri } from "./client-config";
import { buildClientMetadataDocument, CLIENT_METADATA_PATH, connectorClientMetadataUrl } from "./client-metadata";

const SECRET_LIKE_KEY = /secret|key|jwks/iu;

describe("connectorClientMetadataUrl", () => {
    it("is the site's origin plus the fixed path, whatever path or trailing slash the site URL carries", () => {
        expect(connectorClientMetadataUrl("https://app.example.com")).toBe("https://app.example.com/oauth/client.json");
        expect(connectorClientMetadataUrl("https://app.example.com/some/path/?q=1")).toBe("https://app.example.com/oauth/client.json");
        expect(connectorClientMetadataUrl("https://app.example.com:8443/")).toBe("https://app.example.com:8443/oauth/client.json");
    });

    // eslint-disable-next-line unicorn/prefer-https -- a plain-http site is the case under test
    it.each(["http://app.example.com", "https://localhost", "https://dev.localhost:5173", "https://127.0.0.1", "https://[::1]", "not a url", ""])(
        "is null for %j, which an authorization server cannot fetch",
        (siteUrl) => {
            expect(connectorClientMetadataUrl(siteUrl)).toBeNull();
        },
    );
});

describe("buildClientMetadataDocument", () => {
    const document = buildClientMetadataDocument("https://app.example.com");

    it("names itself as the client and the app's callback as the only redirect", () => {
        expect(document).toStrictEqual({
            client_id: `https://app.example.com${CLIENT_METADATA_PATH}`,
            client_name: "Neore",
            grant_types: ["authorization_code", "refresh_token"],
            redirect_uris: [connectorRedirectUri("https://app.example.com")],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
        });
    });

    it("carries no secret or key, so it is safe to serve to anyone", () => {
        expect(Object.keys(document ?? {}).filter((key) => SECRET_LIKE_KEY.test(key))).toStrictEqual([]);
    });

    it("is absent for a site that cannot host one", () => {
        expect(buildClientMetadataDocument("http://localhost:5173")).toBeNull();
    });
});
