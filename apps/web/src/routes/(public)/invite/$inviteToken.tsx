import { useLingui } from "@lingui/react/macro";
import { noteThreadShard } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { LinkButton } from "@/components/link-button";
import { AUTH_TITLE } from "@/features/auth/components/auth/auth-styles";
import GatePage from "@/features/auth/components/auth/gate-page";
import { errorCode } from "@/features/chat/guest-links/error-code";
import { invalidateSharedThreads } from "@/features/chat/shared/use-shared-threads";
import { requireSession } from "@/lib/auth/route-guard";
import { useCRPC } from "@/lib/lunora/crpc";

/** What the backend refuses an invitation with. It answers CONFLICT while a guest's chats move to the account they signed in to. */
const REFUSALS = new Map<unknown, "invalid" | "moving">([
    ["BAD_REQUEST", "invalid"],
    ["CONFLICT", "moving"],
    ["NOT_FOUND", "invalid"],
]);

const InvitePage = () => {
    const { t } = useLingui();
    const inviteToken = Route.useParams({ select: ({ inviteToken: selected }) => selected });
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const [status, setStatus] = useState<"error" | "invalid" | "loading" | "moving" | "success">("loading");

    const acceptInviteMutation = useMutation(crpc.chat.sharing.acceptThreadInvite.mutationOptions());

    const handleAcceptInvite = async () => {
        try {
            const result = await acceptInviteMutation.mutateAsync({ inviteToken });

            // The thread lives on its owner's shard (`packages/client-runtime/src/shard-routing.ts`).
            noteThreadShard(result.threadId, result.ownerId);
            // The accepted chat is now in the Shared list, and may be the first grant: the Mine / Shared switch appears.
            void invalidateSharedThreads(queryClient);
            setStatus("success");
            // Redirect to the thread after a short delay
            setTimeout(() => {
                void navigate({ params: { threadId: result.threadId }, to: "/chat/$threadId" });
            }, 2000);
        } catch (error) {
            setStatus(REFUSALS.get(errorCode(error)) ?? "error");
        }
    };

    return (
        <GatePage gate="open">
            <div className="flex flex-col items-start gap-7">
                <div aria-live="polite">
                    <h1 className={AUTH_TITLE}>
                        {status === "loading" && t`You are invited to a chat`}
                        {status === "success" && t`Invitation accepted`}
                        {status === "invalid" && t`This invite is not valid`}
                        {(status === "error" || status === "moving") && t`Failed to accept invite`}
                    </h1>
                    <p className="text-muted-foreground mt-4 text-lg text-pretty">
                        {status === "loading" && t`Accept the invitation, and the chat opens.`}
                        {status === "success" && t`Opening the chat…`}
                        {status === "invalid" && t`It may have expired, been revoked, or already been used. Ask for a new link.`}
                        {status === "moving" && t`An account is moving right now. Sign in to your own account, or try again in a minute.`}
                        {status === "error" && t`Something went wrong. Try again.`}
                    </p>
                </div>
                {status !== "success" && status !== "invalid" && (
                    <Button disabled={acceptInviteMutation.isPending} onClick={handleAcceptInvite} size="xl">
                        {t`Accept invitation`}
                    </Button>
                )}
                {status === "invalid" && (
                    <LinkButton size="xl" to="/chat" variant="outline">
                        {t`Go to chat`}
                    </LinkButton>
                )}
            </div>
        </GatePage>
    );
};

export const Route = createFileRoute("/(public)/invite/$inviteToken")({
    beforeLoad: async ({ context, location, params: _params }) => {
        // Check if user is authenticated
        requireSession(context, location);
    },
    component: InvitePage,
});
