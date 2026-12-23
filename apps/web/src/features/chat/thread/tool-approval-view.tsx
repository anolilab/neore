"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Check, Clock, ShieldAlert, ShieldCheck, X } from "lucide-react";
import type { FC, ReactNode } from "react";
import { useId } from "react";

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
    heading: string;
    input: unknown;
    isOwner: boolean;
    /** Approve and Deny only: no "Always allow" or period, for a request that is about this one call's own items. */
    onceOnly?: boolean;
    onRespond: (decision: ToolApprovalDecision) => void;
    /** The MCP server the tool comes from, when the heading does not name it. */
    server?: string | null;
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
    heading,
    input,
    isOwner,
    onceOnly = false,
    onRespond,
    server,
    submitted,
    tool,
}) => {
    const { t } = useLingui();
    const headingId = useId();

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

    return (
        <div aria-labelledby={headingId} className="surface-flat mb-4 rounded-xl p-3" role="group">
            <div className="flex items-start gap-2">
                <ShieldAlert aria-hidden="true" className="text-attention mt-0.5 size-4 shrink-0" />
                <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium" id={headingId}>
                        {heading}
                    </p>
                    {server && <p className="text-muted-foreground text-xs">{server}</p>}
                    <p className="text-muted-foreground text-xs" role="status">
                        {statusText}
                    </p>
                </div>
            </div>

            {details}

            {details === undefined && inputPreview && (
                <details className="mt-2">
                    <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-xs">{t`Show what it will send`}</summary>
                    <pre className="surface-well mt-1 max-h-48 overflow-auto rounded-lg p-2 font-mono text-xs whitespace-pre-wrap">{inputPreview}</pre>
                </details>
            )}

            {isOwner && (
                <div className="mt-3 flex flex-wrap gap-2">
                    <Button aria-label={t`Approve ${tool} once`} disabled={disabled || approveBlocked} onClick={() => onRespond("approve")} size="sm">
                        <Check aria-hidden="true" />
                        {t`Approve`}
                    </Button>
                    <Button aria-label={t`Deny ${tool}`} disabled={disabled} onClick={() => onRespond("deny")} size="sm" variant="outline">
                        <X aria-hidden="true" />
                        {t`Deny`}
                    </Button>
                    {canAlwaysAllow && !onceOnly && (
                        <Button aria-label={t`Always allow ${tool}`} disabled={disabled} onClick={() => onRespond("always")} size="sm" variant="ghost">
                            <ShieldCheck aria-hidden="true" />
                            {t`Always allow`}
                        </Button>
                    )}
                    {canAllowForAPeriod && !onceOnly && (
                        <>
                            <Button disabled={disabled} onClick={() => onRespond("hour")} size="sm" variant="ghost">
                                <Clock aria-hidden="true" />
                                {t`Allow for 1 hour`}
                                {/* The name starts with the visible text and ends with the tool, which the card names above. */}
                                <span className="sr-only">, {tool}</span>
                            </Button>
                            <Button disabled={disabled} onClick={() => onRespond("today")} size="sm" variant="ghost">
                                <Clock aria-hidden="true" />
                                {t`Allow for today`}
                                {/* The name starts with the visible text and ends with the tool, which the card names above. */}
                                <span className="sr-only">, {tool}</span>
                            </Button>
                        </>
                    )}
                </div>
            )}
        </div>
    );
};
