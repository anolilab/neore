import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { isDeviceOnline } from "@neore/client-runtime";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import formatTimeAgo from "@neore/ui/utils/relative-time";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { startRefusalText } from "@/features/chat/host/start-refusal";
import { useModalState } from "@/features/layout/hooks/use-ui-state";
import SetupChecklist from "@/features/onboarding/components/setup-checklist";
import { CodingAgentSwitch } from "@/features/settings/components/chat/coding-agent-switch";
import { scrollToAnchorWhenRendered } from "@/features/settings/lib/settings-link";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";
import type { NativeDevicePlatform, NativeDeviceStatus, NativeHostReconnect, NativeHostSpec } from "@/lib/native/bridge";
import {
    connectNativeHost,
    disconnectNativeHost,
    getNativeDeviceStatus,
    onNativeDeviceChanged,
    openNativeDeviceSettings,
    pairNativeDevice,
    pairNativeHost,
    probeNativeHost,
} from "@/lib/native/device-bridge";

import { buildDeviceDiagnostics, routeOf } from "../lib/device-diagnostics";
import { DEVICE_PAIRED_EVENT } from "../lib/device-events";
import { groupSignInSteps } from "../lib/group-device-calls";
import type { DeviceLoad } from "../lib/load-warnings";
import type { AddDeviceKind } from "./add-device-menu";
import AddDeviceMenu from "./add-device-menu";
import AgentSignIn from "./agent-sign-in";
import DeviceKeyStarts from "./device-key-starts";
import DeviceLoadWarnings from "./device-load-warnings";
import DeviceScope from "./device-scope";
import DeviceUnattended from "./device-unattended";

interface DeviceView {
    _id: string;
    /** The (agent, folder) pairs the user approved on the computer; each can be started from here. */
    acpOffers?: { agentKey: string; agentLabel: string; folderId: string; folderLabel: string; unattended?: boolean }[];
    /** The desktop app version the computer last reported; unset when it never did. */
    appVersion?: string;
    createdAt: number;
    /** Whether the person's API keys may start agents on it. */
    keyStarts?: boolean;
    lastSeenAt?: number;
    /** The load warnings of the computer's latest heartbeat. */
    load?: DeviceLoad;
    name: string;
    platform: NativeDevicePlatform;
    /** Unset: offered in any chat. A list: only threads of these projects (empty: nowhere). */
    projectIds?: string[];
    /** How long the computer's latest heartbeat took to come back, in ms; unset when it sent none. */
    relayRttMs?: number;
    /** The projects of `projectIds` with their titles. */
    scopeProjects?: { _id: string; title: string }[];
    toolNames: string[];
    /** `ssh`: a server this desktop reaches over SSH and speaks for. */
    transport?: "extension" | "headless" | "ssh";
    /** The computer reported a protocol older than the backend serves: it gets no calls until it is updated. */
    updateRequired?: boolean;
    viaDeviceId?: string;
}

/** Re-render once a minute so "online" follows the heartbeat without a refetch. */
const useNow = (): number => {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 60_000);

        return () => clearInterval(timer);
    }, []);

    return now;
};

/** The id of the update notice of a row, which the disabled Start buttons point at as their reason. */
const updateNoticeId = (deviceId: string): string => `device-update-${deviceId}`;

/** The class of the project picker, as the host options' selects. */
const SELECT_CLASS = "border-input bg-background h-9 max-w-full min-w-0 rounded-md border px-2 py-1 text-sm disabled:opacity-60";

/**
 * Starts a coding agent on the computer, for a pair the user approved in the desktop app's own window. Only a pair
 * the computer offered is listed, and the computer checks again before it starts anything. A computer limited to some
 * projects starts agents only in one of them, so the person picks which first (the only one is picked for them); the
 * backend checks the choice again, both that they may use the project and that the computer is allowed in it.
 */
