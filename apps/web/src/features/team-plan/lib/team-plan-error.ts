/** The code the backend refuses with when an organization needs Team (`backend/lunora/billing/team-plan.ts`). */
export const TEAM_PLAN_REQUIRED = "TEAM_PLAN_REQUIRED";

/**
 * Whether an error is that refusal, in either shape the app sees: better-auth's `{ error: { code } }` and a Lunora error's `data.code`
 * (`{ code }` alone for a string-coded one).
 */
export const isTeamPlanRequired = (error: unknown): boolean => {
    const record = error as { code?: unknown; data?: { code?: unknown }; error?: { code?: unknown } } | null | undefined;

    return record?.code === TEAM_PLAN_REQUIRED || record?.data?.code === TEAM_PLAN_REQUIRED || record?.error?.code === TEAM_PLAN_REQUIRED;
};
