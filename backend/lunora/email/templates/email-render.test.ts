/**
 * Pins the rendered HTML of every email template, byte for byte.
 *
 * The primitives in `components/primitives/` are a hand port of the deprecated
 * `@react-email/*` packages (see that module's header). A port is only safe if
 * the output does not move, and email HTML fails in ways that are invisible
 * outside a real client — attribute order, CSS property order and the Outlook
 * `mso-*` conditionals all matter. The first fixtures were captured from the original
 * packages, which proved the swap; they pin the templates since.
 *
 * A deliberate template change means re-capturing the fixture in the same commit:
 * `UPDATE_EMAIL_FIXTURES=1 pnpm vitest run lunora/email/templates`.
 *
 * Rendered through `@lunora/mail`'s `renderEmail`, which is what production
 * sends (`../mailer.ts`), so a render change upstream fails here too.
 */
import { renderEmail } from "@lunora/mail";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import AccountDeletionConfirmed from "./account-deletion-confirmed";
import DataExportReady from "./data-export-ready";
import DomainProofMissing from "./domain-proof-missing";
import MagicLink from "./magic-link";
import OrganizationInvite from "./organization-invite";
import ResetPassword from "./reset-password";
import TaskOutcome from "./task-outcome";
import TwoFactorChanged from "./two-factor-changed";
import VerifyEmail from "./verify-email";
import VerifyOTP from "./verify-otp";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each template has its own prop shape
const CASES: [string, any, Record<string, unknown>][] = [
    ["verify-otp", VerifyOTP, { code: "123456" }],
    ["magic-link", MagicLink, { url: "https://ex.test/m" }],
    ["verify-email", VerifyEmail, { url: "https://ex.test/v" }],
    ["reset-password", ResetPassword, { url: "https://ex.test/r" }],
    [
        "organization-invite",
        OrganizationInvite,
        {
            acceptUrl: "https://ex.test/i",
            inviterEmail: "d@ex.test",
            inviterName: "Dana",
            organizationName: "Acme Corp",
            role: "admin",
            to: "u@ex.test",
        },
    ],
    ["account-deletion-confirmed", AccountDeletionConfirmed, {}],
    ["two-factor-turned-on", TwoFactorChanged, { enabled: true }],
    ["two-factor-turned-off", TwoFactorChanged, { enabled: false }],
    ["domain-proof-missing", DomainProofMissing, { domain: "acme.com", isLapsed: false, lapsesOn: "2026-12-31" }],
    ["domain-proof-lapsed", DomainProofMissing, { domain: "acme.com", isLapsed: true, lapsesOn: "2026-12-31" }],
    ["task-outcome", TaskOutcome, { title: "Compare three laptops", url: "https://ex.test/t" }],
    ["data-export-ready", DataExportReady, { downloadUrl: "https://ex.test/d", expiresAt: "2026-12-31" }],
];

describe("email templates", () => {
    beforeAll(() => {
        vi.stubEnv("SITE_URL", "https://neore.test");
        vi.stubEnv("DPO_EMAIL", "dpo@neore.test");
    });

    afterAll(() => {
        vi.unstubAllEnvs();
    });

    it.each(CASES)("%s renders byte-identically to its fixture", async (name, Component, properties) => {
        const { html } = await renderEmail(createElement(Component, properties));
        const fixture = join(import.meta.dirname, "__fixtures__", `${name}.html`);

        if (process.env["UPDATE_EMAIL_FIXTURES"]) {
            writeFileSync(fixture, html);
        }

        expect(html).toBe(readFileSync(fixture, "utf8"));
    });

    it.each(CASES)("%s is signed by Neore and leads only to pages we have", async (_name, Component, properties) => {
        const { html } = await renderEmail(createElement(Component, properties));
        const ours = [...html.matchAll(/href="https:\/\/neore\.test([^"]*)"/gu)].map((match) => match[1]);

        expect(html).toContain("Sent by Neore.");
        expect(html).not.toContain("Better Auth");
        expect(ours).toEqual(["/datenschutz", "/impressum"]);
    });
});