export const StartAgents: FC<{ device: DeviceView; online: boolean }> = ({ device, online }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const navigate = useNavigate();
    const { close: closeSettings } = useModalState("settings");
    const baseId = useId();
    const start = useMutation(crpc.acp.remote.startHostSession.mutationOptions());
    const offers = device.acpOffers ?? [];
    const scope = device.projectIds;
    const [picked, setPicked] = useState<string>("");

    if (offers.length === 0) {
        return null;
    }

    const outdated = device.updateRequired === true;
    // The computer's projects come with the device row, so one past the first page of the person's projects is offered too.
    const allowed = scope === undefined ? [] : (device.scopeProjects ?? []);
    // The only allowed project is the one; of several, the person's pick while it is still allowed.
    const projectId = allowed.length === 1 ? allowed[0]?._id : allowed.find((project) => project._id === picked)?._id;
    const needsProject = scope !== undefined && projectId === undefined;
    const onlyProject = allowed.length === 1 ? (allowed[0]?.title ?? "") : "";
    const hintId = `${baseId}-project-hint`;

    let hint: string | null = null;

    if (scope !== undefined && allowed.length === 0) {
        hint = t`This computer may only be used in some projects, and none of them is available to you. Change where it is offered below.`;
    } else if (needsProject) {
        hint = t`This computer may only be used in some projects. Choose the project to start the agent in.`;
    }

    const describedBy = [outdated ? updateNoticeId(device._id) : undefined, hint === null ? undefined : hintId].filter(Boolean).join(" ") || undefined;

    return (
        <div className="basis-full space-y-2">
            {allowed.length > 1 && (
                <div className="flex items-center gap-2">
                    <Label className="text-xs font-normal" htmlFor={`${baseId}-project`}>{t`Project`}</Label>
                    <select
                        className={SELECT_CLASS}
                        disabled={start.isPending}
                        id={`${baseId}-project`}
                        onChange={(event) => setPicked(event.target.value)}
                        value={projectId ?? ""}
                    >
                        <option value="">{t`Choose a project`}</option>
                        {allowed.map((project) => (
                            <option key={project._id} value={project._id}>
                                {project.title}
                            </option>
                        ))}
                    </select>
                </div>
            )}
            {allowed.length === 1 && (
                <p className="text-muted-foreground text-xs">{t`Starts in ${onlyProject}, the one project this computer may be used in.`}</p>
            )}
            {hint !== null && (
                <p className="text-muted-foreground text-xs" id={hintId}>
                    {hint}
                </p>
            )}
            <ul aria-label={t`Coding agents you can start on ${device.name}`} className="flex flex-wrap gap-2">
                {offers.map((offer) => (
                    <li key={`${offer.agentKey}:${offer.folderId}`}>
                        <Button
                            aria-describedby={describedBy}
                            disabled={!online || outdated || needsProject || start.isPending}
                            onClick={() => {
                                start.mutate(
                                    {
                                        agentKey: offer.agentKey,
                                        clientId: crypto.randomUUID(),
                                        deviceId: device._id as Id<"devices">,
                                        folderId: offer.folderId,
                                        ...(projectId !== undefined && { projectId: projectId as Id<"projects"> }),
                                    },
                                    {
                                        onError: (error) => toast.error(startRefusalText(error, i18n)),
                                        onSuccess: (result) => {
                                            if (result.threadId === undefined) {
                                                return;
                                            }

                                            // Shown in the settings modal, which would otherwise stay over the new chat.
                                            closeSettings();
                                            void navigate({ params: { threadId: result.threadId }, to: "/chat/$threadId" });
                                        },
                                    },
                                );
                            }}
                            size="sm"
                            variant="outline"
                        >
                            {t`Start ${offer.agentLabel} in ${offer.folderLabel}`}
                        </Button>
                    </li>
                ))}
            </ul>
        </div>
    );
};

/** The phrases the device core writes in its own words (`packages/device-core/src/lifecycle.rs`). */
const CONNECTION_LOST = "the connection was lost";
const GAVE_UP = / \(gave up after (\d+) attempts\)$/u;

/** The longest failure a row or a toast shows, as the device core caps its own (`lifecycle.rs`). */
const MAX_FAILURE_CHARS = 300;

/** `text` cut to {@link MAX_FAILURE_CHARS} in the middle, so its start and the advice at its end both stay. */
const cutFailure = (text: string): string => {
    const characters = [...text];

    if (characters.length <= MAX_FAILURE_CHARS) {
        return text;
    }

    const head = Math.floor((MAX_FAILURE_CHARS - 1) / 2);

    return `${characters.slice(0, head).join("")}…${characters.slice(characters.length - (MAX_FAILURE_CHARS - 1 - head)).join("")}`;
};

