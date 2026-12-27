import { Trans, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { WarningIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { FC, MouseEvent } from "react";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";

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

/**
 * Stops the reply that ran when the computer reported, never one that began since. Once a button was offered it stays
 * where it was when that reply is over, so the keyboard does not lose its place.
 */
const StopAgent: FC<{ describedBy: string; streamId: string | undefined; threadId: string }> = ({ describedBy, streamId, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const [pressed, setPressed] = useState<string>();
    // The last reply there was to stop: set during render, so the button is never gone for a frame.
    const [offered, setOffered] = useState(streamId);
    const alreadyEnded = t`That reply had already ended, so nothing was stopped.`;
    // Said by the mutation's own callbacks, which run even when this button is gone by the time the answer arrives.
    const cancel = useMutation(
        crpc.acp.remote.cancelHostTurn.mutationOptions({
            onError: () => {
                toast.error(t`Could not stop the reply. Try again in a moment.`);
            },
            onSuccess: ({ cancelled, delivered }) => {
                if (!cancelled) {
                    toast.error(alreadyEnded);
                } else if (delivered === false) {
                    toast.error(
                        t`The reply stopped, but the stop did not reach the computer, so the agent may still be running. Send next once it has stopped.`,
                    );
                }
            },
        }),
    );

    if (streamId !== undefined && streamId !== offered) {
        setOffered(streamId);
    }

    if (offered === undefined) {
        return null;
    }

    const isInactive = cancel.isPending || streamId === undefined || (streamId === pressed && cancel.data?.cancelled === true);

    return (
        <Button
            aria-describedby={describedBy}
            // Not `disabled`, which would drop the keyboard's focus.
            aria-disabled={isInactive}
            className="aria-disabled:opacity-50"
            onClick={() => {
                // Not while its own stop is on the way: the reply's end can be read before the stop is answered.
                if (streamId === undefined && !cancel.isPending) {
                    toast.error(alreadyEnded);
                }

                if (isInactive) {
                    return;
                }

                setPressed(streamId);
                cancel.mutate({ streamId: streamId as Id<"persistentStreams">, threadId: threadId as Id<"threads"> });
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
 * names the coding agent that uses the most, when the computer says which, with a button to stop its reply while one
 * runs. `restorable` adds the way back (the Devices page, not the composer).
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

    const raised = device === undefined ? [] : currentLoadWarnings(device, now);
    const shown = raised.filter((warning) => device !== undefined && !hidden.has(hiddenLoadKey(device._id, warning)));

    const text: Record<LoadWarning, string> = {
        highCpu: t`The processor on this computer has been very busy for a while. Agent runs may be slow.`,
        lowDisk: t`This computer is low on disk space. Agent runs may fail when they write files.`,
        lowMemory: t`This computer is low on memory. Agent runs may be slow or stop.`,
    };

    return (
        <>
            {/*
              Mounted before there is anything to say, so that a warning is announced, and holding the general
              sentences alone: the agent's numbers change with every report.
            */}
            <div aria-atomic="true" aria-live="polite" className="sr-only">
                {shown.map((warning) => (
                    <p key={warning}>{text[warning]}</p>
                ))}
            </div>
            {device !== undefined && (shown.length > 0 || (restorable && raised.length > 0)) && (
                <div className="space-y-1">
                    {shown.map((warning) => {
                        const id = `${baseId}-${warning}`;
                        const agent = warning === "lowDisk" ? undefined : device.load?.[`${warning}Agent`];
                        const describedBy = agent === undefined ? id : `${id} ${id}-agent`;

                        return (
                            <div className="flex items-center gap-2 text-sm" key={warning}>
                                <WarningIcon aria-hidden="true" className="size-4 shrink-0" />
                                <p className="min-w-0 flex-1">
                                    <span id={id}>{text[warning]}</span>
                                    {warning !== "lowDisk" && agent !== undefined && (
                                        <>
                                            {" "}
                                            <span id={`${id}-agent`}>
                                                <AgentSentence agent={agent} warning={warning} />
                                            </span>
                                        </>
                                    )}
                                </p>
                                {agent !== undefined && (
                                    <StopAgent describedBy={describedBy} key={agent.threadId} streamId={agent.streamId} threadId={agent.threadId} />
                                )}
                                <Button aria-describedby={describedBy} onClick={() => hideLoadWarning(device._id, warning)} size="sm" variant="ghost">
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
            )}
        </>
    );
};

export default DeviceLoadWarnings;
