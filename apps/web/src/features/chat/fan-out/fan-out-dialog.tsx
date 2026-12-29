"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useId, useState } from "react";

import { folderRefusalText } from "@/features/chat/host/start-refusal";
import DeviceLoadWarnings from "@/features/devices/components/device-load-warnings";
import { useCRPC } from "@/lib/lunora/crpc";

import { currentAccount } from "../thread/account-identity";
import { placeKey, placesOf, shownPlace } from "./fan-out-places";
import { MAX_FAN_OUT, MIN_FAN_OUT, useFanOutStore } from "./fan-out-store";

/** How often the open dialog reads the computers again: whether one is online is told by its last heartbeat. */
const REFRESH_MS = 15_000;

/**
 * Chooses the coding agents the new chat's message goes to: one folder on one computer, and two or three of the agents approved there. Nothing starts here; the
 * choice stands above the message box until the message is sent. What the start would refuse is said here first, by the same words.
 */
const FanOutDialog: FC<{ onClose: () => void; projectId: string | undefined }> = ({ onClose, projectId }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const id = useId();
    const current = useFanOutStore((state) => state.pick);
    const [place, setPlace] = useState(current === undefined ? undefined : placeKey(current.deviceId, current.folderId, current.fixedProjectId));
    const [chosen, setChosen] = useState<ReadonlyArray<string>>(current?.agents.map(({ agentKey }) => agentKey) ?? []);
    const listDevices = crpc.devices.functions.listDevices.queryOptions({}, { live: false });
    const { data, dataUpdatedAt, isError } = useQuery({
        ...listDevices,
        gcTime: 0,
        // A list of its own: never one another account, or an earlier opening, has read.
        queryKey: [...listDevices.queryKey, { account: currentAccount(), fanOut: id }],
        refetchInterval: REFRESH_MS,
        staleTime: 0,
    });
    const places = placesOf(data ?? [], projectId, dataUpdatedAt);
    const at = shownPlace(places, place);
    const agents = at?.agents.filter(({ agentKey }) => chosen.includes(agentKey)) ?? [];
    const left = at?.worktreesLeft;
    const isShort = left !== undefined && left < Math.max(agents.length, MIN_FAN_OUT);
    const isReady = at !== undefined && at.refusal === undefined && !isShort && agents.length >= MIN_FAN_OUT && agents.length <= MAX_FAN_OUT;

    let empty: string | undefined;

    if (isError) {
        empty = t`Could not load your computers.`;
    } else if (data === undefined) {
        empty = t`Looking for your computers…`;
    } else if (places.length === 0) {
        empty = t`No coding agent is approved on an online computer. Approve one in the Neore desktop app.`;
    }

    let problem: string | undefined;

    if (at?.refusal !== undefined) {
        problem = folderRefusalText(at.refusal, i18n);
    } else if (at !== undefined && at.agents.length < MIN_FAN_OUT) {
        problem = t`Only one coding agent is approved for this folder. Approve another one in the Neore desktop app on that computer.`;
    } else if (isShort) {
        problem = t`This folder has room for ${plural(left, { one: "# more worktree", other: "# more worktrees" })}. Archive chats that are done, or remove worktrees in the Neore desktop app on that computer.`;
    }

    const confirm = () => {
        if (!isReady) {
            return;
        }

        useFanOutStore.setState({
            pick: {
                account: currentAccount(),
                agents,
                deviceId: at.device._id,
                deviceName: at.device.name,
                folderId: at.folderId,
                folderLabel: at.folderLabel,
                ...(at.fixedProjectId !== undefined && { fixedProjectId: at.fixedProjectId }),
                ...(projectId !== undefined && { newChatProjectId: projectId }),
            },
        });
        onClose();
    };

    return (
        <Dialog
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
            open
        >
            <DialogContent className="sm:max-w-lg">
                <DialogHeader>
                    <DialogTitle>{t`Send to several agents`}</DialogTitle>
                    <DialogDescription>
                        {t`Your next message goes to each of them, in a chat and a git worktree of its own, so you can compare what they do.`}
                    </DialogDescription>
                </DialogHeader>
                <DialogPanel className="space-y-4 text-sm">
                    <p className="text-muted-foreground empty:hidden" role="status">
                        {empty}
                    </p>
                    {places.length > 0 && (
                        <div className="space-y-2">
                            <p className="font-medium" id={`${id}-place`}>{t`Folder`}</p>
                            <RadioGroup
                                aria-labelledby={`${id}-place`}
                                className="gap-1"
                                onValueChange={(value) => setPlace(String(value))}
                                value={at?.key ?? ""}
                            >
                                {places.map((entry, index) => (
                                    <label
                                        className="flex min-h-9 items-center gap-2 pointer-coarse:min-h-11"
                                        htmlFor={`${id}-place-${String(index)}`}
                                        key={entry.key}
                                    >
                                        <RadioGroupItem id={`${id}-place-${String(index)}`} value={entry.key} />
                                        <span className="min-w-0 break-words">
                                            {entry.projectTitle === undefined
                                                ? t`${entry.folderLabel} on ${entry.device.name}`
                                                : t`${entry.folderLabel} on ${entry.device.name}, for ${entry.projectTitle}`}
                                        </span>
                                    </label>
                                ))}
                            </RadioGroup>
                        </div>
                    )}
                    {at !== undefined && at.refusal === undefined && (
                        <div aria-labelledby={`${id}-agents`} className="space-y-2" role="group">
                            <p className="font-medium" id={`${id}-agents`}>{t`Agents, two or three`}</p>
                            {at.agents.map(({ agentKey, agentLabel }, index) => {
                                const isChosen = chosen.includes(agentKey);

                                return (
                                    <label
                                        className="flex min-h-9 items-center gap-2 pointer-coarse:min-h-11"
                                        htmlFor={`${id}-agent-${String(index)}`}
                                        key={agentKey}
                                    >
                                        <Checkbox
                                            checked={isChosen}
                                            disabled={!isChosen && agents.length >= MAX_FAN_OUT}
                                            id={`${id}-agent-${String(index)}`}
                                            onCheckedChange={(checked) =>
                                                setChosen((before) => (checked ? [...before, agentKey] : before.filter((key) => key !== agentKey)))
                                            }
                                        />
                                        <span className="min-w-0 break-words">{agentLabel}</span>
                                    </label>
                                );
                            })}
                        </div>
                    )}
                    <p className="text-destructive empty:hidden" role="status">
                        {problem}
                    </p>
                    {at !== undefined && at.refusal === undefined && (
                        <ul className="text-muted-foreground list-disc space-y-1 ps-4">
                            <li>{t`Each agent uses its own account or plan, so each of them counts this message and its work.`}</li>
                            {left !== undefined && !isShort && (
                                <li>{t`Each agent takes one worktree. This folder has room for ${plural(left, { one: "# more", other: "# more" })}.`}</li>
                            )}
                            <li>{t`Changes in the folder that are not committed are not in the worktrees.`}</li>
                            <li>{t`They work at the same time. A setup script you approved for the folder runs once for each of them.`}</li>
                        </ul>
                    )}
                    <DeviceLoadWarnings device={at?.device} />
                </DialogPanel>
                <DialogFooter>
                    <Button onClick={onClose} variant="outline">{t`Cancel`}</Button>
                    <Button disabled={!isReady} onClick={confirm}>{t`Use these agents`}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default FanOutDialog;