export const DeviceRow: FC<{
    connected?: boolean;
    device: DeviceView;
    isThisComputer: boolean;
    now: number;
    onConnectionChange: () => void;
    reconnect?: NativeHostReconnect;
    /** The name of the paired computer that holds this device, when it is an SSH server. */
    viaName?: string;
}> = ({ connected, device, isThisComputer, now, onConnectionChange, reconnect, viaName }) => {
    const { i18n, t } = useLingui();

    /** A failure as the row shows it: the device core's own phrases translated, ssh's text as it came. */
    const failureText = (message: string): string => {
        const gaveUp = GAVE_UP.exec(message);
        const base = gaveUp ? message.slice(0, gaveUp.index) : message;
        const text = base === CONNECTION_LOST ? t`The connection was lost.` : base;
        const attempts = gaveUp?.[1] ?? "";

        return gaveUp ? t`${text} (gave up after ${attempts} attempts)` : text;
    };

    // The failure of the person's latest Connect or Retry on this row; the next action replaces it.
    // `coreReason`: the core's reason when it failed, so the core moving on to a newer reason replaces it on the row.
    const [actionFailure, setActionFailure] = useState<{ coreReason: string | null; message: string } | undefined>();
    const latestAction = useRef(0);
    // The core's reason as of the latest render, read when an action fails.
    const reconnectReason = useRef<string | null>(null);

    useEffect(() => {
        reconnectReason.current = reconnect?.reason ?? null;
    }, [reconnect?.reason]);

    // A connection made since (here or elsewhere) means the earlier failure explains nothing any more.
    if (connected && actionFailure !== undefined) {
        setActionFailure(undefined);
    }

    // What the row explains, decided as it renders: the device core's reason while it keeps the server (it drops the
    // reason once the link is up or the server is let go), otherwise the latest action's failure while the server is
    // neither connected nor kept.
    let failure: string | undefined;

    if (!connected) {
        const coreReason = reconnect?.reason ?? null;

        // The person's own latest failure, until the core reports a newer reason of its own (a refused Retry leaves the
        // core's view as it was, so it would otherwise stay hidden behind the older reason).
        failure = actionFailure !== undefined && actionFailure.coreReason === coreReason ? actionFailure.message : (coreReason ?? undefined);
    }

    const errorId = `device-error-${device._id}`;
    const copyDiagnostics = (): void => {
        // Only what the row shows; its failure is reduced to a category, never copied as it came.
        const text = buildDeviceDiagnostics(
            {
                clientAgent: navigator.userAgent,
                failure,
                lastSeenAt: device.lastSeenAt,
                name: device.name,
                route: routeOf(device.transport, isThisComputer),
                viaName,
            },
            i18n,
        );
        const { clipboard }: { clipboard?: Clipboard } = navigator;
        const failed = (): void => {
            toast.error(t`Could not copy to the clipboard`);
        };

        if (!clipboard) {
            failed();

            return;
        }

        clipboard
            .writeText(text)
            .then(() => {
                toast.success(t`Diagnostics copied`);

                return undefined;
            })
            .catch(failed);
    };
    const crpc = useCRPC();
    const [name, setName] = useState(device.name);
    const [confirming, setConfirming] = useState(false);
    const rename = useMutation(crpc.devices.functions.renameDevice.mutationOptions());
    const revoke = useMutation(crpc.devices.functions.revokeDevice.mutationOptions());
    const online = isDeviceOnline(device.lastSeenAt, now);
    const nameId = `device-name-${device._id}`;
    // A server being reconnected is stopped by "Disconnect"; one that gave up is tried again by "Retry" or let go by "Dismiss".
    const stoppable = connected || reconnect?.phase === "waiting" || reconnect?.phase === "connecting";
    let buttonLabel = t`Connect`;

    if (stoppable) {
        buttonLabel = t`Disconnect`;
    } else if (reconnect?.phase === "gaveUp") {
        buttonLabel = t`Retry`;
    }

    const connection = (action: () => Promise<unknown>) => {
        latestAction.current += 1;

        const mine = latestAction.current;
        // The core's reason as the action starts: a newer one the core reports meanwhile replaces this action's failure.
        const coreReasonAtStart = reconnectReason.current;

        setActionFailure(undefined);

        void (async () => {
            try {
                await action();
            } catch (error) {
                const message = cutFailure(error instanceof Error ? error.message : t`Could not connect to the server.`);

                if (mine === latestAction.current) {
                    setActionFailure({ coreReason: coreReasonAtStart, message });
                }

                toast.error(failureText(message));
            } finally {
                onConnectionChange();
            }
        })();
    };

    const unattended = (device.acpOffers ?? []).filter((offer) => offer.unattended === true);

    return (
        <li className="border-border/50 @container/device-row flex flex-col gap-3 py-3 not-first:border-t">
            {/* The row decides from its own width: the actions drop under the name and the tool list until there is room beside them. */}
            <div className="flex flex-col gap-3 @3xl/device-row:grid @3xl/device-row:grid-cols-[minmax(0,1fr)_auto] @3xl/device-row:items-center @3xl/device-row:gap-8">
                <div className="min-w-0 space-y-1">
                    <Label className="sr-only" htmlFor={nameId}>{t`Device name`}</Label>
                    <Input
                        className="max-w-xs"
                        id={nameId}
                        maxLength={80}
                        onBlur={() => {
                            const next = name.trim();

                            if (next && next !== device.name) {
                                rename.mutate(
                                    { deviceId: device._id as Id<"devices">, name: next },
                                    { onError: () => toast.error(t`Could not rename the device.`) },
                                );
                            }
                        }}
                        onChange={(event) => setName(event.target.value)}
                        value={name}
                    />
                    <p className="text-muted-foreground text-xs break-words">
                        {device.toolNames.length > 0 ? t`${device.toolNames.length} tools: ${device.toolNames.join(", ")}` : t`No tools shared yet`}
                    </p>
                    {/* A server over SSH runs the host software, not the desktop app, so it has no app version to report; nor has a browser. */}
                    {device.transport !== "ssh" && device.transport !== "extension" && (
                        <p className="text-muted-foreground text-xs text-pretty tabular-nums">
                            {device.appVersion === undefined ? t`Neore version not reported` : t`Neore ${device.appVersion}`}
                        </p>
                    )}
                    {/* A round trip to Neore while the device is up (its route, not a ping to the device); when it is not, how long ago it was last seen. */}
                    {online && device.relayRttMs !== undefined && (
                        <p className="text-muted-foreground text-xs text-pretty tabular-nums">{t`${device.relayRttMs} ms to Neore`}</p>
                    )}
                    {!online && device.lastSeenAt !== undefined && (
                        <p className="text-muted-foreground text-xs text-pretty">{t`Last seen: ${formatTimeAgo(device.lastSeenAt, i18n.locale, now)}`}</p>
                    )}
                    {/* Always in the accessibility tree, so the first failure is announced too. `ph-no-capture`: ssh text can carry anything. */}
                    <p className="ph-no-capture text-destructive text-xs" id={errorId} role="status">
                        {failure === undefined ? null : failureText(failure)}
                    </p>
                    {device.updateRequired === true && (
                        <p className="text-destructive text-xs" id={updateNoticeId(device._id)}>
                            {t`Neore on this computer is out of date, so the agent cannot use it. Update the app there to turn it back on.`}
                        </p>
                    )}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2 @3xl/device-row:justify-end">
                    {isThisComputer && <Badge variant="outline">{t`This computer`}</Badge>}
                    {device.transport === "ssh" && <Badge variant="outline">{t`Server over SSH`}</Badge>}
                    {device.transport === "extension" && <Badge variant="outline">{t`Your browser`}</Badge>}
                    <Badge variant={online ? "default" : "secondary"}>{online ? t`Online` : t`Offline`}</Badge>
                    {reconnect?.phase === "gaveUp" && <Badge variant="destructive">{t`Connection lost`}</Badge>}
                    {(reconnect?.phase === "waiting" || reconnect?.phase === "connecting") && <Badge variant="secondary">{t`Reconnecting`}</Badge>}
                    {connected !== undefined && (
                        <Button
                            aria-describedby={failure === undefined ? undefined : errorId}
                            onClick={() => connection(() => (stoppable ? disconnectNativeHost(device._id) : connectNativeHost(device._id)))}
                            size="sm"
                            variant="outline"
                        >
                            {buttonLabel}
                        </Button>
                    )}
                    {reconnect?.phase === "gaveUp" && (
                        <Button onClick={() => connection(() => disconnectNativeHost(device._id))} size="sm" variant="outline">
                            {t`Dismiss`}
                        </Button>
                    )}
                    <Button aria-label={t`Copy diagnostics for ${device.name}`} onClick={copyDiagnostics} size="sm" variant="outline">
                        {t`Copy diagnostics`}
                    </Button>
                    <Button onClick={() => setConfirming(true)} size="sm" variant="outline">
                        {t`Remove`}
                    </Button>
                </div>
            </div>
            <DeviceLoadWarnings device={device} restorable />
            <StartAgents device={device} online={online} />
            {device.viaDeviceId === undefined && device.transport === undefined && <AgentSignIn device={device} online={online} />}
            {device.keyStarts === true && <DeviceKeyStarts deviceId={device._id} name={device.name} />}
            {unattended.length > 0 && <DeviceUnattended deviceId={device._id} name={device.name} offers={unattended} />}
            <DeviceScope deviceId={device._id} projectIds={device.projectIds} />
            <ConfirmDialog
                confirmLabel={t`Remove`}
                description={[
                    t`The agent can no longer ask this device for anything. Its activity log stays until it expires.`,
                    // No transport: a computer with the desktop app, which is told and stops them. It does so for its servers too; nothing else runs any.
                    device.transport === undefined &&
                        t`Coding agents running on it stop within about a minute if its desktop app is up to date. If it is offline, they go on until it connects again.`,
                    device.transport === "ssh" &&
                        t`Coding agents running on it stop within about a minute if the desktop app that connects to it is up to date. If that computer is offline, they go on until it connects again.`,
                ]
                    .filter(Boolean)
                    .join(" ")}
                destructive
                loading={revoke.isPending}
                onConfirm={() => {
                    revoke.mutate(
                        { deviceId: device._id as Id<"devices"> },
                        {
                            onError: () => toast.error(t`Could not remove the device.`),
                            onSuccess: () => {
                                setConfirming(false);
                                toast.success(t`Device removed`);
                            },
                        },
                    );
                }}
                onOpenChange={setConfirming}
                open={confirming}
                title={t`Remove “${device.name}”?`}
            />
        </li>
    );
};

