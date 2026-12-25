"use client";

/**
 * What the thread offers after its coding agent stopped on its account's usage limit (`acp.usage_limit_offer`): a switch to
 * another offered agent or to a cloud model, and then running the stopped prompt again. Both are the person's own clicks:
 * the target bills a different account, so nothing here switches or sends by itself. A switch is the ordinary one
 * (`chat.agent_switch.switchThreadAgent`), with its handoff. What is offered is read from the saved rows, so it survives a reload.
 */
import { useLingui } from "@lingui/react/macro";
import { enabledModelOf } from "@neore/ai/models";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { isDeviceOnline, useUnlockProof } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { lazy, Suspense, useRef, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatActions, useChatThread } from "@/features/chat/core/context/chat-context";
import type { HandoffTarget } from "@/features/chat/handoff/handoff-plan";
import { HANDOFF_FLAG, handoffTargetsOf } from "@/features/chat/handoff/handoff-plan";
import useHostSendErrorMessages from "@/features/chat/host/host-send-errors";
import useFeatureFlaggedModels from "@/hooks/use-feature-flagged-models";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

// Loaded only when the dialog opens: this sits in every message row's module graph.
const ModelPicker = lazy(async () => {
    const module = await import("@/components/model-picker/model-picker");

    return { default: module.default };
});

// The same: only for a switch that takes the chat's files to another computer.
const HandoffDialog = lazy(() => import("@/features/chat/handoff/handoff-dialog"));

type Target = { agentKey: string; folderId: string; hostId: Id<"devices">; kind: "host" } | { kind: "model"; model: string };

