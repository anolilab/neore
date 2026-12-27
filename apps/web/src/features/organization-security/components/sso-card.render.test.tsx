import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DomainsCard from "./domains-card";
import SsoCard from "./sso-card";

const state = vi.hoisted(() => {
    return {
        actions: { addDomain: vi.fn(), checkDomain: vi.fn(), removeDomain: vi.fn(), setDomainJoin: vi.fn(), setSignInRule: vi.fn() } as Record<
            string,
            ReturnType<typeof vi.fn>
        >,
        connection: { current: null as null | object },
        domainJoin: { current: false },
        domains: { current: [] as object[] },
        features: { current: { sso: true } as object | undefined },
        fetch: vi.fn(),
        isTeamPlan: { current: true },
        rule: { current: null as null | string },
        showError: vi.fn(),
        standing: { current: { twoFactorEnabled: true } },
        verifyTotp: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                // An error's words come as a descriptor (`getLocalizedError`), every other text as a template.
                t: (text: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
                    "message" in text ? text.message : String.raw({ raw: text }, ...values),
            };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: state.showError };
});
vi.mock("@/components/settings/settings-link", () => {
    return { useOpenSettings: () => vi.fn() };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return { authClient: { $fetch: state.fetch, twoFactor: { verifyTotp: state.verifyTotp } } };
        },
    };
});
vi.mock("@neore/backend/api", () => {
    const names = (module: string) => new Proxy({}, { get: (_target, name) => `${module}.${String(name)}` });

    return { api: { organization_security: { domains: names("domains"), functions: names("functions") } } };
});
vi.mock("../hooks/use-organization-security", () => {
    return {
        useOwnedOrganizationSecurity: () => {
            return {
                features: state.features.current,
                organizationId: "org-1",
                refresh: vi.fn(),
                rules: { domainJoin: state.domainJoin.current, isTeamPlan: state.isTeamPlan.current, revision: 3, signInRule: state.rule.current },
            };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useAction: (name: string) => state.actions[name.split(".", 2)[1]!],
        useCRPC: () => {
            return {
                organization_security: {
                    domains: {
                        listDomains: {
                            queryOptions: () => {
                                return { queryFn: async () => state.domains.current, queryKey: ["domains"] };
                            },
                        },
                    },
                    functions: {
                        getMySignInStanding: {
                            queryOptions: () => {
                                return { queryFn: async () => state.standing.current, queryKey: ["standing"] };
                            },
                        },
                    },
                },
            };
        },
    };
});

const SETUP = { assertionUrl: "https://app.test/acs", entityId: "https://app.test/metadata", redirectUrl: "https://app.test/callback" };
const OIDC = { clientId: "client", domains: ["acme.com"], emailField: null, issuer: "https://idp.test", protocol: "oidc" };

const REQUIRE_IT = /^Require it/u;
const JOIN_TEXT = /can create a Neore account/u;
const LET_THEM = /^Let them join/u;
const REMOVE = /^Remove/u;

const renderCards = () => {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <DomainsCard />
            <SsoCard />
        </QueryClientProvider>,
    );
};

