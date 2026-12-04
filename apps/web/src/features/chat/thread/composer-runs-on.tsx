"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuTrigger,
} from "@neore/ui/components/dropdown-menu";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon, CloudIcon, MonitorIcon } from "lucide-react";
import type { FC } from "react";
import { useState } from "react";
import { toast } from "sonner";

import { isDeviceOnline } from "@/features/devices/lib/device-relay";
import { useCRPC } from "@/lib/lunora/crpc";

import { CONTEXT_CHIP_CLASS } from "./composer-context-chip";

/**
 * Where the new chat runs: Cloud (checked, the default) or an agent on a paired computer. Picking an agent starts a host chat
 * there through `startHostSession` and opens it; the draft stays in this composer. Only online computers that offer an
 * approved agent are listed, and one limited to other projects is disabled for the chosen project, as in the Devices settings.
 */
const ComposerRunsOn: FC<{ projectId: string | undefined }> = ({ projectId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const navigate = useNavigate();
    const [now, setNow] = useState(0);
    const [open, setOpen] = useState(false);
    // `staleTime: 0`: "online" is read off the heartbeat time, so each open reads the list again, not the one from before.
    const { data: devices, isError } = useQuery({ ...crpc.devices.functions.listDevices.queryOptions({}, { live: false }), enabled: open, staleTime: 0 });
    const start = useMutation(crpc.acp.remote.startHostSession.mutationOptions());

    const computers = (devices ?? []).filter((device) => (device.acpOffers?.length ?? 0) > 0 && isDeviceOnline(device.lastSeenAt, now));

    return (
        <DropdownMenu
            onOpenChange={(next) => {
                setNow(Date.now());
                setOpen(next);
            }}
            open={open}
        >
            <DropdownMenuTrigger
                render={
                    <button aria-label={t`Where it runs: Cloud`} className={CONTEXT_CHIP_CLASS} disabled={start.isPending} type="button">
                        <CloudIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                        <span className="@max-[22rem]/context:sr-only">{t`Cloud`}</span>
                        <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
                    </button>
                }
            />
            <DropdownMenuContent align="start" className="w-72" side="bottom">
                <DropdownMenuGroup>
                    <DropdownMenuLabel>{t`Where it runs`}</DropdownMenuLabel>
                    <DropdownMenuCheckboxItem checked>
                        <CloudIcon aria-hidden="true" />
                        {t`Cloud`}
                    </DropdownMenuCheckboxItem>
                </DropdownMenuGroup>
                {devices === undefined && !isError && <p className="text-muted-foreground px-2 py-1.5 text-xs">{t`Looking for your computers…`}</p>}
                {isError && <p className="text-muted-foreground px-2 py-1.5 text-xs">{t`Could not load your computers.`}</p>}
                {devices !== undefined && computers.length === 0 && (
                    <p className="text-muted-foreground px-2 py-1.5 text-xs">{t`No paired computer is online. Pair one in Settings, Devices.`}</p>
                )}
                {computers.map((device) => {
                    const outOfScope = device.projectIds !== undefined && (projectId === undefined || !device.projectIds.includes(projectId));

                    return (
                        <DropdownMenuGroup key={device._id}>
                            <DropdownMenuLabel className="flex items-center gap-1.5">
                                <MonitorIcon aria-hidden="true" className="size-3" />
                                {device.name}
                            </DropdownMenuLabel>
                            {(device.acpOffers ?? []).map((offer) => (
                                <DropdownMenuItem
                                    disabled={device.updateRequired === true || outOfScope || start.isPending}
                                    key={`${offer.agentKey}:${offer.folderId}`}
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
                                                onError: (error) => toast.error(error.message),
                                                onSuccess: (result) => {
                                                    if (result.threadId !== undefined) {
                                                        void navigate({ params: { threadId: result.threadId }, to: "/chat/$threadId" });
                                                    }
                                                },
                                            },
                                        );
                                    }}
                                >
                                    <span className="truncate">{t`Start ${offer.agentLabel} in ${offer.folderLabel}`}</span>
                                </DropdownMenuItem>
                            ))}
                            {outOfScope && (
                                <p className="text-muted-foreground px-2 pb-1 text-xs">{t`Limited to other projects. Choose one of its projects first.`}</p>
                            )}
                            {device.updateRequired === true && (
                                <p className="text-muted-foreground px-2 pb-1 text-xs">{t`Update the desktop app on this computer first.`}</p>
                            )}
                        </DropdownMenuGroup>
                    );
                })}
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

export default ComposerRunsOn;
