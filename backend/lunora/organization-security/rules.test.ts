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

    it("names every organization that refuses, and says so in its message", () => {
        const refusals = judgeSignIn([STRONG, OPEN, { ...STRONG, organizationId: "org-3", organizationName: "Beta" }], session(), { twoFactorEnabled: true });

        expect(refusals.map((refusal) => refusal.organizationId)).toStrictEqual(["org-1", "org-3"]);
        expect(accessRefusalMessage(refusals[0]!)).toContain("Acme");
    });
});
