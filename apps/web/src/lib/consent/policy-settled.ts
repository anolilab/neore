import type { useSnapshot } from "@c15t/react";

/**
 * Whether c15t has its policy, or failed to load it. Until then it judges the stored choice against a fallback policy and answers
 * "not granted" for everyone, and what it then shows changes again when the policy arrives.
 */
const isPolicySettled = ({ policyPending, resolution }: ReturnType<typeof useSnapshot>): boolean => !policyPending || resolution.status === "failed";

export default isPolicySettled;
