"use client";

/**
 * A paused tool call that waits for the sign-in of a connector or of the person's own server, shown as that: it needs the person to sign in again, with
 * **Sign in** and **Continue without it**. The run stays paused. When the sign-in completes (the callback returns here and the
 * connector's state changes) the same card turns to "Signed in", and **Continue** answers the request, which the server accepts
 * only after it reads the connector as signed in itself. **Continue without it** denies the call and the run goes on without the
 * connector's tools.
 *
 * Only the thread's owner answers, as for any approval. What identifies the request is the server's own read
 * (`getConnectorSignInRequest`), never anything on the call or its input.
 */

import { useLingui } from "@lingui/react/macro";
import { connectorStateKey } from "@neore/backend/agent/connector-state-shape";
import type { Id } from "@neore/backend/dataModel";
import { CheckIcon, KeyIcon, XIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC, ReactNode } from "react";
import { useId, useState } from "react";

import { errorCode } from "@/features/chat/guest-links/error-code";
import { RequestCard } from "@/features/chat/requests/request-card";
import { RequestButton } from "@/features/chat/requests/request-control";
import { useRelayFlag } from "@/hooks/use-relay-flags";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { spelled, UnseenWarning, wordsHideText } from "../requests/unseen-text";
import { useConnectorSignIn } from "./use-connector-sign-in";

type Answer = "continue" | "without";

interface ConnectorSignInApprovalProps {
    approvalId: string;
    request: { name: string; signedIn: boolean; slug: string; source: "connector" | "server"; state: "closed" | "continued" | "declined" | "open" };
    threadId: Id<"threads">;
    tool: string;
}

const ConnectorSignInApproval: FC<ConnectorSignInApprovalProps> = ({ approvalId, request, threadId, tool: toolName }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const headingId = useId();
    const warningId = useId();
    const { signedIn, state } = request;
    // The names are the server's or the agent's words: written where a sentence takes them, hidden characters and all.
    const name = spelled(request.name, "prose");
    const tool = spelled(toolName, "prose");
    const warnedBy = wordsHideText([request.name, toolName]) ? warningId : undefined;
    const [answer, setAnswer] = useState<Answer | null>(null);
    // The answer that was refused because the request had been closed, before the live read said so.
    const [refusedAsClosed, setRefusedAsClosed] = useState(false);
    const closed = refusedAsClosed || state === "closed";
    const answered = answer !== null || state === "continued" || state === "declined";
    const { isPending, mutate } = useMutation(crpc.chat.tool_permissions.respondToToolApproval.mutationOptions());
    const { dialog, signIn, startingKey } = useConnectorSignIn();
    const starting = startingKey === connectorStateKey(request);

    const respond = (next: Answer) => {
        setAnswer(next);
        mutate(
            { approvalId, decision: next === "continue" ? "approve" : "deny", threadId },
            {
                onError: (error) => {
                    setAnswer(null);

                    const code = errorCode(error);

                    if (code === "TOOL_REQUEST_ABANDONED") {
                        setRefusedAsClosed(true);

                        return;
                    }

                    // The connector's state moved back since the card read it: the live read corrects the card, and this says why.
                    if (code === "CONNECTOR_STILL_SIGNED_OUT") {
                        showError(t`Sign in to ${name} first, then continue.`);

                        return;
                    }

                    showError(error instanceof Error ? error : t`Could not send your answer. Please try again.`);
                },
            },
        );
    };

    let statusText = t`Waiting for you to sign in`;

    if (closed) {
        statusText = t`This request was closed when the conversation moved on`;
    } else if (answer === "without" || state === "declined") {
        statusText = t`Continuing without ${name}`;
    } else if (answer === "continue" || state === "continued") {
        statusText = t`Signed in. Continuing`;
    } else if (signedIn) {
        statusText = t`Signed in. Continue when you are ready`;
    }

    return (
        <RequestCard isAnswered={answered} isOpen={!closed} labelledBy={headingId}>
            <div className="flex items-start gap-2">
                <KeyIcon aria-hidden="true" className="text-attention mt-0.5 size-4 shrink-0" />
                <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium" id={headingId}>
                        {t`${name} needs you to sign in again`}
                    </p>
                    <p className="text-muted-foreground text-xs">{t`The run is paused before it uses ${tool}.`}</p>
                    <p className="text-muted-foreground text-xs" role="status">
                        {statusText}
                    </p>
                </div>
            </div>

            {warnedBy !== undefined && <UnseenWarning id={warnedBy} />}

            {!closed && !answered && (
                <div className="mt-3 flex flex-wrap gap-2">
                    {signedIn ? (
                        <RequestButton answer="primary" aria-describedby={warnedBy} disabled={isPending} onClick={() => respond("continue")} size="sm">
                            <CheckIcon aria-hidden="true" />
                            {t`Continue`}
                            <span className="sr-only">, {name}</span>
                        </RequestButton>
                    ) : (
                        <RequestButton
                            answer="primary"
                            aria-describedby={warnedBy}
                            disabled={isPending || startingKey !== undefined}
                            onClick={() => signIn(request)}
                            size="sm"
                        >
                            <KeyIcon aria-hidden="true" />
                            {starting ? t`Opening…` : t`Sign in`}
                            <span className="sr-only">, {name}</span>
                        </RequestButton>
                    )}
                    <RequestButton answer="refuse" disabled={isPending || starting} onClick={() => respond("without")} size="sm" variant="outline">
                        <XIcon aria-hidden="true" />
                        {t`Continue without it`}
                        <span className="sr-only">, {name}</span>
                    </RequestButton>
                </div>
            )}
            {dialog}
        </RequestCard>
    );
};

interface ConnectorSignInGateProps {
    approvalId: string | undefined;
    children: ReactNode;
    isOwner: boolean;
    threadId: string | undefined;
    tool: string;
}

/**
 * Around the plain approval card of an MCP tool: with the rollout flag on for the person, when the server says the request waits for a
 * connector's sign-in, the sign-in card is shown instead; for every other request, and with the flag off (nothing is read then), the
 * plain card. Only the thread's owner is asked (the read is theirs alone). While the server's answer about the flag is out, the owner sees nothing
 * (the answer is kept for 30 minutes, so only the first card waits), for a plain approval card would offer buttons a sign-in request does not have.
 */
const ConnectorSignInGate: FC<ConnectorSignInGateProps> = ({ approvalId, children, isOwner, threadId, tool }) => {
    const crpc = useCRPC();
    const thread = threadId as Id<"threads"> | undefined;
    const { isChecking: isFlagChecking, isOn: isFlagOn } = useRelayFlag("connectorSignInCard");
    const asks = isOwner && approvalId !== undefined && thread !== undefined;
    const enabled = isFlagOn && asks;
    const { data, isPending } = useQuery(
        crpc.chat.connector_sign_in_request.getConnectorSignInRequest.queryOptions(enabled ? { approvalId, threadId: thread } : skipToken),
    );

    // Until the server has said whether the rollout is on, and then which kind of request this is, no answer button is shown: a sign-in request has none that works.
    if ((asks && isFlagChecking) || (enabled && isPending)) {
        return null;
    }

    if (enabled && data) {
        return <ConnectorSignInApproval approvalId={approvalId} request={data} threadId={thread} tool={tool} />;
    }

    return <>{children}</>;
};

export default ConnectorSignInGate;