const STATUS_VARIANT: Record<string, "default" | "destructive" | "outline" | "secondary"> = {
    claimed: "outline",
    completed: "default",
    denied: "secondary",
    expired: "secondary",
    failed: "destructive",
    pending: "outline",
};

type DeviceCallView = NonNullable<ReturnOf<typeof api.devices.functions.listDeviceCalls>>[number];

const DeviceCallRow: FC<{ call: DeviceCallView; statusLabel: Record<string, string> }> = ({ call, statusLabel }) => {
    const { i18n, t } = useLingui();

    return (
        <details>
            <summary className="flex cursor-pointer flex-wrap items-center gap-2">
                <span className="font-mono">{call.toolName}</span>
                <span className="text-muted-foreground">{call.deviceName}</span>
                <Badge variant={STATUS_VARIANT[call.status] ?? "outline"}>{statusLabel[call.status] ?? call.status}</Badge>
                {call.taintedBy.length > 0 && <Badge variant="outline">{t`After outside content`}</Badge>}
                <time className="text-muted-foreground ml-auto text-xs" dateTime={new Date(call.createdAt).toISOString()}>
                    {formatDateTime(call.createdAt, i18n.locale)}
                </time>
            </summary>
            <div className="mt-2 space-y-2">
                <pre className="bg-muted max-h-40 overflow-auto rounded p-2 text-xs whitespace-pre-wrap">{call.input}</pre>
                {call.output !== undefined && <pre className="bg-muted max-h-40 overflow-auto rounded p-2 text-xs whitespace-pre-wrap">{call.output}</pre>}
                {call.error !== undefined && <p className="text-destructive text-xs">{call.error}</p>}
            </div>
        </details>
    );
};

