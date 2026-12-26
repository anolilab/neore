import type { useAuth } from "@/features/auth/lib/auth-ui-provider";

/** `auth/organization-sso.ts` on the backend: routes of better-auth's, because it holds the provider's row. */

type AuthClient = ReturnType<typeof useAuth>["authClient"];

export interface SsoConnection {
    clientId: string | null;
    domains: string[];
    /** The claim or attribute that holds the address, when it is not the usual one. */
    emailField: string | null;
    issuer: string | null;
    protocol: "oidc" | "saml";
}

/** What an owner enters at their identity provider. Known before anything is connected. */
export interface SsoSetup {
    assertionUrl: string;
    entityId: string;
    redirectUrl: string;
}

export interface SsoState {
    connection: SsoConnection | null;
    setup: SsoSetup;
}

export interface OidcInput {
    clientId: string;
    clientSecret: string;
    emailField?: string;
    issuer: string;
}

export interface SamlInput {
    emailField?: string;
    metadata: string;
}

export type SsoInput = { oidc: OidcInput } | { saml: SamlInput };

export type SsoUpdate = { oidc: Partial<Omit<OidcInput, "issuer">> } | { saml: Partial<SamlInput> };

export const readOrganizationSso = async (authClient: AuthClient, organizationId: string): Promise<SsoState> =>
    (await authClient.$fetch("/organization-sso/get", { query: { organizationId }, throw: true })) as SsoState;

const post = async (authClient: AuthClient, path: string, body: object): Promise<void> => {
    await authClient.$fetch(path, { body, method: "POST", throw: true });
};

export const connectOrganizationSso = async (authClient: AuthClient, organizationId: string, input: SsoInput): Promise<void> => {
    await post(authClient, "/organization-sso/connect", { organizationId, ...input });
};

export const updateOrganizationSso = async (authClient: AuthClient, organizationId: string, input: SsoUpdate): Promise<void> => {
    await post(authClient, "/organization-sso/update", { organizationId, ...input });
};

export const removeOrganizationSso = async (authClient: AuthClient, organizationId: string): Promise<void> => {
    await post(authClient, "/organization-sso/remove", { organizationId });
};
