"use client";

import { useLingui } from "@lingui/react/macro";
import { inputHidesText as readInputHidesText, markPrintedInput } from "@neore/ai/utils/unseen-text";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { CheckIcon, ClockIcon, ShieldCheckIcon, ShieldWarningIcon, XIcon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";
import { useId, useMemo } from "react";

import { CutBoxes, describedBy, RequestTextBox, useCutBoxes } from "../requests/request-box";
import { RequestButton } from "../requests/request-control";
import { spelled, UnseenPieces, UnseenText, UnseenWarning, wordsHideText } from "../requests/unseen-text";

export type ToolApprovalDecision = "always" | "approve" | "deny" | "hour" | "today";

export interface ToolApprovalViewProps {
    /** Approve is held back (Deny stays) while the card cannot yet show in full what the person would approve. */
    approveBlocked?: boolean;
    /** "Allow for 1 hour" / "for today": not for a device tool (approved again on the device), nor a sub-agent's request (refused). */
    canAllowForAPeriod: boolean;
    /** False for a tool that is never allowed for good (it sends or pays): no "Always allow". */
    canAlwaysAllow?: boolean;
    /** Shown in place of the raw input, when the request is better read as a list (the memories `forget` deletes). */
    details?: ReactNode;
    /** No answer can be given: one was sent, or the request is not complete yet. */
    disabled: boolean;
    /** Text of the request that this card does not draw (an input shown cut) holds a hidden character that nothing explains: the warning stands. */
    hasHiddenText?: boolean;
    heading: string;
    input: unknown;
    /** The server's verdict on whether the arguments hide text, judged on their strings. Used instead of reading `input` here, which may be their printed JSON text. */
    inputHidesText?: boolean;
    /** Shows the arguments open: where the card is the only place the person reads them before answering. */
    inputOpen?: boolean;
    isOwner: boolean;
    /** Approve and Deny only: no "Always allow" or period, for a request that is about this one call's own items. */
    onceOnly?: boolean;
    onRespond: (decision: ToolApprovalDecision) => void;
    /** Draws the card around its content, for a request that is answered from the tray (`requests/request-card.tsx`). Absent: a plain card. */
    renderCard?: (content: ReactNode, headingId: string) => ReactNode;
    /** The name the run gave the tool (`device_<tag>__fs_write`, `mcp_<server>__<tool>`), which tells a file write from words; `tool` may be only the server's own name for it. */
    runtimeTool?: string;
    /** The MCP server the tool comes from, when the heading does not name it. */
    server?: string | null;
    /** `large` where the card stands on a public page: text to read, and buttons a finger can hit. */
    size?: "default" | "large";
    /** The answer that was given, or `null` while the request waits. */
    submitted: ToolApprovalDecision | null;
    tool: string;
}

/** The approval card's look, without the request behind it: `ToolApprovalCard` sends the answer, the landing page only shows one. */
export const ToolApprovalView: FC<ToolApprovalViewProps> = ({
    approveBlocked = false,
    canAllowForAPeriod,
    canAlwaysAllow = true,
    details,
    disabled,
    hasHiddenText = false,
    heading,
    input,
    inputHidesText,
    inputOpen = false,
    isOwner,
    onceOnly = false,
    onRespond,
    renderCard,
    runtimeTool,
    server,
    size = "default",
    submitted,
    tool: toolAsNamed,
}) => {
    const { t } = useLingui();
    const headingId = useId();
    const isLarge = size === "large";
    const buttonSize = isLarge ? "xl" : "sm";
    // The small buttons are a finger high on a touch screen: a mistaken tap here runs a tool.
    const touchSize = isLarge ? undefined : "[@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3";
    const quiet = cn("text-muted-foreground", isLarge ? "text-base" : "text-xs");

    let statusText = isOwner ? t`Waiting for your approval` : t`Waiting for the owner to approve`;

    if (submitted === "deny") {
        statusText = t`Denied — continuing without it`;
    } else if (submitted) {
        statusText = t`Approved — running tool`;
    }

    let inputPreview = "";

    if (typeof input === "string") {
        inputPreview = input;
    } else if (input !== undefined) {
        inputPreview = JSON.stringify(input, null, 2);
    }

    // What the tool will be given, with every character nobody would see spelled out where it stands. The card says so once, the Approve
    // button carries that line as its description, and "Always allow" and the periods are not offered for a request read this way.
    const doesInputHide = useMemo(() => inputHidesText ?? readInputHidesText(input, runtimeTool), [input, inputHidesText, runtimeTool]);
    const hasHidden = hasHiddenText || doesInputHide || wordsHideText([heading, server, toolAsNamed]);
    const warningId = `${headingId}-hidden`;
    const { noteIds, report } = useCutBoxes();
    const allowDescription = describedBy(hasHidden && warningId, ...noteIds);
    const mayRemember = !hasHidden;
    const tool = spelled(toolAsNamed, "prose");
    const { pieces } = useMemo(
        () => markPrintedInput(inputPreview, { hidesText: doesInputHide, toolName: runtimeTool }),
        [doesInputHide, inputPreview, runtimeTool],
    );

    const content = (
        <CutBoxes report={report}>
            <div className="flex items-start gap-2">
                <ShieldWarningIcon aria-hidden="true" className={cn("text-attention mt-0.5 shrink-0", isLarge ? "size-6" : "size-4")} />
                <div className="min-w-0 flex-1">
                    <p className={cn("font-medium", isLarge ? "text-lg" : "text-sm")} id={headingId}>
                        <UnseenText kind="prose" text={heading} />
                    </p>
                    {server && (
                        <p className={quiet}>
                            <UnseenText kind="prose" text={server} />
                        </p>
                    )}
                    <p className={quiet} role="status">
                        {statusText}
                    </p>
                </div>
            </div>
            {isOwner && hasHidden && <UnseenWarning id={warningId} />}

            {details}

            {details === undefined && inputPreview && (
                // Open for the person who answers a request: what a key press approves is on screen before it is pressed.
                <details className="mt-2" open={inputOpen || (isOwner && renderCard !== undefined)}>
                    <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-xs">{t`Show what it will send`}</summary>
                    {/* Long arguments scroll: the keyboard reaches them, and the region is named by its card's heading. */}
                    <RequestTextBox aria-labelledby={headingId} className="surface-well max-h-48" text={inputPreview}>
                        <UnseenPieces pieces={pieces} />
                    </RequestTextBox>
                </details>
            )}

            {isOwner && (
                <div className="mt-3 flex flex-wrap gap-2">
                    <RequestButton
                        answer="primary"
                        aria-describedby={allowDescription}
                        aria-label={t`Approve ${tool} once`}
                        className={touchSize}
                        disabled={disabled || approveBlocked}
                        onClick={() => onRespond("approve")}
                        size={buttonSize}
                    >
                        <CheckIcon aria-hidden="true" />
                        {t`Approve`}
                    </RequestButton>
                    <RequestButton
                        answer="refuse"
                        aria-label={t`Deny ${tool}`}
                        className={touchSize}
                        disabled={disabled}
                        onClick={() => onRespond("deny")}
                        size={buttonSize}
                        variant="outline"
                    >
                        <XIcon aria-hidden="true" />
                        {t`Deny`}
                    </RequestButton>
                    {canAlwaysAllow && !onceOnly && mayRemember && (
                        <Button
                            aria-describedby={allowDescription}
                            aria-label={t`Always allow ${tool}`}
                            className={touchSize}
                            disabled={disabled}
                            onClick={() => onRespond("always")}
                            size={buttonSize}
                            variant="ghost"
                        >
                            <ShieldCheckIcon aria-hidden="true" />
                            {t`Always allow`}
                        </Button>
                    )}
                    {canAllowForAPeriod && !onceOnly && mayRemember && (
                        <>
                            <Button
                                aria-describedby={allowDescription}
                                className={touchSize}
                                disabled={disabled}
                                onClick={() => onRespond("hour")}
                                size={buttonSize}
                                variant="ghost"
                            >
                                <ClockIcon aria-hidden="true" />
                                {t`Allow for 1 hour`}
                                {/* The name starts with the visible text and ends with the tool, which the card names above. */}
                                <span className="sr-only">, {tool}</span>
                            </Button>
                            <Button
                                aria-describedby={allowDescription}
                                className={touchSize}
                                disabled={disabled}
                                onClick={() => onRespond("today")}
                                size={buttonSize}
                                variant="ghost"
                            >
                                <ClockIcon aria-hidden="true" />
                                {t`Allow for today`}
                                {/* The name starts with the visible text and ends with the tool, which the card names above. */}
                                <span className="sr-only">, {tool}</span>
                            </Button>
                        </>
                    )}
                </div>
            )}
        </CutBoxes>
    );

    return renderCard === undefined ? (
        <div aria-labelledby={headingId} className={cn("surface-flat rounded-xl", isLarge ? "p-5 sm:p-6" : "mb-4 p-3")} role="group">
            {content}
        </div>
    ) : (
        renderCard(content, headingId)
    );
};
