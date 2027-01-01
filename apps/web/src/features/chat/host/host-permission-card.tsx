"use client";

import { useLingui } from "@lingui/react/macro";
import { allowSays } from "@neore/ai/utils/permission-options";
import { markUnseen, REQUEST_KINDS, requestHidesText } from "@neore/ai/utils/unseen-text";
import { Button } from "@neore/ui/components/button";
import { CapCodeBlocksContext } from "@neore/ui/hooks/use-streamdown-appearance";
import { ShieldWarningIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useCallback, useEffect, useId, useMemo, useRef } from "react";

import { RequestButton } from "@/features/chat/requests/request-control";
import HostMarkdown from "@/features/develop/components/host-markdown";

import { CutBoxes, describedBy, RequestBox, RequestTextBox, useCutBoxes } from "../requests/request-box";
import { spelled, UnseenText, UnseenWarning } from "../requests/unseen-text";
import type { PlanChangesField } from "./plan-changes";
import PlanChangesForm from "./plan-changes-form";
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
    /** Neore resumed this chat's own session: an allow is offered, and the card says that Neore does not know everything it read before. */
    resumed?: boolean;
    /** The session was given content from outside the person's own words: no allow is offered here, only on the computer. */
    tainted?: boolean;
    target?: string;
    tool: string;
    /** The kind the agent gave the call (`switch_mode` for a plan). Not every agent sends one. */
    toolKind?: string;
}

/** What a card sends: one of the agent's own options, or a decline that names none (the computer says no for the agent as its own window does). */
export type PermissionAnswer = { decline: true } | { optionId: string };

/** "Ask for changes", given for a request with a plan. Whoever draws the card keeps the words (`plan-changes.ts`). */
export interface PlanChangesControls {
    /** The open field, or `undefined` while the card shows its buttons. */
    field?: PlanChangesField;
    /** Closes the field. Once the plan is declined, or gone, the words go to the message box. */
    onClose: () => void;
    onOpen: () => void;
    /** Declines the plan with `decline`, then gives the agent the words. */
    onSend: (decline: PermissionAnswer) => void;
    onText: (text: string) => void;
}

interface CardProps {
    busy: boolean;
    changes?: PlanChangesControls;
    onAnswer: (answer: PermissionAnswer) => void;
    request: PendingRequest;
}

