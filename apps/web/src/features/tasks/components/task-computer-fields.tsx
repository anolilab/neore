"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useId, useState } from "react";

import SettingsLink from "@/components/settings/settings-link";
import { useCRPC } from "@/lib/lunora/crpc";

import type { ComputerChoice, ComputerPlace, ComputerRefusal } from "../lib/computer-places";
import { computerKey, computerPlacesOf } from "../lib/computer-places";
import type { BoardTask } from "../lib/task-board";

/** What stands under one place: why it cannot be chosen, or what to know of it. */
const usePlaceNote = (): ((place: ComputerPlace) => string | undefined) => {
    const { t } = useLingui();
    const refusals: Record<ComputerRefusal, string> = {
        gone: t`The computer was removed, or the agent is not approved for this folder any more. Choose another one.`,
        limited: t`This computer may only be used in some projects. Let it be used everywhere in its settings under Devices.`,
        outdated: t`The Neore app on that computer is too old for this. Update it there.`,
        switch_off: t`“May be started without me” is off. Turn it on in the Neore window on that computer, under Coding agents.`,
        worktrees_off: t`Worktrees are off for this folder. Turn them on in the Neore window on that computer, under Coding agents.`,
    };

    return ({ isOnline, refusal, worktreesLeft }) => {
        if (refusal !== undefined) {
            return refusals[refusal];
        }

        if (worktreesLeft === 0) {
            return t`The folder has no room for another worktree. Commit or discard the changes in the chats of earlier runs, or delete the chats you do not need.`;
        }

        return isOnline ? undefined : t`Off or not connected right now. A run waits a while for it and is skipped then.`;
    };
};

interface TaskComputerFieldsProps {
    error?: string;
    onChange: (choice: ComputerChoice) => void;
    /** The one the saved task has: it can be kept as it is, whatever stands in its way today. */
    saved: BoardTask["computerAgent"];
    value: ComputerChoice | undefined;
}

/** Which agent on which of the person's computers works the task, and in which folder; and what such a run does not know and does not have. */
const TaskComputerFields: FC<TaskComputerFieldsProps> = ({ error, onChange, saved, value }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const baseId = useId();
    const noteOf = usePlaceNote();
    // Whether a computer is there is said as of the opening, as the rest of the form.
    const [openedAt] = useState(() => Date.now());
    const { data: devices, isError, isPending } = useQuery(crpc.devices.functions.listDevices.queryOptions({}));
    const places = computerPlacesOf(devices ?? [], saved, openedAt);
    const errorId = `${baseId}-error`;

    return (
        <div className="space-y-3">
            <fieldset aria-describedby={error ? errorId : undefined} className="space-y-2">
                <legend className="text-sm font-medium" id={baseId}>
                    {t`Agent, computer and folder`}
                </legend>
                {isPending && (
                    <p className="text-muted-foreground text-xs" role="status">
                        {t`Loading your computers…`}
                    </p>
                )}
                {isError && (
                    <p className="text-destructive text-xs" role="alert">
                        {t`Your computers could not be loaded. Close the form and open it again.`}
                    </p>
                )}
                {devices !== undefined && places.length === 0 && (
                    <p className="text-muted-foreground text-xs">
                        {t`No coding agent is approved on a computer of yours yet. In the Neore app on that computer, open Coding agents, approve a folder for an agent, and tick “May be started without me” beside it.`}{" "}
                        <SettingsLink className="text-primary-text hover:underline" tab="chat-devices">
                            {t`See your devices`}
                        </SettingsLink>
                    </p>
                )}
                {places.length > 0 && (
                    <RadioGroup
                        aria-invalid={!!error}
                        aria-labelledby={baseId}
                        className="border-border gap-0 divide-y rounded-md border"
                        onValueChange={(key: unknown) => {
                            const place = places.find((candidate) => candidate.key === key);

                            if (place !== undefined) {
                                onChange({ agentKey: place.agentKey, deviceId: place.deviceId as Id<"devices">, folderId: place.folderId });
                            }
                        }}
                        value={value === undefined ? "" : computerKey(value)}
                    >
                        {places.map((place, index) => {
                            const id = `${baseId}-${String(index)}`;
                            const note = noteOf(place);

                            return (
                                <div className="flex items-start gap-3 p-3" key={place.key}>
                                    <RadioGroupItem
                                        aria-describedby={note === undefined ? undefined : `${id}-note`}
                                        className="mt-0.5"
                                        disabled={place.refusal !== undefined}
                                        id={id}
                                        value={place.key}
                                    />
                                    <div className="min-w-0 space-y-1">
                                        <Label
                                            className={place.refusal === undefined ? "cursor-pointer font-normal" : "text-muted-foreground font-normal"}
                                            htmlFor={id}
                                        >
                                            <span className="break-words">
                                                <span className="font-medium">{place.agentLabel}</span> · {place.folderLabel} · {place.deviceName}
                                            </span>
                                        </Label>
                                        {note !== undefined && (
                                            <p className="text-muted-foreground text-xs" id={`${id}-note`}>
                                                {note}
                                            </p>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </RadioGroup>
                )}
                {error && (
                    <p className="text-destructive text-xs" id={errorId}>
                        {error}
                    </p>
                )}
            </fieldset>
            <ul className="text-muted-foreground list-disc space-y-1 pl-4 text-xs">
                <li>{t`Each run starts a new chat and does not know the earlier ones. Write what it needs into the instructions.`}</li>
                <li>
                    {t`It works in a worktree of its own, without the project's own skills, commands, servers and hooks. The agent is told to read CLAUDE.md and AGENTS.md itself.`}
                </li>
                <li>
                    {t`What it asks waits for you in the Neore window on that computer, unless you ticked a rule for it there. When nobody answers in time the run is stopped, and its chat can go on.`}
                </li>
                <li>{t`Only you can set up, change or start such a task, signed in to the Neore app.`}</li>
            </ul>
        </div>
    );
};

export default TaskComputerFields;
