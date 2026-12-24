import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import type { PolicySpace } from "../chat/lib/policy-space";
import { OrganizationModelPolicyError, PERSONAL_SPACE } from "../chat/lib/policy-space";

/**
 * The space a file's ingest and summary run in. A file in a collection shared with an organization carries that organization's content,
 * so the organization's model and provider lists hold for it, judged by the owner's membership; any other file is the person's own and
 * reads no policy (and no collection). A collection that cannot be read is refused (`OrganizationModelPolicyError`), never taken as
 * personal. Nothing writes `knowledgeFiles.organizationId` yet; it is honoured when set.
 */
export const knowledgeFileSpace = async (
    ctx: Pick<ActionCtx, "runQuery">,
    file: { collectionId?: Id<"knowledgeCollections">; organizationId?: string; userId: string },
): Promise<PolicySpace> => {
    if (file.organizationId) {
        return { organizationId: file.organizationId, policyUserId: file.userId };
    }

    if (file.collectionId === undefined) {
        return PERSONAL_SPACE;
    }

    const organizationId = await ctx.runQuery(internal.knowledge.functions.getCollectionOrganization, { collectionId: file.collectionId }).catch(() => {
        throw new OrganizationModelPolicyError();
    });

    return organizationId === null ? PERSONAL_SPACE : { organizationId, policyUserId: file.userId };
};
