/**
 * What the data export carries of the AI preferences row: the settings, never a stored secret.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { encryptKey } from "../lib/encryption";
import { collectSettings } from "./steps";

// Hoisted above the imports, so the key is set before `lib/encryption` reads it.
vi.hoisted(() => {
    const keyBytes = new Uint8Array(32);

    crypto.getRandomValues(keyBytes);
    vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));
});

type Harness = ReturnType<typeof lunoraTest>;

const USER = "user-a";

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("collectSettings", () => {
    it("exports the person's own consent choices", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("gdprConsent", { granted: false, grantedAt: 1, purpose: "measurement", revokedAt: 2, userId: USER });
            await ctx.db.insert("gdprConsent", { granted: true, grantedAt: 1, purpose: "measurement", userId: "someone-else" });
        });

        const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(collectSettings, { userId: USER }))) as { consents: unknown };

        expect(exported.consents).toEqual([{ granted: false, grantedAt: 1, purpose: "measurement", revokedAt: 2 }]);
    });

    it("leaves every stored secret out of the export, the MCP header secrets included", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("aiUserPreferences", {
                mcpSecretHeaders: [{ encryptedValue: "ciphertext", header: "Authorization", server: "docs", url: "https://mcp.example.com" }],
                userId: USER,
            });
        });

        const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(collectSettings, { userId: USER }))) as {
            aiUserPreferences: Record<string, unknown> | null;
        };

        expect(exported.aiUserPreferences).not.toBeNull();
        expect(exported.aiUserPreferences?.mcpSecretHeaders).toBeUndefined();
        expect(JSON.stringify(exported)).not.toContain("ciphertext");
    });

    it("exports the person's sensitive terms in plain text, and never their ciphertext", async () => {
        const encrypted = await encryptKey(JSON.stringify([{ id: "0a1b2c3d", term: "Anna Müller" }]), "sensitive-terms");

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("aiUserPreferences", { sensitiveTermsEncrypted: encrypted, userId: USER });
        });

        const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(collectSettings, { userId: USER }))) as {
            aiUserPreferences: Record<string, unknown> | null;
        };

        expect(exported.aiUserPreferences?.sensitiveTerms).toEqual(["Anna Müller"]);
        expect(exported.aiUserPreferences?.sensitiveTermsUnreadable).toBe(false);
        expect(exported.aiUserPreferences?.sensitiveTermsEncrypted).toBeUndefined();
        expect(JSON.stringify(exported)).not.toContain(encrypted);
    });

    it("exports the terms as unreadable, not as an empty list, when their ciphertext will not decrypt", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("aiUserPreferences", { sensitiveTermsEncrypted: "v1:not-a-ciphertext", userId: USER });
        });

        const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(collectSettings, { userId: USER }))) as {
            aiUserPreferences: Record<string, unknown> | null;
        };

        expect(exported.aiUserPreferences?.sensitiveTerms).toBeNull();
        expect(exported.aiUserPreferences?.sensitiveTermsUnreadable).toBe(true);
    });
});
