/**
 * An organization's permission cap, read from its stored policy. Every reader goes through here, so a policy that no
 * longer parses is logged once per read, whichever path refused the run (a chat run, a computer worker or a coding-agent
 * task), and is capped at `ask` (`permissionCapOf`).
 */
import type { QueryCtx as QueryContext } from "../../_generated/server";
import { logger } from "../../lib/logger";
import type { PermissionCap, PolicyState } from "./organization-policy";
import { permissionCapOf, readPolicyState } from "./organization-policy";
import { maxThreadModeOfState } from "./thread-mode-ceiling";

const policyLogger = logger.scope("organization-policy");

/** The organization's stored policy as a reader sees it, from the primary, logged when it no longer parses. */
const readOrganizationPolicyState = async (context: Pick<QueryContext, "db">, organizationId: string): Promise<PolicyState> => {
    // From the primary: the policy table is global, and a regional replica can still hold the broader cap an admin just
    // tightened, which would let the next run keep tools the organization has taken away.
    const row = await context.db.organizationPolicies.findFirst({ consistency: "primary", where: { organizationId } });
    const state = readPolicyState(row?.document);

    if (state.kind === "unreadable") {
        policyLogger.error("A stored organization policy no longer parses; its runs are capped at ask", { organizationId });
    }

    return state;
};

export const readOrganizationPermissionCap = async (context: Pick<QueryContext, "db">, organizationId: string): Promise<PermissionCap> =>
    permissionCapOf(await readOrganizationPolicyState(context, organizationId));

/**
 * Whether an organization lets a run act with nobody approving each step: a coding agent on a computer approves its own tools, and a
 * task's coding agent or a pull request wake runs headless, so each is allowed only where the cap is `auto` AND the thread mode
 * ceiling is not `supervised`. A policy that no longer parses allows neither. One read of the policy answers both.
 */
export const organizationAllowsUnattendedRuns = async (context: Pick<QueryContext, "db">, organizationId: string): Promise<boolean> => {
    const state = await readOrganizationPolicyState(context, organizationId);

    return permissionCapOf(state) === "auto" && maxThreadModeOfState(state) !== "supervised";
};
