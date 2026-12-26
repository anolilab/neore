import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { shardOptionsFor } from "@neore/client-runtime";

import type { SharedItem } from "./shared-item";

/**
 * Ends one share, by the mutation the item's own sharing dialog calls. The server checks the caller again there, so nothing about access
 * is decided here.
 */
export const revokeShare = async (client: Pick<LunoraClient, "mutation">, { itemId, kind, shareId }: SharedItem): Promise<void> => {
    const threadId = itemId as Id<"threads">;
    const pageId = itemId as Id<"pages">;

    switch (kind) {
        case "chat_guest_link": {
            const args = { linkId: shareId as Id<"threadGuestLinks">, threadId };

            // No waiting note is confirmed: they are not shown here, so the server refuses rather than delete one unread.
            await client.mutation(api.chat.guest_links.revokeGuestLink, args, shardOptionsFor(args));

            return;
        }
        case "chat_invite": {
            await client.mutation(api.chat.sharing.revokeThreadInvite, { inviteId: shareId as Id<"threadInvites"> });

            return;
        }
        case "chat_organization": {
            const args = { share: false, threadId };

            await client.mutation(api.chat.sharing.setThreadOrgShare, args, shardOptionsFor(args));

            return;
        }
        case "chat_person": {
            const args = { targetUserId: shareId, threadId };

            await client.mutation(api.chat.sharing.removeThreadAccess, args, shardOptionsFor(args));

            return;
        }
        case "chat_public": {
            const args = { isPublic: false, threadId };

            await client.mutation(api.chat.sharing.toggleThreadVisibility, args, shardOptionsFor(args));

            return;
        }
        case "chat_snapshot": {
            await client.mutation(api.chat.snapshots.revokeSnapshot, { snapshotId: shareId as Id<"chatSnapshots"> });

            return;
        }
        case "knowledge_collection": {
            await client.mutation(api.knowledge.collections.updateCollection, {
                collectionId: itemId as Id<"knowledgeCollections">,
                shareWithOrganization: false,
            });

            return;
        }
        case "page_invite": {
            await client.mutation(api.pages.sharing.revokePageInvite, { inviteId: shareId as Id<"pageInvites"> });

            return;
        }
        case "page_person": {
            const args = { pageId, targetUserId: shareId };

            await client.mutation(api.pages.sharing.removePageGrant, args, shardOptionsFor(args));

            return;
        }
        case "page_public": {
            const args = { isPublic: false, pageId };

            await client.mutation(api.pages.sharing.setPagePublic, args, shardOptionsFor(args));

            return;
        }
        case "skill": {
            await client.mutation(api.skills.functions.updateSkill, { skillId: itemId as Id<"skills">, visibility: "private" });

            return;
        }
        case "workflow_public": {
            await client.mutation(api.workflow.gallery.unpublishWorkflow, { projectId: itemId as Id<"projects"> });

            return;
        }
        default: {
            // A kind this build does not know (an older tab): nothing is ended, and the person is not told that it was.
            throw new Error(`Unknown kind of share: ${String(kind satisfies never)}`);
        }
    }
};
