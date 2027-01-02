"use client";

/**
 * What the thread offers after its coding agent stopped on its account's usage limit (`acp.usage_limit_offer`): a switch to
 * another offered agent or to a cloud model, and then running the stopped prompt again. Both are the person's own clicks:
 * the target bills a different account, so nothing here switches by itself. The one thing sent later is what the person asks
 * for with "Continue when the limit resets": the same prompt, to the same agent, once (`acp.usage_limit_continue`). A switch
 * is the ordinary one (`chat.agent_switch.switchThreadAgent`), with its handoff. What is offered is read from the saved rows,
 * so it survives a reload.
 */
import { useLingui } from "@lingui/react/macro";
import { enabledModelOf } from "@neore/ai/models";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { DraftFrom } from "@neore/backend/not-typed-text";
import { isDeviceOnline, useUnlockProof } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatActions, useChatThread } from "@/features/chat/core/context/chat-context";
import type { HandoffTarget } from "@/features/chat/handoff/handoff-plan";
import { HANDOFF_FLAG, handoffTargetsOf } from "@/features/chat/handoff/handoff-plan";
import useHostSendErrorMessages from "@/features/chat/host/host-send-errors";
import { switchRefusalText } from "@/features/chat/host/switch-refusal";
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

/** The longest wait one timer takes: a reset further off is looked at again then. */
const MAX_TIMER_MS = 2_147_483_647;

/** The button that takes the focus after a press, by what it does next: marked with `data-press`. */
const PRESS_SELECTORS = { cancel: '[data-press="cancel"]', continue: '[data-press="continue"]' };

/** Why the chat does not continue by itself: the backend keeps a fixed word, worded here. `isPending`: the wish still stands. */
const ContinueFailedNote: FC<{ isPending: boolean; reason: string }> = ({ isPending, reason }) => {
    const { t } = useLingui();

    switch (reason) {
        case "archived": {
            return isPending
                ? t`This chat will not continue by itself while it is archived.`
                : t`This chat will not continue by itself: the chat was archived.`;
        }
        case "locked": {
            return isPending ? t`This chat will not continue by itself while it is locked.` : t`This chat will not continue by itself: the chat was locked.`;
        }
        case "offline": {
            return t`This chat will not continue by itself: the computer was not reachable.`;
        }
        case "paused": {
            return t`This chat will not continue by itself: it was paused.`;
        }
        case "session_ended": {
            return t`This chat will not continue by itself: the agent's session has ended.`;
        }
        case "turn_running": {
            return t`This chat will not continue by itself: the agent was already working.`;
        }
        default: {
            return t`This chat will not continue by itself.`;
        }
    }
};

