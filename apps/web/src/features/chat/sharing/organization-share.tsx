"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { toast } from "sonner";

import { useAuthOrganizationList } from "@/features/auth/hooks/use-auth-session";
import { useChatThread } from "@/features/chat/core/context/chat-context-hooks";
import type { ThreadData } from "@/features/chat/core/context/chat-context-types";
import { useCRPC } from "@/lib/lunora/crpc";

type BlockReason = "host" | "locked" | "noOrganization" | "stateless" | "temporary";

/**
 * Why a chat cannot be shared with its organization, as `setThreadOrgShare` refuses it (`chat/sharing.ts`). A locked chat comes first:
 * its read is a stub with no organization. The share's own refusals that cannot be known here (an owner whose merge started, a pull
 * request waking the chat, a membership that ended) come back as the mutation's error.
 */
export const orgShareBlockReason = (
    thread: Pick<ThreadData, "isTemporary" | "lockedAt" | "organizationId" | "runner" | "statelessMode">,
): BlockReason | null => {
    if (thread.lockedAt !== undefined && thread.lockedAt !== null) {
        return "locked";
    }

    if (thread.runner === "host") {
        return "host";
    }

    if (thread.isTemporary === true) {
        return "temporary";
    }

    if (thread.statelessMode === true) {
        return "stateless";
    }

    return thread.organizationId ? null : "noOrganization";
};

/**
 * The Access tab's organization section: the owner shares the chat, read-only, with every member of the chat's organization, or stops.
 * Anyone else sees nothing. Unsharing is never blocked: a locked, host-run or trashed
 * chat can still be unshared, so a switch that is on is never disabled by the reason.
 */
const OrganizationShare = ({ isOwner, threadId }: { isOwner: boolean; threadId: string }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const labelId = useId();
    const { thread } = useChatThread();
    const { data: organizations } = useAuthOrganizationList();
    const { isPending, mutate, variables } = useMutation(crpc.chat.sharing.setThreadOrgShare.mutationOptions());

    if (!thread) {
        return null;
    }

    // Only the owner has anything to change. Someone it is shared with has no line here: an invited grantee may not be a member, and
    // an organization reader's thread carries no share marker (`agent/org-reader-projection.ts`), so no line is right for both.
    if (!isOwner) {
        return null;
    }

    const isShared = Boolean(thread.orgSharedWith);

    const organizationName = organizations?.find((organization) => organization.id === thread.organizationId)?.name;
    const reason = orgShareBlockReason(thread);
    const reasons: Record<BlockReason, string> = {
        host: t`A coding-agent chat runs on your computer and cannot be shared.`,
        locked: t`Remove the passcode to share this chat with your organization.`,
        noOrganization: t`This chat is not filed under an organization.`,
        stateless: t`A stateless chat cannot be shared with your organization.`,
        temporary: t`A temporary chat cannot be shared with your organization.`,
    };
    const checked = isPending ? variables.share : isShared;
    const blockedBy = checked ? null : reason;

    const handleChange = (share: boolean) => {
        mutate(
            { share, threadId: threadId as never },
            {
                onError: (error) => toast.error(error instanceof Error ? error.message : t`Failed to update organization sharing`),
                onSuccess: () => {
                    toast.success(share ? t`Shared with your organization` : t`No longer shared with your organization`);
                    // The Shared list (`features/chat/shared`) keys its reads under this root.
                    void queryClient.invalidateQueries({ queryKey: ["shared-threads"] });
                },
            },
        );
    };

    return (
        <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-3">
                <div>
                    <p className="font-medium" id={labelId}>
                        {organizationName === undefined ? t`Share with your organization` : t`Share with ${organizationName}`}
                    </p>
                    <p className="text-muted-foreground text-sm">{t`Every member can read this chat. They cannot change it.`}</p>
                </div>
                <Switch aria-labelledby={labelId} checked={checked} disabled={isPending || blockedBy !== null} onCheckedChange={handleChange} />
            </div>
            {blockedBy !== null && <p className="text-muted-foreground text-xs">{reasons[blockedBy]}</p>}
        </div>
    );
};

export default OrganizationShare;
