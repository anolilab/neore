/**
 * The one answer that says an organization refuses this SIGN-IN, not this call: a 403 with this code, on every route
 * (`backend/lunora/organization-security/rules.ts`, which the web app's `access-refused.test.ts` holds this copy to). It never means signed out.
 */
export const ORGANIZATION_ACCESS_REFUSED = "ORGANIZATION_ACCESS_REFUSED";

/** The `reason` of the 403 an app's grant gets for the same refusal when it asks for a token (`auth/extension-grant.ts`). */
export const GRANT_REFUSED_BY_ORGANIZATION = "organization_rule";

const isRefusal = async (response: Response): Promise<boolean> => {
    try {
        const body = (await response.clone().json()) as { error?: { code?: unknown } } | null;

        return body?.error?.code === ORGANIZATION_ACCESS_REFUSED;
    } catch {
        return false;
    }
};

/** `fetchImpl`, telling `onRefused` of every such answer. The answer itself is passed on untouched. */
export const watchAccessRefusal
    = (fetchImpl: typeof fetch, onRefused: () => void): typeof fetch =>
        async (input, init) => {
            const response = await fetchImpl(input, init);

            if (response.status === 403 && await isRefusal(response)) {
                onRefused();
            }

            return response;
        };