const OwnUsageLimitOffer: FC = () => {
    const { i18n, t } = useLingui();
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
    const continuing = useMutation(crpc.acp.usage_limit_continue.continueAtReset.mutationOptions());
    const cancelling = useMutation(crpc.acp.usage_limit_continue.cancelContinueAtReset.mutationOptions());
    const models = useFeatureFlaggedModels();
    const hostRerun = offer?.kind === "rerun" && thread?.runner === "host";
    // Right after a switch the new agent is still starting, and a prompt sent then is refused.
    // For a switch, the folder the chat works in: another computer with the same repository can take its files.
    const carriesWork = useFeatureFlagEnabled(HANDOFF_FLAG) === true && offer?.kind === "switch" && thread?.runner === "host";
    const offersRerun = offer?.kind === "switch" && offer.rerun !== undefined;
    const { data: session } = useQuery(
        crpc.acp.functions.getHostSession.queryOptions((hostRerun || carriesWork || offersRerun) && threadId ? { threadId } : skipToken),
    );
    const sendErrors = useHostSendErrorMessages();
    const [pickingModel, setPickingModel] = useState(false);
    const [handingOff, setHandingOff] = useState<HandoffTarget | undefined>(undefined);
    const [sentId, setSentId] = useState<string | undefined>(undefined);
    const [now, setNow] = useState(() => Date.now());
    // One click id per target, so a retry after a lost answer finds the switch it made instead of making a second.
    const clickIds = useRef(new Map<string, string>());
    // A press takes its own button away: the focus follows to the one that takes its place.
    const focusNext = useRef<"cancel" | "continue">(undefined);
    const card = useRef<HTMLDivElement>(null);
    const resetAt = offer?.kind === "switch" ? offer.resetAt : undefined;
    const expiresAt = offer?.kind === "switch" && offer.autoContinue?.state === "waiting" ? offer.autoContinue.expiresAt : undefined;
    // What changes with time alone: the reset passing, and after it a wish whose job never came.
    const wakeAt = resetAt !== undefined && resetAt > now ? resetAt : expiresAt;

    useEffect(() => {
        if (wakeAt === undefined || wakeAt <= now) {
            return undefined;
        }

        const timer = setTimeout(() => setNow(Date.now()), Math.min(wakeAt - Date.now(), MAX_TIMER_MS));

        return () => clearTimeout(timer);
    }, [now, wakeAt]);

    // After every render, not from a ref on the button: the one to take the focus may have been on screen already.
    useEffect(() => {
        const next = focusNext.current;

        if (next === undefined) {
            return;
        }

        const active = document.activeElement;

        // The person has gone elsewhere since the press: taking the focus back would send their keys to a button.
        if (active && active !== document.body && !card.current?.contains(active)) {
            focusNext.current = undefined;

            return;
        }

        const button = card.current?.querySelector<HTMLButtonElement>(PRESS_SELECTORS[next]);

        if (button) {
            focusNext.current = undefined;
            button.focus();
        }
    });

    if (!offer || !threadId) {
        return null;
    }

    const runAgain = async ({ draftFrom, id, text }: { draftFrom?: DraftFrom; id: string; text: string }) => {
        setSentId(id);

        // `id` is the send's idempotency key, so two tabs send one turn. This one prompt alone: the queue is not touched.
        if (thread?.runner === "host") {
            // Loaded on the click: it brings the auth server functions, which every message row would otherwise import.
            const { sendHostMessage } = await import("@/features/chat/host/host-send");
            const result = await sendHostMessage({ draftFrom, requestId: id, text, threadId });

            if (!result.ok) {
                setSentId(undefined);
                showError(sendErrors[result.error]);
            }

            return;
        }

        const outcome = await sendMessage(text, undefined, {
            clientMessageId: id,
            draftFrom,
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

    if (offer.kind === "rerun") {
        const starting = hostRerun && session?.status === "starting";

        return (
            <div className="bg-muted mb-2 flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
                <p className="min-w-0 flex-1">{t`The stopped message has not been run on this agent.`}</p>
                <Button className="min-h-11" disabled={starting || sentId === offer.id} onClick={() => runAgain(offer)} type="button" variant="outline">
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
            showError(switchRefusalText(error, i18n) ?? (error instanceof Error ? error : t`Could not switch the agent. Please try again.`));
        }
    };

    const agentName = offer.agentLabel;
    const { autoContinue } = offer;
    // A wish whose job is past its time reads as the backend would read it on the next look.
    const lapsed = autoContinue?.state === "waiting" && now >= autoContinue.expiresAt ? { pending: true, reason: "unavailable" } : undefined;
    const failed = autoContinue?.state === "failed" ? autoContinue : lapsed;
    const isWaiting = autoContinue?.state === "waiting" && lapsed === undefined;
    // Offered only for a reset still ahead; the backend judges it again.
    const canContinue = autoContinue?.state === "available" && resetAt !== undefined && resetAt > now;
    const canCancel = isWaiting || failed?.pending === true;
    // Once nothing more is offered: the reset has passed with no wish, or the wish will not send. One that is only held up waits for the
    // reset too, since a send before it would meet the same limit.
    const isDue = resetAt !== undefined && resetAt <= now;
    const isOver = failed !== undefined && (failed.pending !== true || isDue);
    const rerun = isOver || (autoContinue?.state === "available" && !canContinue) ? offer.rerun : undefined;
    const continueTime = autoContinue?.state === "waiting" ? i18n.date(new Date(autoContinue.at), { dateStyle: "medium", timeStyle: "short" }) : "";
    const press = (mutation: typeof continuing, next: "cancel" | "continue") => {
        focusNext.current = next;
        mutation.mutate(
            { threadId: threadId as Id<"threads"> },
            {
                onError: () => {
                    focusNext.current = undefined;
                    showError(t`That did not work. Please try again.`);
                },
            },
        );
    };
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
        <div className="bg-muted mb-2 flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm" ref={card}>
            <p className="min-w-0 flex-1">{t`${agentName} reached its usage limit. If you switch to another agent or a cloud model, that account is billed.`}</p>
            <DropdownMenu onOpenChange={() => setNow(Date.now())}>
                <DropdownMenuTrigger
                    render={
                        <Button
                            className="min-h-11"
                            // Takes the focus after a cancel that leaves nothing else to press.
                            data-press={canContinue || canCancel || rerun ? undefined : "continue"}
                            disabled={switching.isPending}
                            type="button"
                            variant="outline"
                        >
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
            {canContinue && (
                <Button
                    className="min-h-11"
                    data-press="continue"
                    disabled={continuing.isPending}
                    onClick={() => press(continuing, "cancel")}
                    type="button"
                    variant="outline"
                >
                    {t`Continue when the limit resets`}
                </Button>
            )}
            {/* Mounted before it says anything, so what it comes to say is announced. */}
            <p className={isWaiting || failed ? "min-w-0 basis-full" : "sr-only"} role="status">
                {isWaiting && t`This chat will continue by itself at ${continueTime}.`}
                {failed && <ContinueFailedNote isPending={failed.pending === true} reason={failed.reason} />}
            </p>
            {canCancel && (
                <Button
                    className="min-h-11"
                    data-press="cancel"
                    disabled={cancelling.isPending}
                    onClick={() => press(cancelling, "continue")}
                    type="button"
                    variant="ghost"
                >
                    {t`Cancel`}
                </Button>
            )}
            {rerun && (
                <Button
                    className="min-h-11"
                    data-press={canCancel ? undefined : "continue"}
                    disabled={sentId === rerun.id || session?.status === "starting"}
                    onClick={() => runAgain(rerun)}
                    type="button"
                    variant="outline"
                >
                    {t`Run it again`}
                </Button>
            )}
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
