import { describe, expect, it } from "vitest";

import type { OrganizationRules, SignIn } from "./rules";
import { accessRefusalMessage, judgeSignIn } from "./rules";

const STRONG: OrganizationRules = { organizationId: "org-1", organizationName: "Acme", signInRule: "strong" };
const OPEN: OrganizationRules = { organizationId: "org-2", organizationName: "Open" };

const session = (fields: Partial<Extract<SignIn, { kind: "session" }>> = {}): SignIn => {
    return { impersonated: false, kind: "session", ...fields };
};

describe(judgeSignIn, () => {
    it("asks nothing of a person in no organization, or in one with no rule", () => {
        expect(judgeSignIn([], session({ signInMethod: "password" }), { twoFactorEnabled: false })).toStrictEqual([]);
        expect(judgeSignIn([OPEN], session({ signInMethod: "password" }), { twoFactorEnabled: false })).toStrictEqual([]);
    });

    it.each(["password", "magic_link", "email_otp", "social", "passkey", "email_link", "guest", "other", undefined])(
        "refuses a sign-in by %s that proved no second factor",
        (signInMethod) => {
            expect(judgeSignIn([STRONG], session({ signInMethod }), { twoFactorEnabled: true })).toStrictEqual([
                { organizationId: "org-1", organizationName: "Acme", reason: "two_factor" },
            ]);
        },
    );

    it("tells a person with no second factor to set one up", () => {
        expect(judgeSignIn([STRONG], session(), { twoFactorEnabled: false })).toStrictEqual([
            { organizationId: "org-1", organizationName: "Acme", reason: "two_factor_setup" },
        ]);
    });

    it("accepts a confirmed code while two-factor is on, and no longer once it is off", () => {
        const signIn = session({ secondFactorKind: "totp", signInMethod: "magic_link" });

        expect(judgeSignIn([STRONG], signIn, { twoFactorEnabled: true })).toStrictEqual([]);
        expect(judgeSignIn([STRONG], signIn, { twoFactorEnabled: false })).toHaveLength(1);
    });

    it("accepts a passkey that checked the person, the installation's single sign-on and an administrator acting as the person", () => {
        expect(judgeSignIn([STRONG], session({ secondFactorKind: "passkey" }), { twoFactorEnabled: false })).toStrictEqual([]);
        expect(judgeSignIn([STRONG], session({ signInMethod: "oidc" }), { twoFactorEnabled: false })).toStrictEqual([]);
        expect(judgeSignIn([STRONG], session({ impersonated: true }), { twoFactorEnabled: false })).toStrictEqual([]);
    });

    it("judges a credential by what its account could sign in with", () => {
        const bare: SignIn = { hasInstallationSso: false, hasPasskey: false, kind: "credential" };

        expect(judgeSignIn([STRONG], bare, { twoFactorEnabled: false })).toHaveLength(1);
        expect(judgeSignIn([STRONG], bare, { twoFactorEnabled: true })).toStrictEqual([]);
        expect(judgeSignIn([STRONG], { ...bare, hasPasskey: true }, { twoFactorEnabled: false })).toStrictEqual([]);
        expect(judgeSignIn([STRONG], { ...bare, hasInstallationSso: true }, { twoFactorEnabled: false })).toStrictEqual([]);
    });

    describe("the organization's own single sign-on", () => {
        const sso = { domains: ["acme.com"], providerId: "org-sso-1" };
        const SSO: OrganizationRules = { ...STRONG, signInRule: "sso", sso };
        const covered = { emailDomain: "acme.com", twoFactorEnabled: true };
        const through = session({ signInMethod: "sso", ssoOrganizationId: "org-1" });
        const withCode = session({ secondFactorKind: "totp", signInMethod: "password" });

        it("is what a covered member needs, whatever else they proved", () => {
            expect(judgeSignIn([SSO], through, covered)).toStrictEqual([]);

            for (const signIn of [withCode, session({ secondFactorKind: "passkey" }), session({ signInMethod: "oidc" }), session()]) {
                expect(judgeSignIn([SSO], signIn, covered)).toStrictEqual([
                    { organizationId: "org-1", organizationName: "Acme", providerId: "org-sso-1", reason: "sso" },
                ]);
            }
        });

        it("passes `strong` of its own organization and of no other", () => {
            expect(judgeSignIn([{ ...STRONG, sso }], through, covered)).toStrictEqual([]);
            expect(judgeSignIn([{ ...STRONG, organizationId: "org-3" }], through, covered)).toStrictEqual([
                { organizationId: "org-3", organizationName: "Acme", reason: "two_factor" },
            ]);
        });

        it("counts no more once the provider is gone, or signs the address in no longer", () => {
            for (const rules of [STRONG, { ...STRONG, signInRule: "sso" } as OrganizationRules, { ...SSO, sso: { ...sso, domains: ["acme.de"] } }]) {
                expect(judgeSignIn([rules], through, covered)).toMatchObject([{ reason: "two_factor" }]);
                expect(judgeSignIn([rules], session({ ...through, secondFactorKind: "totp" } as never), covered)).toStrictEqual([]);
            }
        });

        it("leaves an owner the second factor as a way in, and no one else", () => {
            expect(judgeSignIn([{ ...SSO, isOwner: true }], withCode, covered)).toStrictEqual([]);
            expect(judgeSignIn([{ ...SSO, isOwner: true }], session(), covered)).toMatchObject([{ acceptsSecondFactor: true, reason: "sso" }]);
        });

        it("asks a second factor of whom it cannot sign in: another address, or no working provider", () => {
            for (const [rules, account] of [
                [SSO, { emailDomain: "contractor.dev", twoFactorEnabled: true }],
                [SSO, { ...covered, isInstallationAdmin: true }],
                [SSO, { emailDomain: "mail.acme.com", twoFactorEnabled: true }],
                [{ ...STRONG, signInRule: "sso" } as OrganizationRules, covered],
            ] as const) {
                expect(judgeSignIn([rules], withCode, account)).toStrictEqual([]);
                expect(judgeSignIn([rules], session(), account)).toMatchObject([{ reason: "two_factor" }]);
            }
        });
    });

    it("names every organization that refuses, and says so in its message", () => {
        const refusals = judgeSignIn([STRONG, OPEN, { ...STRONG, organizationId: "org-3", organizationName: "Beta" }], session(), { twoFactorEnabled: true });

        expect(refusals.map((refusal) => refusal.organizationId)).toStrictEqual(["org-1", "org-3"]);
        expect(accessRefusalMessage(refusals[0]!)).toContain("Acme");
    });
});