const DeviceActivity: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    // The most the backend serves: the sign-in steps are grouped below, so a waiting sign-in must not fill the page and push the person's own calls out.
    const { data: calls } = useQuery(crpc.devices.functions.listDeviceCalls.queryOptions({ limit: 100 }));

    if (!calls || calls.length === 0) {
        return <p className="text-muted-foreground py-3 text-sm">{t`Nothing has run on a device yet.`}</p>;
    }

    const statusLabel: Record<string, string> = {
        claimed: t`Waiting for approval`,
        completed: t`Done`,
        denied: t`Denied`,
        expired: t`Expired`,
        failed: t`Failed`,
        pending: t`Sent`,
    };

    return (
        <ul>
            {groupSignInSteps(calls).map((item) => {
                if (item.kind === "call") {
                    return (
                        <li className="border-border/50 py-3 text-sm not-first:border-t" key={item.call._id}>
                            <DeviceCallRow call={item.call} statusLabel={statusLabel} />
                        </li>
                    );
                }

                const count = item.calls.length;
                // Keyed by the oldest call: a waiting sign-in adds newer ones at the top, and a new key would close the opened group.

                return (
                    <li className="border-border/50 py-3 text-sm not-first:border-t" key={item.calls.at(-1)?._id}>
                        <details>
                            <summary className="text-muted-foreground cursor-pointer">{t`Sign-in progress checks: ${count}`}</summary>
                            <ul className="mt-2 pl-4">
                                {item.calls.map((call) => (
                                    <li className="py-2" key={call._id}>
                                        <DeviceCallRow call={call} statusLabel={statusLabel} />
                                    </li>
                                ))}
                            </ul>
                        </details>
                    </li>
                );
            })}
        </ul>
    );
};

