import { Trans, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { WarningIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { FC, MouseEvent } from "react";
import { useEffect, useId, useState } from "react";

import { useOpenChatLinkProps } from "@/features/chat/split/use-open-chat-link-props";
import { useModalState } from "@/features/layout/hooks/use-ui-state";
import { useCRPC } from "@/lib/lunora/crpc";

import type { DeviceLoad, LoadAgent, LoadWarning } from "../lib/load-warnings";
import { currentLoadWarnings, hiddenLoadKey, hideLoadWarning, showHiddenLoadWarnings, useHiddenLoadWarnings } from "../lib/load-warnings";

/** How often the age of a report is judged again: a computer that goes offline sends nothing that would redraw this. */
const CLOCK_MS = 15_000;

/** `6.2 GB` from MiB, `62%` from a percentage, both in the reader's number format. */
const formatAmount = (warning: "highCpu" | "lowMemory", amount: number, locale: string): string => {
    if (warning === "highCpu") {
        return new Intl.NumberFormat(locale, { style: "percent" }).format(amount / 100);
    }

    const [value, unit] = amount < 1024 ? [amount, "megabyte"] : [amount / 1024, "gigabyte"];

    return new Intl.NumberFormat(locale, { maximumFractionDigits: 1, style: "unit", unit }).format(value);
};

/** Who uses the most, as a sentence with a link to the chat. */
const AgentSentence: FC<{ agent: LoadAgent; warning: "highCpu" | "lowMemory" }> = ({ agent, warning }) => {
    const { i18n, t } = useLingui();
    // The Devices tab is in the settings dialog, which would otherwise stay over the chat when the gear opened it.
    const { close: closeSettings } = useModalState("settings");
    const chatLinkProps = useOpenChatLinkProps();
    const { agentName, threadId } = agent;
    const chat = agent.isLocked ? t`Locked chat` : agent.title || t`Untitled chat`;
    const amount = formatAmount(warning, agent.amount, i18n.locale);
    const opening = chatLinkProps(threadId);
    const open = (event: MouseEvent) => {
        closeSettings();
        opening.onClick(event);
    };

    return warning === "highCpu" ? (
        <Trans>
            {agentName} in “
            <Link className="underline underline-offset-2" onAuxClick={opening.onAuxClick} onClick={open} params={{ threadId }} to="/chat/$threadId">
                {chat}
            </Link>
            ” uses {amount} of the processor.
        </Trans>
    ) : (
        <Trans>
            {agentName} in “
            <Link className="underline underline-offset-2" onAuxClick={opening.onAuxClick} onClick={open} params={{ threadId }} to="/chat/$threadId">
                {chat}
            </Link>
            ” uses {amount} of memory.
        </Trans>
    );
};

/** Stops the running reply of the chat, as the Stop in that chat does. */
const StopAgent: FC<{ describedBy: string; reportedAt: number | undefined; threadId: string }> = ({ describedBy, reportedAt, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const cancel = useMutation(crpc.acp.remote.cancelHostTurn.mutationOptions());
    // The report that was on screen at the press: until the computer sends the next one there is nothing more to stop.
    const [askedAbout, setAskedAbout] = useState<number>();
    const stopped = cancel.data?.cancelled === true && askedAbout === reportedAt;

    return (
        <Button
            aria-describedby={describedBy}
            disabled={cancel.isPending || stopped}
            onClick={() => {
                setAskedAbout(reportedAt);
                cancel.mutate({ threadId: threadId as Id<"threads"> });
            }}
            size="sm"
            variant="outline"
        >
            {t`Stop`}
        </Button>
    );
};

/**
 * The warnings a paired computer raises about itself, each with a button to hide it. A memory or processor warning
 * names the coding agent that uses the most, when the computer says which, with a button to stop it. `restorable` adds
 * the way back (the Devices page, not the composer).
 */
const DeviceLoadWarnings: FC<{ device: { _id: string; lastSeenAt?: number; load?: DeviceLoad } | undefined; restorable?: boolean }> = ({
    device,
    restorable = false,
}) => {
    const { t } = useLingui();
    const baseId = useId();
    const hidden = useHiddenLoadWarnings();
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);

        return () => clearInterval(timer);
    }, []);

    if (device === undefined) {
        return null;
    }

    const raised = currentLoadWarnings(device, now);
    const shown = raised.filter((warning) => !hidden.has(hiddenLoadKey(device._id, warning)));

    if (raised.length === 0 || (shown.length === 0 && !restorable)) {
        return null;
    }

    const text: Record<LoadWarning, string> = {
        highCpu: t`The processor on this computer has been very busy for a while. Agent runs may be slow.`,
        lowDisk: t`This computer is low on disk space. Agent runs may fail when they write files.`,
        lowMemory: t`This computer is low on memory. Agent runs may be slow or stop.`,
    };

    return (
        <div className="space-y-1" role="status">
            {shown.map((warning) => {
                const id = `${baseId}-${warning}`;
                const agent = warning === "lowDisk" ? undefined : device.load?.[`${warning}Agent`];

                return (
                    <div className="flex items-center gap-2 text-sm" key={warning}>
                        <WarningIcon aria-hidden="true" className="size-4 shrink-0" />
                        <p className="min-w-0 flex-1" id={id}>
                            {text[warning]}
                            {warning !== "lowDisk" && agent !== undefined && (
                                <>
                                    {" "}
                                    <AgentSentence agent={agent} warning={warning} />
                                </>
                            )}
                        </p>
                        {agent !== undefined && (
                            <StopAgent describedBy={id} key={agent.threadId} reportedAt={device.load?.reportedAt} threadId={agent.threadId} />
                        )}
                        <Button aria-describedby={id} onClick={() => hideLoadWarning(device._id, warning)} size="sm" variant="ghost">
                            {t`Hide`}
                        </Button>
                    </div>
                );
            })}
            {restorable && shown.length < raised.length && (
                <Button onClick={() => showHiddenLoadWarnings(device._id)} size="sm" variant="link">
                    {t`Show hidden warnings`}
                </Button>
            )}
        </div>
    );
};

export default DeviceLoadWarnings;
