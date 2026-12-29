"use client";

import { useLingui } from "@lingui/react/macro";
import { allowSays } from "@neore/ai/utils/permission-options";
import { markUnseen, REQUEST_KINDS, requestHidesText } from "@neore/ai/utils/unseen-text";
import { ShieldWarningIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useId, useMemo } from "react";

import { RequestButton } from "@/features/chat/requests/request-control";
import HostMarkdown from "@/features/develop/components/host-markdown";

import { spelled, UnseenText, UnseenWarning } from "../requests/unseen-text";
import { hidesText } from "./plan-hides-text";
import QuotePlanButton from "./quote-plan-button";

/** A request a coding agent waits on, as the backend lists it (`acp/validators.ts#vPendingPermission`). */
export interface PendingRequest {
    command?: string;
    folder?: string;
    /** Whether something the agent wrote in it holds a hidden character that nothing explains, as the server judged it. A server that does not say leaves it to the card. */
    hidesText?: boolean;
    incomplete?: boolean;
    options: { kind: string; name: string; optionId: string }[];
    /** The plan the agent proposes, as Markdown, when it asks to leave its plan mode. */
    plan?: string;
    /** The request asks to leave the agent's plan mode, and its plan did not come with it: no allow is offered here. */
    planMissing?: boolean;
    requestId: string;
    /** The session was restored or forked from an earlier agent session, which the computer cannot vouch for: no allow is offered here, only on the computer. */
    restored?: boolean;
    /** The session was given content from outside the person's own words: no allow is offered here, only on the computer. */
    tainted?: boolean;
    target?: string;
    tool: string;
    /** The kind the agent gave the call (`switch_mode` for a plan). Not every agent sends one. */
    toolKind?: string;
}

/** What a card sends: one of the agent's own options, or a decline that names none (the computer says no for the agent as its own window does). */
export type PermissionAnswer = { decline: true } | { optionId: string };

const PermissionRequestCard: FC<{ busy: boolean; onAnswer: (answer: PermissionAnswer) => void; request: PendingRequest }> = ({ busy, onAnswer, request }) => {
    const { t } = useLingui();
    const planId = useId();
    const warningId = useId();
    const hasHidden = useMemo(() => request.hidesText ?? requestHidesText(request), [request]);
    const allow = request.options.find((option) => option.kind === "allow_once");
    const reject = request.options.find((option) => option.kind === "reject_once");
    const allowSaid = allowSays(request.options, { command: request.command, kind: request.toolKind, plan: request.plan });
    const allowName = allowSaid === undefined ? undefined : spelled(allowSaid, REQUEST_KINDS.options);
    // The computer and the server leave out an option that ends the agent's permission checks: with no other, a plan cannot be accepted.
    const isBypassOnly =
        allow === undefined &&
        request.plan !== undefined &&
        request.incomplete !== true &&
        request.planMissing !== true &&
        request.tainted !== true &&
        request.restored !== true;

    return (
        <li className="bg-muted rounded-lg border p-3 text-sm" data-request-card="">
            <p className="flex items-center gap-2 font-medium">
                <ShieldWarningIcon aria-hidden="true" className="size-4 shrink-0" />
                <UnseenText kind={REQUEST_KINDS.tool} text={request.tool} />
            </p>
            {hasHidden && <UnseenWarning id={warningId} />}
            {request.target !== undefined && (
                <p className="text-muted-foreground mt-1 font-mono text-xs break-all">
                    <UnseenText kind={REQUEST_KINDS.target} text={request.target} />
                </p>
            )}
            {request.command !== undefined && (
                <pre className="mt-1 max-h-32 overflow-auto rounded border p-2 font-mono text-xs whitespace-pre-wrap">
                    <UnseenText kind={REQUEST_KINDS.command} text={request.command} />
                </pre>
            )}
            {request.plan !== undefined && (
                <div className="mt-2">
                    <div className="flex items-center gap-2">
                        <h3 className="text-xs font-medium" id={planId}>
                            {t`Proposed plan`}
                        </h3>
                        <QuotePlanButton plan={request.plan} />
                    </div>
                    {/* A long plan scrolls inside its box, by keyboard too, so the answer stays in view. */}
                    <div
                        aria-labelledby={planId}
                        className="bg-background focus-visible:ring-ring mt-1 max-h-[40dvh] overflow-auto rounded border p-3 outline-none focus-visible:ring-2"
                        data-markdown-part={request.plan}
                        data-quotable=""
                        role="region"
                        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region has to take the focus to be scrolled by keyboard
                        tabIndex={0}
                    >
                        {hidesText(request.plan) || markUnseen(request.plan, { kind: REQUEST_KINDS.plan }).hasMarks ? (
                            <pre className="font-sans text-sm/relaxed wrap-anywhere whitespace-pre-wrap">
                                <UnseenText kind={REQUEST_KINDS.plan} text={request.plan} />
                            </pre>
                        ) : (
                            <HostMarkdown text={request.plan} />
                        )}
                    </div>
                </div>
            )}
            {request.folder !== undefined && <p className="text-muted-foreground mt-1 text-xs">{t`In ${spelled(request.folder, REQUEST_KINDS.folder)}`}</p>}
            {request.incomplete === true && (
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300" role="note">
                    {t`This request was too long to show whole. You can decline it here; to allow it, answer on your computer.`}
                </p>
            )}
            {request.planMissing === true && (
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300" role="note">
                    {t`The agent's plan did not come with this request. You can decline it here; to allow it, answer on your computer.`}
                </p>
            )}
            {request.tainted === true && (
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300" role="note">
                    {t`This session was given content from outside your own words. You can decline this request here; to allow it, answer on your computer.`}
                </p>
            )}
            {request.tainted !== true && request.restored === true && (
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300" role="note">
                    {t`This session was resumed from an earlier one, so what it already knows is not known here. You can decline this request here; to allow it, answer on your computer.`}
                </p>
            )}
            {allowName !== undefined && <p className="text-muted-foreground mt-1 text-xs">{t`Allowing it means, in the agent's words: ${allowName}`}</p>}
            {isBypassOnly && (
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300" role="note">
                    {t`This agent offers no safe way to accept the plan once. You can only decline it.`}
                </p>
            )}
            <div className="mt-2 flex gap-2">
                {allow !== undefined && (
                    <RequestButton
                        answer="primary"
                        aria-describedby={hasHidden ? warningId : undefined}
                        disabled={busy}
                        onClick={() => onAnswer({ optionId: allow.optionId })}
                        size="sm"
                        type="button"
                    >
                        {t`Allow once`}
                    </RequestButton>
                )}
                <RequestButton
                    answer="refuse"
                    disabled={busy}
                    onClick={() => onAnswer(reject === undefined ? { decline: true } : { optionId: reject.optionId })}
                    size="sm"
                    type="button"
                    variant="outline"
                >
                    {t`Decline`}
                </RequestButton>
            </div>
        </li>
    );
};

export default PermissionRequestCard;
