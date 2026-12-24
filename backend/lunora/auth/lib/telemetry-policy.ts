/**
 * An organization's telemetry switch (`telemetry` in the policy document): `off` stops analytics events and crash reports about its
 * members' use, whatever a member consented to. It never turns anything on: without it, each person's own consent decides.
 *
 * Fails closed: a policy that cannot be read, or a read that failed, counts as `off`.
 */
import type { QueryCtx } from "../../_generated/server";
import { getMembersByUserId } from "./better-auth-queries";
import type { RunPolicy } from "./run-settings";
import { readRunPolicy } from "./run-settings";

export const isTelemetryOff = (policy: RunPolicy): boolean => {
    if (policy.kind === "none") {
        return false;
    }

    return policy.kind === "unreadable" || policy.policy.telemetry === "off";
};

/** Whether any organization the person belongs to turned telemetry off: for a sender that cannot say which space it reports from. */
export const isTelemetryOffInAnyOrganization = async (context: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    let memberships: { organizationId: string }[];

    try {
        memberships = await getMembersByUserId(context as QueryCtx, userId);
    } catch {
        return true;
    }

    const policies = await Promise.all(memberships.map(async ({ organizationId }) => await readRunPolicy(context, userId, organizationId)));

    return policies.some((policy) => isTelemetryOff(policy));
};