const OwnUsageLimitOffer: FC = () => {
    const { t } = useLingui();
    const { thread, threadId } = useChatThread();
    const crpc = useCRPC();
    const navigate = useNavigate();
    const unlockProof = useUnlockProof(threadId ?? "");
    const { sendMessage } = useChatActions();
    const { data: offer } = useQuery(
        crpc.acp.usage_limit_offer.getUsageLimitOffer.queryOptions(threadId ? { threadId: threadId as Id<"threads">, unlockProof } : skipToken),
    );
    const { data: devices } = useQuery({ ...crpc.devices.functions.listDevices.queryOptions({}), enabled: offer?.kind === "switch" });
    const switching = useMutation(useLunoraActionOptions(api.chat.agent_switch.switchThreadAgent));
    const models = useFeatureFlaggedModels();
    const hostRerun = offer?.kind === "rerun" && thread?.runner === "host";
    // Right after a switch the new agent is still starting, and a prompt sent then is refused.
    // For a switch, the folder the chat works in: another computer with the same repository can take its files.
    const carriesWork = useFeatureFlagEnabled(HANDOFF_FLAG) === true && offer?.kind === "switch" && thread?.runner === "host";
    const { data: session } = useQuery(crpc.acp.functions.getHostSession.queryOptions((hostRerun || carriesWork) && threadId ? { threadId } : skipToken));
    const sendErrors = useHostSendErrorMessages();
    const [pickingModel, setPickingModel] = useState(false);
    const [handingOff, setHandingOff] = useState<HandoffTarget | undefined>(undefined);
    const [sentId, setSentId] = useState<string | undefined>(undefined);
    const [now, setNow] = useState(() => Date.now());
    // One click id per target, so a retry after a lost answer finds the switch it made instead of making a second.
    const clickIds = useRef(new Map<string, string>());

    if (!offer || !threadId) {
        return null;
    }

    if (offer.kind === "rerun") {
        const starting = hostRerun && session?.status === "starting";
        const runAgain = async () => {
            setSentId(offer.id);

            // `offer.id` is the send's idempotency key, so two tabs send one turn. This one prompt alone: the queue is not touched.
            if (hostRerun) {
                // Loaded on the click: it brings the auth server functions, which every message row would otherwise import.
                const { sendHostMessage } = await import("@/features/chat/host/host-send");
                const result = await sendHostMessage({ draftFrom: offer.draftFrom, requestId: offer.id, text: offer.text, threadId });

                if (!result.ok) {
                    setSentId(undefined);
                    showError(sendErrors[result.error]);
                }

                return;
            }

            const outcome = await sendMessage(offer.text, undefined, {
                clientMessageId: offer.id,
                draftFrom: offer.draftFrom,
                // The model the switch named, whatever the composer holds by now.
                model: thread?.activeAgent?.model,
                standalone: true,
            }).catch((error: unknown) => {
                showError(error instanceof Error ? error : t`Could not send the message. Please try again.`);

                return undefined;
            });

            // Nothing was sent: the button comes back.
            if (!outcome?.started) {
                setSentId(undefined);
            }
        };

        return (
            <div className="bg-muted mb-2 flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
                <p className="min-w-0 flex-1">{t`The stopped message has not been run on this agent.`}</p>
                <Button className="min-h-11" disabled={starting || sentId === offer.id} onClick={runAgain} type="button" variant="outline">
                    {t`Run it again`}
                </Button>
            </div>
        );
    }

    const switchTo = async (target: Target) => {
        const key = JSON.stringify(target);
        const clientId = clickIds.current.get(key) ?? crypto.randomUUID();

        clickIds.current.set(key, clientId);

        try {
            const result = await switching.mutateAsync({ clientId, target, threadId: threadId as Id<"threads">, ...(unlockProof && { unlockProof }) });

            if (result.forkedThreadId) {
                await navigate({ params: { threadId: result.forkedThreadId }, search: {}, to: "/chat/$threadId" });
            }
        } catch (error) {
            showError(error instanceof Error ? error : t`Could not switch the agent. Please try again.`);
        }
    };

    const agentName = offer.agentLabel;
    const agents = (devices ?? [])
        .filter((device) => device.updateRequired !== true && isDeviceOnline(device.lastSeenAt, now))
        .flatMap((device) =>
            (device.acpOffers ?? [])
                // The pair that just ran out draws on the same account.
                .filter((entry) => device._id !== offer.deviceId || entry.agentKey !== offer.agentKey)
                .map((entry) => {
                    return { device, entry };
                }),
        );
    const carriers = carriesWork ? handoffTargetsOf(devices ?? [], session, now).filter((target) => target.sameRepository) : [];
    const textModels = models.filter((model) => model.enabled && model.mode === "text" && enabledModelOf(model.id, { mode: "text" }) !== undefined);

    return (
        <div className="bg-muted mb-2 flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
            <p className="min-w-0 flex-1">{t`${agentName} reached its usage limit. You can continue with another agent or a cloud model; that account is billed.`}</p>
            <DropdownMenu onOpenChange={() => setNow(Date.now())}>
                <DropdownMenuTrigger
                    render={
                        <Button className="min-h-11" disabled={switching.isPending} type="button" variant="outline">
                            {t`Switch agent`}
                        </Button>
                    }
                />
                <DropdownMenuContent align="end" className="w-72">
                    {agents.map(({ device, entry }) => {
                        const { agentLabel, folderLabel } = entry;
                        const computer = device.name;
                        const carrier = carriers.find(
                            (target) => target.deviceId === device._id && target.agentKey === entry.agentKey && target.folderId === entry.folderId,
                        );

                        return (
                            <DropdownMenuItem
                                key={`${device._id}:${entry.agentKey}:${entry.folderId}`}
                                onClick={async () => {
                                    // The dialog asks about the files first, and can go on without them.
                                    if (carrier) {
                                        setHandingOff(carrier);

                                        return;
                                    }

                                    await switchTo({ agentKey: entry.agentKey, folderId: entry.folderId, hostId: device._id as Id<"devices">, kind: "host" });
                                }}
                            >
                                <span className="truncate">{t`${agentLabel} in ${folderLabel} on ${computer}`}</span>
                                {carrier && <span className="text-muted-foreground ms-auto shrink-0 text-xs">{t`Same repository`}</span>}
                            </DropdownMenuItem>
                        );
                    })}
                    <DropdownMenuItem onClick={() => setPickingModel(true)}>{t`Choose a cloud model…`}</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            {handingOff !== undefined && (
                <Suspense fallback={null}>
                    <HandoffDialog
                        initialTarget={handingOff}
                        onOpenChange={(isOpen) => {
                            if (!isOpen) {
                                setHandingOff(undefined);
                            }
                        }}
                        open
                        threadId={threadId}
                    />
                </Suspense>
            )}
            <Dialog onOpenChange={setPickingModel} open={pickingModel}>
                <DialogPopup className="w-full max-w-sm overflow-hidden p-0">
                    <DialogTitle className="sr-only">{t`Choose a cloud model…`}</DialogTitle>
                    <Suspense fallback={null}>
                        <ModelPicker
                            defaultTab="all"
                            footer={null}
                            models={textModels}
                            onSelect={async (model) => {
                                setPickingModel(false);
                                await switchTo({ kind: "model", model });
                            }}
                            singleOnly
                        />
                    </Suspense>
                </DialogPopup>
            </Dialog>
        </div>
    );
};

/** The owner alone: the switch is theirs, and a viewer of a shared chat (or a public page) is asked nothing. */
const UsageLimitOffer: FC = () => {
    const { thread } = useChatThread();
    const { data: sessionData } = useAuthSession();

    return thread?.userId && thread.userId === sessionData?.user?.id ? <OwnUsageLimitOffer /> : null;
};

export default UsageLimitOffer;