const PermissionRequestCard: FC<CardProps> = ({ busy, changes, onAnswer, request }) => {
    const { t } = useLingui();
    const planId = useId();
    const warningId = useId();
    const resumedId = useId();
    const { noteIds, report } = useCutBoxes();
    const hasHidden = useMemo(() => request.hidesText ?? requestHidesText(request), [request]);
    const allow = request.options.find((option) => option.kind === "allow_once");
    const reject = request.options.find((option) => option.kind === "reject_once");
    const allowSaid = allowSays(request.options, { command: request.command, kind: request.toolKind, plan: request.plan });
    const allowName = allowSaid === undefined ? undefined : spelled(allowSaid, REQUEST_KINDS.options);
    const declineAnswer: PermissionAnswer = reject === undefined ? { decline: true } : { optionId: reject.optionId };
    // A plan is started rather than allowed; what is sent is the same one-time allow.
    const allowLabel = request.plan === undefined ? t`Allow once` : t({ context: "plan answer", message: "Start" });
    const field = changes?.field;
    const isFieldOpen = field !== undefined;
    const askRef = useRef<HTMLButtonElement>(null);
    const returnsFocus = useRef(false);
    const focusesField = useRef(false);

    // Cancel takes the field away from under the focus: it goes back to the button that opened it.
    useEffect(() => {
        if (isFieldOpen || !returnsFocus.current) {
            return;
        }

        returnsFocus.current = false;
        askRef.current?.focus();
    }, [isFieldOpen]);

    // The press that opens the field puts the focus in it; a field that only comes back with its chat takes none.
    const focusOpened = useCallback((form: HTMLDivElement | null) => {
        if (!form || !focusesField.current) {
            return;
        }

        focusesField.current = false;
        form.querySelector("textarea")?.focus();
    }, []);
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
            <CutBoxes report={report}>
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
                    <RequestTextBox aria-label={t`Command`} className="max-h-32 rounded border" text={request.command}>
                        <UnseenText kind={REQUEST_KINDS.command} text={request.command} />
                    </RequestTextBox>
                )}
                {request.plan !== undefined && (
                    <div className="mt-2">
                        <div className="flex items-center gap-2">
                            <h3 className="text-xs font-medium" id={planId}>
                                {t`Proposed plan`}
                            </h3>
                            <QuotePlanButton plan={request.plan} />
                        </div>
                        {/* A long plan scrolls inside its box, so the answer stays in view. A code block in it wraps and has no height of its own: a second scroll
                            bar inside could not be reached by keyboard. */}
                        <RequestBox
                            aria-labelledby={planId}
                            className="bg-background max-h-[40dvh] rounded border p-3 [&_[data-streamdown=code-block-body]]:max-h-none! [&_[data-streamdown=code-block-body]_pre]:whitespace-pre-wrap"
                            data-markdown-part={request.plan}
                            data-quotable=""
                        >
                            {hidesText(request.plan) || markUnseen(request.plan, { kind: REQUEST_KINDS.plan }).hasMarks ? (
                                <pre className="font-sans text-sm/relaxed wrap-anywhere whitespace-pre-wrap">
                                    <UnseenText kind={REQUEST_KINDS.plan} text={request.plan} />
                                </pre>
                            ) : (
                                <CapCodeBlocksContext value={false}>
                                    <HostMarkdown text={request.plan} />
                                </CapCodeBlocksContext>
                            )}
                        </RequestBox>
                    </div>
                )}
                {request.folder !== undefined && <p className="text-muted-foreground mt-1 text-xs">{t`In ${spelled(request.folder, REQUEST_KINDS.folder)}`}</p>}
                {request.incomplete === true && (
                    <p className="text-warning-foreground mt-1 text-xs" role="note">
                        {t`This request was too long to show whole. You can decline it here; to allow it, answer on your computer.`}
                    </p>
                )}
                {request.planMissing === true && (
                    <p className="text-warning-foreground mt-1 text-xs" role="note">
                        {t`The agent's plan did not come with this request. You can decline it here; to allow it, answer on your computer.`}
                    </p>
                )}
                {request.tainted === true && (
                    <p className="text-warning-foreground mt-1 text-xs" role="note">
                        {t`This session was given content from outside your own words. You can decline this request here; to allow it, answer on your computer.`}
                    </p>
                )}
                {request.tainted !== true && request.restored === true && (
                    <p className="text-warning-foreground mt-1 text-xs" role="note">
                        {t`This session was resumed from an earlier one, so what it already knows is not known here. You can decline this request here; to allow it, answer on your computer.`}
                    </p>
                )}
                {request.resumed === true && (
                    <p className="text-warning-foreground mt-1 text-xs" id={resumedId} role="note">
                        {t`This session was resumed on your computer. Neore does not know everything it read before.`}
                    </p>
                )}
                {allowName !== undefined && (
                    <p className="text-muted-foreground mt-1 text-xs">
                        {request.plan === undefined
                            ? t`Allowing it means, in the agent's words: ${allowName}`
                            : t`Starting it means, in the agent's words: ${allowName}`}
                    </p>
                )}
                {isBypassOnly && (
                    <p className="text-warning-foreground mt-1 text-xs" role="note">
                        {t`This agent offers no safe way to accept the plan once. You can only decline it.`}
                    </p>
                )}
                {field === undefined ? (
                    <div className="mt-2 flex flex-wrap gap-2">
                        <RequestButton answer="refuse" disabled={busy} onClick={() => onAnswer(declineAnswer)} size="sm" type="button" variant="outline">
                            {t`Decline`}
                        </RequestButton>
                        {changes !== undefined && (
                            <Button
                                disabled={busy}
                                onClick={() => {
                                    focusesField.current = true;
                                    changes.onOpen();
                                }}
                                ref={askRef}
                                size="sm"
                                type="button"
                                variant="outline"
                            >
                                {t`Ask for changes`}
                            </Button>
                        )}
                        {allow !== undefined && (
                            <RequestButton
                                answer="primary"
                                aria-describedby={describedBy(hasHidden && warningId, request.resumed === true && resumedId, ...noteIds)}
                                disabled={busy}
                                onClick={() => onAnswer({ optionId: allow.optionId })}
                                size="sm"
                                type="button"
                            >
                                {allowLabel}
                            </RequestButton>
                        )}
                    </div>
                ) : (
                    <PlanChangesForm
                        busy={busy}
                        field={field}
                        formRef={focusOpened}
                        onClose={() => {
                            // Words that move to the message box take the focus with them.
                            returnsFocus.current = !(field.isDeclined || field.isGone) || field.text.trim() === "";
                            changes?.onClose();
                        }}
                        onSend={() => changes?.onSend(declineAnswer)}
                        onText={(text) => changes?.onText(text)}
                    />
                )}
            </CutBoxes>
        </li>
    );
};

export default PermissionRequestCard;