describe("company domains and single sign-on", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        // The code field asks where its slots are drawn, which jsdom cannot say.
        document.elementFromPoint = () => null;
        state.standing.current = { twoFactorEnabled: true };
        state.features.current = { sso: true };
        state.isTeamPlan.current = true;
        state.rule.current = null;
        state.domainJoin.current = false;
        state.connection.current = null;
        state.domains.current = [];
        state.fetch.mockImplementation(async (path: string) => (path.endsWith("/get") ? { connection: state.connection.current, setup: SETUP } : {}));
    });

    it("shows the DNS record of a domain that is not proved, and says when it is not there yet", async () => {
        const user = userEvent.setup();

        state.domains.current = [
            {
                createdAt: 1,
                domain: "acme.com",
                id: "d1",
                isVerified: false,
                lapsesAt: null,
                recordName: "_neore-verify.acme.com",
                recordValue: "neore-verify=x",
            },
        ];
        state.actions.checkDomain!.mockResolvedValue({ result: "missing" });
        renderCards();

        await screen.findByText("_neore-verify.acme.com");
        expect(screen.getByText("neore-verify=x")).toBeDefined();
        await user.click(screen.getByRole("button", { name: "Check now" }));
        await screen.findByText("The record is not there yet. DNS changes can take a while: try again later.");
        expect(state.actions.checkDomain).toHaveBeenCalledWith({ domainId: "d1", organizationId: "org-1" });
    });

    it("adds a domain, and removes one after asking", async () => {
        const user = userEvent.setup();

        state.domains.current = [{ createdAt: 1, domain: "acme.com", id: "d1", isVerified: true, lapsesAt: null, recordName: "n", recordValue: "v" }];
        renderCards();

        await user.type(await screen.findByLabelText("Add a domain"), " acme.de ");
        await user.click(screen.getByRole("button", { name: "Add" }));
        await waitFor(() => expect(state.actions.addDomain).toHaveBeenCalledWith({ domain: "acme.de", organizationId: "org-1" }));

        await user.click(screen.getByRole("button", { name: "Remove acme.com" }));
        expect(state.actions.removeDomain).not.toHaveBeenCalled();
        await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: REMOVE }));
        await waitFor(() => expect(state.actions.removeDomain).toHaveBeenCalledWith({ domainId: "d1", organizationId: "org-1" }));
    });

    it("lets people of a verified domain join after asking, and stops it at once", async () => {
        const user = userEvent.setup();

        state.features.current = { domainJoin: true };
        state.domains.current = [
            { createdAt: 1, domain: "acme.com", id: "d1", isVerified: true, lapsesAt: null, recordName: "n", recordValue: "v" },
            { createdAt: 2, domain: "acme.de", id: "d2", isVerified: false, lapsesAt: null, recordName: "n2", recordValue: "v2" },
        ];
        renderCards();

        const description = await screen.findByText(JOIN_TEXT);

        expect(description.textContent).toContain("address of acme.com can");
        await user.click(screen.getByRole("switch", { name: "Let people with a company address join" }));
        expect(state.actions.setDomainJoin).not.toHaveBeenCalled();
        await user.click(await screen.findByRole("button", { name: LET_THEM }));
        await waitFor(() => expect(state.actions.setDomainJoin).toHaveBeenCalledWith({ expectedRevision: 3, isOn: true, organizationId: "org-1" }));
    });

    it("keeps the switch of joining that is on when the feature is taken away", async () => {
        const user = userEvent.setup();

        state.features.current = {};
        state.domainJoin.current = true;
        state.domains.current = [{ createdAt: 1, domain: "acme.com", id: "d1", isVerified: true, lapsesAt: null, recordName: "n", recordValue: "v" }];
        renderCards();
        await user.click(await screen.findByRole("switch", { name: "Let people with a company address join" }));
        await waitFor(() => expect(state.actions.setDomainJoin).toHaveBeenCalledWith({ expectedRevision: 3, isOn: false, organizationId: "org-1" }));
    });

    it("connects an OpenID Connect provider, showing the address it needs first", async () => {
        const user = userEvent.setup();

        renderCards();
        await user.click(await screen.findByRole("button", { name: "Set up" }));
        expect(screen.getByText(SETUP.redirectUrl)).toBeDefined();
        await user.type(screen.getByLabelText("Issuer address"), "https://idp.test");
        await user.type(screen.getByLabelText("Client ID"), "client");
        await user.type(screen.getByLabelText("Client secret"), "s3cret");
        await user.click(screen.getByRole("button", { name: "Connect" }));

        await waitFor(() =>
            expect(state.fetch).toHaveBeenCalledWith("/organization-sso/connect", {
                body: { oidc: { clientId: "client", clientSecret: "s3cret", issuer: "https://idp.test" }, organizationId: "org-1" },
                method: "POST",
                throw: true,
            }),
        );
    });

    it("connects a SAML provider from its metadata, and says why a document is refused", async () => {
        const user = userEvent.setup();

        renderCards();
        await user.click(await screen.findByRole("button", { name: "Set up" }));
        await user.click(screen.getByRole("radio", { name: "SAML" }));
        expect(screen.getByText(SETUP.assertionUrl)).toBeDefined();
        expect(screen.getByText(SETUP.entityId)).toBeDefined();
        await user.click(screen.getByLabelText("Metadata document (XML)"));
        await user.paste("<x/>");
        state.fetch.mockRejectedValueOnce({ error: { code: "SSO_METADATA_INVALID" } });
        await user.click(screen.getByRole("button", { name: "Connect" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Neore cannot use this metadata document.");
        expect(screen.getByLabelText<HTMLTextAreaElement>("Metadata document (XML)").value).toBe("<x/>");
    });

    it("keeps the stored secret when a change leaves it empty", async () => {
        const user = userEvent.setup();

        state.connection.current = OIDC;
        renderCards();
        await user.click(await screen.findByRole("button", { name: "Change" }));
        await user.clear(screen.getByLabelText("Client ID"));
        await user.type(screen.getByLabelText("Client ID"), "other");
        await user.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() =>
            expect(state.fetch).toHaveBeenCalledWith("/organization-sso/update", {
                body: { oidc: { clientId: "other" }, organizationId: "org-1" },
                method: "POST",
                throw: true,
            }),
        );
    });

    it("asks an owner whose sign-in is old for a code, and then makes the change", async () => {
        const user = userEvent.setup();
        const calls = () => state.fetch.mock.calls.filter(([path]) => path === "/organization-sso/update").length;
        const answer = state.fetch.getMockImplementation()!;

        state.connection.current = OIDC;
        state.fetch.mockImplementation(async (path: string) => {
            if (path === "/organization-sso/update" && calls() === 1) {
                throw { error: { code: "FRESH_SIGN_IN_REQUIRED" } };
            }

            return await answer(path);
        });
        state.verifyTotp.mockResolvedValue({});
        renderCards();
        await user.click(await screen.findByRole("button", { name: "Change" }));
        await user.click(screen.getByRole("button", { name: "Save" }));
        await user.type(await screen.findByLabelText("Code from your authenticator app"), "123456");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));

        await waitFor(() => expect(calls()).toBe(2));
        await screen.findByText("Connected with OpenID Connect");
    });

    it("tells an owner without two-factor to sign in again", async () => {
        const user = userEvent.setup();

        state.standing.current = { twoFactorEnabled: false };
        state.connection.current = OIDC;
        renderCards();
        await user.click(await screen.findByRole("button", { name: "Change" }));
        state.fetch.mockRejectedValueOnce({ error: { code: "FRESH_SIGN_IN_REQUIRED" } });
        await user.click(screen.getByRole("button", { name: "Save" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("Sign out and in again first, then make this change right away.");
    });

    it("requires it after asking, and only with a verified domain", async () => {
        const user = userEvent.setup();

        state.connection.current = OIDC;
        renderCards();
        await user.click(await screen.findByRole("switch", { name: "Require single sign-on" }));
        expect(state.actions.setSignInRule).not.toHaveBeenCalled();
        await user.click(await screen.findByRole("button", { name: REQUIRE_IT }));
        await waitFor(() => expect(state.actions.setSignInRule).toHaveBeenCalledWith({ expectedRevision: 3, organizationId: "org-1", signInRule: "sso" }));
    });

    it("cannot require a provider that signs nobody in", async () => {
        state.connection.current = { ...OIDC, domains: [] };
        renderCards();

        await screen.findByText("Off: none of your domains is verified.");
        expect(screen.getByRole("switch").getAttribute("aria-disabled") ?? String(screen.getByRole<HTMLButtonElement>("switch").disabled)).toBe("true");
    });

    it("says when the settings could not be read, and reads them again", async () => {
        const user = userEvent.setup();

        state.fetch.mockRejectedValueOnce(new Error("503"));
        renderCards();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("These settings could not be loaded.");
        await user.click(within(alert).getByRole("button", { name: "Try again" }));
        await screen.findByRole("button", { name: "Set up" });
    });

    it("empties a custom email field back to the usual one", async () => {
        const user = userEvent.setup();

        state.connection.current = { ...OIDC, emailField: "upn" };
        renderCards();
        await user.click(await screen.findByRole("button", { name: "Change" }));
        await user.clear(screen.getByLabelText("Email field (optional)"));
        await user.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() =>
            expect(state.fetch).toHaveBeenCalledWith("/organization-sso/update", {
                body: { oidc: { clientId: "client", emailField: "email" }, organizationId: "org-1" },
                method: "POST",
                throw: true,
            }),
        );
    });

    it("shows nothing without the feature, but keeps what is there in reach", async () => {
        state.features.current = { sso: false };
        renderCards();
        await waitFor(() => expect(state.fetch).toHaveBeenCalled());
        await waitFor(() => expect(screen.queryByText("Single sign-on")).toBeNull());
        expect(screen.queryByText("Company domains")).toBeNull();
    });

    it("lets an owner end a rule and a connection after the feature is taken away", async () => {
        const user = userEvent.setup();

        state.features.current = { sso: false };
        state.rule.current = "sso";
        state.connection.current = OIDC;
        renderCards();
        await user.click(await screen.findByRole("switch", { name: "Require single sign-on" }));
        await waitFor(() => expect(state.actions.setSignInRule).toHaveBeenCalledWith({ expectedRevision: 3, organizationId: "org-1", signInRule: null }));

        await user.click(screen.getByRole("button", { name: "Remove" }));
        await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: REMOVE }));
        await waitFor(() =>
            expect(state.fetch).toHaveBeenCalledWith("/organization-sso/remove", { body: { organizationId: "org-1" }, method: "POST", throw: true }),
        );
    });

    it("steps down to two-factor sign-in without Team, instead of to no rule at all, and asks first", async () => {
        const user = userEvent.setup();

        state.isTeamPlan.current = false;
        state.rule.current = "sso";
        state.connection.current = OIDC;
        renderCards();
        await user.click(await screen.findByRole("switch", { name: "Require single sign-on" }));

        expect(state.actions.setSignInRule).not.toHaveBeenCalled();

        await user.click(await screen.findByRole("button", { name: "Require two-factor instead" }));
        await waitFor(() => expect(state.actions.setSignInRule).toHaveBeenCalledWith({ expectedRevision: 3, organizationId: "org-1", signInRule: "strong" }));
    });
});
