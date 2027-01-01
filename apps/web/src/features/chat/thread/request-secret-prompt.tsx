"use client";

/**
 * RequestSecretPrompt — a `requestSecret` tool call: the assistant paused mid-run to ask the user for a secret
 * (`backend/lunora/chat/tools/request-secret.ts`), on the card of `secret-request-card.tsx`. The values go to the server in one call
 * (`answerSecretRequest`) that stores each encrypted and resumes the run with only opaque references.
 *
 * Only the thread owner can answer: the value is stored for them and used with their keys and servers. Anyone else sees the request read-only.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { ToolPart } from "@neore/chat-ui/types";
import { useMutation } from "@tanstack/react-query";
import type { ComponentProps, FC } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { useCRPC } from "@/lib/lunora/crpc";

import type { RequestSecretInput, SecretAnswers } from "./secret-request-card";
import SecretRequestCard from "./secret-request-card";

const RequestSecretPrompt: FC<{ part: ToolPart }> = ({ part }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { thread, threadId } = useChatThread();
    const { data: sessionData } = useAuthSession();
    // The mutation cache holds a mutation's variables for five minutes after it settles; `gcTime: 0` drops them (the value) at once.
    // Offline, the default network mode would PAUSE the call with the value in its variables; `always` sends it now, so it fails and is dropped.
    const { isPending, mutateAsync, reset } = useMutation({
        ...crpc.chat.request_secret.answerSecretRequest.mutationOptions(),
        gcTime: 0,
        networkMode: "always",
        retry: 0,
    });
    const input = (typeof part.input === "object" && part.input !== null ? part.input : {}) as RequestSecretInput;
    const approvalId = part.approval?.id;
    // A public viewer's thread copy has no `userId`, so it never matches.
    const isOwner = !!thread?.userId && thread.userId === sessionData?.user?.id;

    const answer = async (answers: SecretAnswers | null): Promise<void> => {
        const [first, ...more] = answers ?? [];

        await mutateAsync({
            approvalId: approvalId ?? "",
            expectedUrl: first?.expectedUrl ?? "",
            ...(more.length > 0 && { more }),
            threadId: threadId as Id<"threads">,
            value: first?.value ?? null,
        }).finally(() => {
            // The mutation's own copy of the arguments goes too.
            reset();
        });
    };

    const statusOf: ComponentProps<typeof SecretRequestCard>["statusOf"] = ({ closed, submitted }) => {
        if (part.state === "output-denied" || submitted === "decline") {
            return t`Declined — continuing without it`;
        }

        if (part.state === "output-available") {
            return Array.isArray(input.fields)
                ? t`Saved — the assistant can use each once, in this reply`
                : t`Saved — the assistant can use it once, in this reply`;
        }

        if (submitted || part.state === "approval-responded") {
            return t`Saved — continuing`;
        }

        if (closed) {
            return t`Closed — the conversation moved on. Ask again in the chat.`;
        }

        if (part.state === "input-streaming" || part.state === "input-available") {
            return t`Preparing a request…`;
        }

        return isOwner ? t`Waiting for you` : t`Waiting for the owner`;
    };

    return (
        <SecretRequestCard
            input={input}
            isBusy={isPending || !approvalId || !threadId}
            isOpen={part.state === "approval-requested"}
            isOwner={isOwner}
            onAnswer={answer}
            statusOf={statusOf}
        />
    );
};

export default RequestSecretPrompt;
