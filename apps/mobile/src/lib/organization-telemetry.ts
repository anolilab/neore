import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";

/** The slice of the client this uses, so tests can fake it. */
export type TelemetryClient = Pick<LunoraClient, "query">;

/**
 * Whether any organization the person belongs to turned telemetry off. The phone works in no particular organization, so one is
 * enough. `undefined` when the server did not answer: what was last known stands.
 */
export const readTelemetryOff = async (client: TelemetryClient): Promise<boolean | undefined> => {
    try {
        const { off } = await client.query(api.auth.organization_policy.getTelemetryPolicy, { anyOrganization: true });

        return off;
    } catch {
        return undefined;
    }
};
