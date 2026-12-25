"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import { ARCHIVED_CHATS_ROOT } from "@/features/settings/hooks/use-archived-chats";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

interface KeptChatMarkProps {
    threadId: string;
    title: string;
}

/** Says that the person kept this chat from the deletion of old archived chats, and takes that back. */
const KeptChatMark: FC<KeptChatMarkProps> = ({ threadId, title }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const release = useMutation(
        crpc.chat.archive_retention.keepArchivedChat.mutationOptions({
            onError: (error: Error) => showError(error),
            onSuccess: () => {
                toast.success(t`This chat can be deleted again. You get a notice first.`);
                void queryClient.invalidateQueries({ queryKey: [ARCHIVED_CHATS_ROOT] });
            },
        }),
    );

    return (
        <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
            {t`Kept from deletion`}
            <Button
                aria-label={t`Allow deletion of ${title}`}
                className="h-auto p-0 text-xs"
                disabled={release.isPending}
                onClick={() => release.mutate({ keep: false, threadId: threadId as Id<"threads"> })}
                size="sm"
                variant="link"
            >
                {t`Allow deletion`}
            </Button>
        </p>
    );
};

export default KeptChatMark;
