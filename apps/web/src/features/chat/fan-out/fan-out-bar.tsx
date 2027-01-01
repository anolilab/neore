"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { StatusMessage } from "@neore/ui/components/status-message";
import { MonitorIcon, XIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { lazy, Suspense } from "react";

import type { FanOutPick } from "./fan-out-store";
import { dropFanOut, fanOutName, useFanOutStore } from "./fan-out-store";

const FanOutDialog = lazy(() => import("./fan-out-dialog"));

/** What stands above the message box while the message goes to several agents: which ones and where, a way to change that and one out of it, and which agent starts now. */
const FanOutBar: FC<{ onClosed: () => void; pick: FanOutPick | undefined; projectId: string | undefined }> = ({ onClosed, pick, projectId }) => {
    const { i18n, t } = useLingui();
    const active = useFanOutStore((state) => state.active);
    const isPicking = useFanOutStore((state) => state.isPicking);
    const names = new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(pick?.agents.map((agent) => fanOutName(agent)) ?? []);

    return (
        <>
            {pick !== undefined && (
                <div
                    aria-label={t`Agents this message goes to`}
                    className="mx-2 mt-2 flex items-start gap-2 rounded-lg border px-3 py-1.5 text-xs"
                    role="group"
                >
                    <MonitorIcon aria-hidden="true" className="text-muted-foreground mt-1.5 size-4 shrink-0" />
                    <p className="min-w-0 flex-1 py-1.5 break-words">{t`Goes to ${names}, each in a worktree of its own of ${pick.folderLabel} on ${pick.deviceName}.`}</p>
                    <Button
                        className="pointer-coarse:min-h-11"
                        disabled={active !== undefined}
                        onClick={() => useFanOutStore.setState({ isPicking: true })}
                        size="sm"
                        variant="ghost"
                    >
                        {t`Change agents`}
                    </Button>
                    <Button
                        aria-label={t`Send to the cloud instead`}
                        className="pointer-coarse:size-11"
                        disabled={active !== undefined}
                        onClick={() => {
                            dropFanOut();
                            onClosed();
                        }}
                        size="icon-sm"
                        variant="ghost"
                    >
                        <XIcon aria-hidden="true" />
                    </Button>
                </div>
            )}
            <StatusMessage className="text-muted-foreground mx-5 text-xs">
                {active !== undefined && t`Starting ${active.agentLabel}, ${active.at} of ${active.of}…`}
            </StatusMessage>
            {isPicking && (
                <Suspense fallback={null}>
                    <FanOutDialog
                        onClose={() => {
                            useFanOutStore.setState({ isPicking: false });
                            onClosed();
                        }}
                        projectId={projectId}
                    />
                </Suspense>
            )}
        </>
    );
};

export default FanOutBar;
