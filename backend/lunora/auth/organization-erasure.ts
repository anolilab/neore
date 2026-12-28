/**
 * Everything that has to go with an organization once its row is deleted: one queued job per owner of its data, each safe to run twice.
 * Called from better-auth's delete route (`auth.ts`); any other way an organization is deleted queues exactly the same set.
 */
import { queueOrganizationHostTokenCheck } from "../acp/gateway-token-eligibility";
import { queueOrganizationShareErase } from "../agent/org-share-jobs";
import { queueOrganizationBillingCancel } from "../billing/gdpr";
import { queueOrganizationProposalsErase } from "../content-proposals/jobs";
import { queueOrganizationHistoryErase } from "../lib/document-history";
import { queueOrganizationAuditErase } from "../organization-security/audit-gdpr";
import { queueOrganizationSecurityErase } from "../organization-security/erase";
import { queueNotePrune } from "../project-notes/sweep";
import { queueOrganizationRepoErase } from "../projects/gdpr";
import { queueOrganizationSharingEventsErase } from "../sharing-history/gdpr";
import { queueOrganizationInvitationsErase } from "./organization-invitations-erase";
import { queueOrganizationPolicyErase } from "./organization-policy-erase";
import { queueOrganizationTeamsErase } from "./organization-teams-erase";

export const queueOrganizationErasure = async (organizationId: string): Promise<void> => {
    await queueOrganizationBillingCancel(organizationId, true);
    await queueOrganizationPolicyErase(organizationId);
    await queueOrganizationTeamsErase(organizationId);
    await queueOrganizationSecurityErase(organizationId);
    await queueOrganizationAuditErase(organizationId);
    await queueOrganizationRepoErase(organizationId);
    await queueOrganizationShareErase(organizationId);
    await queueOrganizationSharingEventsErase(organizationId);
    await queueOrganizationHostTokenCheck(organizationId);
    await queueNotePrune(organizationId);
    await queueOrganizationProposalsErase(organizationId);
    await queueOrganizationInvitationsErase(organizationId);
    await queueOrganizationHistoryErase(organizationId);
};