/**
 * Adds a server this computer reaches over SSH. The shell does the connecting and asks the person at the
 * desktop for everything that matters (connecting at all, trusting the server's key, a key passphrase, the final "add it"), so this
 * form only says where the server is.
 */
const AddServer: FC<{ desktopId: string; onAdded: () => void }> = ({ desktopId, onAdded }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const register = useMutation(crpc.devices.functions.registerDevice.mutationOptions());
    const revoke = useMutation(crpc.devices.functions.revokeDevice.mutationOptions());
    const announcePaired = useMutation(crpc.devices.functions.announcePairedDevice.mutationOptions());
    const [busy, setBusy] = useState(false);

    const add = async (form: HTMLFormElement): Promise<void> => {
        const data = new FormData(form);
        const text = (name: string) => String(data.get(name) ?? "").trim();
        const spec: NativeHostSpec = {
            address: text("address"),
            name: text("name"),
            port: Number(text("port") || "22"),
            user: text("user"),
            ...(text("identityFile") && { identityFile: text("identityFile") }),
        };

        setBusy(true);

        try {
            // Connecting comes first: the server's platform is needed to register it.
            const probe = await probeNativeHost(spec);
            const { deviceId, secret } = await register.mutateAsync({ name: spec.name, platform: probe.platform, viaDeviceId: desktopId as Id<"devices"> });
            // The secret goes straight to the shell, which keeps it in this computer's keychain; the server never sees it.
            const confirmed = await pairNativeHost({ deviceId, secret, spec }).catch(() => false);

            if (!confirmed) {
                await revoke.mutateAsync({ deviceId: deviceId as Id<"devices"> });
                toast.info(t`Adding the server was cancelled on this computer.`);

                return;
            }

            // Confirmed on this computer: the owner is told now (`announcePairedDevice`), never for a pairing that was cancelled.
            void announcePaired.mutateAsync({ deviceId: deviceId as Id<"devices"> }).catch(() => undefined);
            form.reset();
            onAdded();
            toast.success(t`Server added. Choose which of its folders to share in the desktop app.`);
            await openNativeDeviceSettings();
        } catch (error) {
            toast.error(error instanceof Error && error.message ? error.message : t`Could not add the server.`);
        } finally {
            setBusy(false);
        }
    };

    return (
        <form
            aria-label={t`Add a server over SSH`}
            className="grid max-w-xl gap-3 sm:grid-cols-2"
            onSubmit={(event) => {
                event.preventDefault();
                // `add` reports its own failures.
                add(event.currentTarget).catch(() => {});
            }}
        >
            <div className="space-y-1">
                <Label htmlFor="ssh-name">{t`Name`}</Label>
                <Input id="ssh-name" maxLength={80} name="name" placeholder="build-box" required />
            </div>
            <div className="space-y-1">
                <Label htmlFor="ssh-address">{t`Address`}</Label>
                <Input autoComplete="off" id="ssh-address" maxLength={253} name="address" placeholder="build.example.com" required spellCheck={false} />
            </div>
            <div className="space-y-1">
                <Label htmlFor="ssh-user">{t`User`}</Label>
                <Input autoComplete="off" id="ssh-user" maxLength={32} name="user" required spellCheck={false} />
            </div>
            <div className="space-y-1">
                <Label htmlFor="ssh-port">{t`Port`}</Label>
                <Input defaultValue="22" id="ssh-port" inputMode="numeric" max={65_535} min={1} name="port" type="number" />
            </div>
            <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="ssh-key">{t`Key file (optional, absolute path)`}</Label>
                <Input autoComplete="off" id="ssh-key" name="identityFile" placeholder="/Users/me/.ssh/id_ed25519" spellCheck={false} />
                <p className="text-muted-foreground text-xs">{t`Without one, your SSH agent and default keys are used. Passwords are not supported yet.`}</p>
            </div>
            <div>
                <Button aria-busy={busy} disabled={busy} type="submit">
                    {t`Connect and add`}
                </Button>
            </div>
        </form>
    );
};

