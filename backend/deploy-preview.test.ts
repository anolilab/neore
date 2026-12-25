/** The switch of the shared port previews in the deploy: off without a domain, and refused on one that is not theirs alone. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { previewDeploy, registrableDomain } from "../scripts/preview-domain";

const PRODUCT = ["https://app.neore.example", "https://api.neore.example"];
const SET = { PREVIEW_DOMAIN: "previews.example", PREVIEW_TICKET_KEY: "k".repeat(64), PREVIEW_ZONE_ID: "0".repeat(32) };

describe("the preview domain", () => {
    it("is off without a domain, and takes all three values together", () => {
        expect(previewDeploy({}, PRODUCT, "production")).toBeUndefined();
        expect(previewDeploy({ PREVIEW_DOMAIN: " ", PREVIEW_TICKET_KEY: "k".repeat(64) }, PRODUCT, "production")).toBeUndefined();
        expect(previewDeploy(SET, PRODUCT, "production")).toEqual({ domain: "previews.example", ticketKey: "k".repeat(64), zoneId: "0".repeat(32) });
    });

    it.each([
        ["a domain of the product", { ...SET, PREVIEW_DOMAIN: "neore.example" }, "domain of the product"],
        ["a domain of the product this stage is not on", { ...SET, PREVIEW_DOMAIN: "neore.ai" }, "domain of the product"],
        ["a subdomain", { ...SET, PREVIEW_DOMAIN: "previews.neore.example" }, "a registered domain itself"],
        ["an address", { ...SET, PREVIEW_DOMAIN: "https://previews.example" }, "a registered domain itself"],
        ["no zone", { ...SET, PREVIEW_ZONE_ID: "" }, "PREVIEW_ZONE_ID"],
        ["a short key", { ...SET, PREVIEW_TICKET_KEY: "short" }, "PREVIEW_TICKET_KEY"],
    ])("refuses %s", (_name, env, message) => {
        expect(() => previewDeploy(env, PRODUCT, "production")).toThrow(message);
    });

    it("is not for the stage of a pull request, which shares its environment with others", () => {
        expect(previewDeploy(SET, PRODUCT, "pr-12")).toBeUndefined();
    });

    it("knows endings that are sold one level lower", () => {
        expect(registrableDomain("a.b.shop.co.uk")).toBe("shop.co.uk");
        expect(registrableDomain("a.shop.example")).toBe("shop.example");
    });

    it("serves the relay without logs, and from the values the workflow passes", () => {
        const root = join(import.meta.dirname, "..");
        const deploy = readFileSync(join(root, "alchemy.run.ts"), "utf8");
        const relay = deploy.slice(deploy.indexOf('Cloudflare.Worker("preview-relay"'));
        const workflow = readFileSync(join(root, ".github/workflows/deploy.yml"), "utf8");

        // A request's address is what the person looks at: the relay's must be in no log.
        expect(relay.slice(0, relay.indexOf("});"))).toContain("observability: { enabled: false }");

        for (const name of ["PREVIEW_DOMAIN", "PREVIEW_TICKET_KEY", "PREVIEW_ZONE_ID"]) {
            expect(workflow).toContain(`${name}: "\${{ `);
        }
    });
});