/**
 * Settings → Connections → Devices: computers the agent may use through the desktop
 * app. Pairing happens here; approving calls,
 * shared folders and local MCP servers are managed in the desktop app's own
 * window, which the web page cannot reach.
 */
const DevicesSettings: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { authClient } = useAuth();
    const { data: session } = authClient.useSession();
    const now = useNow();
    const [native, setNative] = useState<NativeDeviceStatus | undefined>(undefined);
    const [pairing, setPairing] = useState(false);
    const page = useRef<HTMLDivElement>(null);
    const ownBrowser = useFeatureFlagEnabled("agent-own-browser") === true;
    const { data: devices } = useQuery(crpc.devices.functions.listDevices.queryOptions({}));
    const register = useMutation(crpc.devices.functions.registerDevice.mutationOptions());
    const revoke = useMutation(crpc.devices.functions.revokeDevice.mutationOptions());
    const announcePaired = useMutation(crpc.devices.functions.announcePairedDevice.mutationOptions());

    // Once, and again on each change of the shell (a reconnect in the background, say): the buttons follow it.
    useEffect(
        () =>
            onNativeDeviceChanged(() => {
                void getNativeDeviceStatus().then(setNative);
            }),
        [],
    );

    const pairedHere = native?.deviceId ? devices?.find((device) => device._id === native.deviceId) : undefined;
    const refreshNative = (): void => {
        void getNativeDeviceStatus().then(setNative);
        globalThis.dispatchEvent(new Event(DEVICE_PAIRED_EVENT));
    };
    const defaultName: Record<NativeDevicePlatform, string> = { linux: t`My Linux computer`, macos: t`My Mac`, windows: t`My Windows PC` };

    const pairThisComputer = async (): Promise<void> => {
        if (!native) {
            return;
        }

        setPairing(true);

        try {
            const { deviceId, secret } = await register.mutateAsync({ name: defaultName[native.platform], platform: native.platform });
            // The secret goes straight to the shell and is never kept here.
            const confirmed = await pairNativeDevice({ accountLabel: session?.user?.email ?? "", deviceId, secret }).catch(() => false);

            if (!confirmed) {
                await revoke.mutateAsync({ deviceId: deviceId as Id<"devices"> });
                toast.info(t`Pairing was cancelled on this computer.`);

                return;
            }

            // Confirmed on this computer: the owner is told now (`announcePairedDevice`), never for a pairing that was cancelled.
            void announcePaired.mutateAsync({ deviceId: deviceId as Id<"devices"> }).catch(() => undefined);
            globalThis.dispatchEvent(new Event(DEVICE_PAIRED_EVENT));
            setNative(await getNativeDeviceStatus());
            toast.success(t`This computer is paired. Choose which folders to share in the desktop app.`);
            await openNativeDeviceSettings();
        } catch {
            toast.error(t`Could not pair this computer. Try again.`);
        } finally {
            setPairing(false);
        }
    };

    const serversShown = pairedHere !== undefined && Boolean(native?.deviceId);
    let computerOff: string | undefined;

    if (native === undefined) {
        computerOff = t`Open Neore in the desktop app to pair this computer.`;
    } else if (pairedHere !== undefined) {
        computerOff = t`This computer is already paired.`;
    } else if (session?.user?.isAnonymous === true) {
        computerOff = t`Sign in to pair a computer.`;
    }

    const addKinds: AddDeviceKind[] = [
        {
            description: t`Let the agent use its files, a terminal and local MCP servers, through the desktop app.`,
            key: "computer",
            label: t`This computer`,
            off: computerOff,
            onSelect: () => {
                if (!pairing) {
                    // `pairThisComputer` reports its own failures.
                    pairThisComputer().catch(() => {});
                }
            },
        },
        {
            description: t`Go to the form for a server you reach with your own SSH client and keys.`,
            key: "ssh",
            label: t`Server over SSH`,
            off: serversShown ? undefined : t`Pair this computer first: a server is added through it.`,
            onSelect: () => {
                scrollToAnchorWhenRendered(
                    () => page.current,
                    "devices-ssh",
                    () => {},
                );
            },
        },
        ...(ownBrowser
            ? [
                  {
                      description: t`Let the agent use sites you are signed in to, with your say on each one.`,
                      key: "browser",
                      label: t`Your browser`,
                      onSelect: () => toast.info(t`In the Neore extension, open the side panel and turn on “Agents in this browser”.`),
                  },
              ]
            : []),
    ];

    return (
        <div className="space-y-6" ref={page}>
            <SetupChecklist serverFormShown={serversShown} />
            <SettingsCard
                description={t`Let the agent use files, a terminal and local MCP servers on your own computer through the Neore desktop app. Every action asks you on that computer first, and shared chats and background tasks cannot use them.`}
                id="devices-pairing"
                title={t`Devices`}
            >
                <SettingsRow
                    control={<AddDeviceMenu kinds={addKinds} />}
                    description={t`Pair a computer, add a server you reach over SSH, or use your browser.`}
                    title={t`Add a device`}
                />
                {native === undefined && (
                    <SettingsRow title={t`Open Neore in the desktop app to pair this computer. Devices you paired before are listed below.`} />
                )}
                {native !== undefined && pairedHere === undefined && (
                    <SettingsRow
                        control={
                            <Button
                                aria-busy={pairing}
                                disabled={pairing || session?.user?.isAnonymous === true}
                                onClick={() => {
                                    // `pairThisComputer` reports its own failures.
                                    pairThisComputer().catch(() => {});
                                }}
                                size="sm"
                            >
                                {t`Use this computer for agent tools`}
                            </Button>
                        }
                        title={native.deviceId ? t`This computer is paired with another account.` : t`This computer is not paired yet.`}
                    />
                )}
                {pairedHere !== undefined && (
                    <SettingsRow
                        control={
                            <Button
                                onClick={() => {
                                    openNativeDeviceSettings().catch(() => {});
                                }}
                                size="sm"
                                variant="outline"
                            >
                                {t`Shared folders and local servers…`}
                            </Button>
                        }
                        title={t`This computer is paired as “${pairedHere.name}”.`}
                    />
                )}
                <CodingAgentSwitch server={{ neoreTools: true }} />
                {devices && devices.length > 0 ? (
                    <ul aria-label={t`Paired devices`} className="border-border/50 border-t">
                        {devices.map((device) => (
                            <DeviceRow
                                connected={native?.hosts?.find((host) => host.deviceId === device._id)?.connected}
                                device={device}
                                isThisComputer={device._id === native?.deviceId}
                                key={device._id}
                                now={now}
                                onConnectionChange={refreshNative}
                                reconnect={native?.hosts?.find((host) => host.deviceId === device._id)?.reconnect}
                                viaName={devices.find((other) => other._id === device.viaDeviceId)?.name}
                            />
                        ))}
                    </ul>
                ) : (
                    <p className="text-muted-foreground border-border/50 border-t py-3 text-sm">{t`No devices paired.`}</p>
                )}
            </SettingsCard>
            {pairedHere !== undefined && native?.deviceId && (
                <SettingsCard
                    description={t`Let the agent work on a server you reach over SSH, with your own SSH client and keys. Neore asks you to trust the server's key the first time, and every action asks you on this computer before it is sent. The server holds no secret of yours.`}
                    id="devices-ssh"
                    title={t`Servers over SSH`}
                >
                    <div className="py-3">
                        <AddServer desktopId={native.deviceId} onAdded={refreshNative} />
                    </div>
                </SettingsCard>
            )}
            <SettingsCard description={t`What the agent asked your devices to do in the last 30 days.`} title={t`Device activity`}>
                <DeviceActivity />
            </SettingsCard>
        </div>
    );
};

export default DevicesSettings;
