"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { isDeviceOnline } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { StatusMessage } from "@neore/ui/components/status-message";
import { CircleNotchIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";

import type { CallFailure } from "../hooks/use-computer-skills-call";
import { useComputerSkillsCall } from "../hooks/use-computer-skills-call";
import type { ComputerSkillState } from "../lib/computer-skills";
import { copyOf, MAX_PICKED, placeKey, stateOf } from "../lib/computer-skills";

interface ComputerSkillsDialogProps {
    onClose: () => void;
    /** A skill was added or changed: the list behind the dialog is out of date. */
    onSaved: () => void;
    open: boolean;
}

interface Saved {
    error?: string;
    key: string;
    name: string;
    warnings: string[];
}

const isSelectable = (state: ComputerSkillState): boolean => state !== "unreadable" && state !== "same";

/**
 * The skills AI tools keep on one of the person's own computers: which are there, which the account has already and whether either side
 * changed, and taking the ticked ones over. The computer asks its owner twice, once to tell the names and once to send the text. Nothing is
 * written on the computer: its agents are told the account's skills with a message, where its owner switched that on.
 */
const ComputerSkillsDialogBody: FC<Omit<ComputerSkillsDialogProps, "open">> = ({ onClose, onSaved }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const computersId = useId();
    const devices = useQuery(crpc.devices.functions.listDevices.queryOptions({}));
    const { data: copies } = useQuery(crpc.skills.computer_copies.listComputerCopies.queryOptions({}, { live: false }));
    const { isPending: isSaving, mutateAsync: save } = useMutation(useLunoraActionOptions(api.skills.computer_copies.saveComputerSkill));
    const listing = useComputerSkillsCall();
    const reading = useComputerSkillsCall();
    const [chosenId, setChosenId] = useState<string | undefined>(undefined);
    // What the person ticked or unticked; an untouched row follows its own state.
    const [ticks, setTicks] = useState<Readonly<Record<string, boolean>>>({});
    const [saved, setSaved] = useState<Saved[] | undefined>(undefined);
    const [now, setNow] = useState(Date.now);

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 10_000);

        return () => clearInterval(timer);
    }, []);

    // Only the desktop app of the person's own computer answers: not a server over SSH, not a machine paired by code.
    const computers = (devices.data ?? []).filter((device) => device.viaDeviceId === undefined && device.transport === undefined);
    const chosen = computers.find((device) => device._id === chosenId) ?? computers.find((device) => isDeviceOnline(device.lastSeenAt, now)) ?? computers[0];
    const name = chosen?.name ?? "";
    const found = listing.answer?.skills;
    const deviceId = chosen?._id ?? "";
    const rows = (found ?? []).map((skill) => {
        const copy = copyOf(skill, deviceId, copies ?? []);
        const state = stateOf(skill, copy);

        return { copy, key: placeKey(skill), skill, state };
    });
    // An update that costs nothing is ticked: the text changed there and nobody touched it here.
    const isTicked = ({ key, state }: (typeof rows)[number]) => isSelectable(state) && (ticks[key] ?? state === "changedThere");
    const picked = rows.filter((row) => isTicked(row));
    const replacesChanges = picked.some(({ state }) => state === "changedBoth" || state === "changedHere");
    const busy = listing.waiting || reading.waiting || isSaving;

    // The text arrived: each ticked skill is saved, one after the other, and the outcome is said for each.
    const readAnswer = reading.answer;
    // The answer already saved, by its call: an answer read again, or an effect run twice, must not save it twice.
    const handled = useRef<string | undefined>(undefined);

    useEffect(() => {
        if (readAnswer === undefined || handled.current === readAnswer.id) {
            return;
        }

        handled.current = readAnswer.id;

        const saveAll = async () => {
            const outcomes: Saved[] = [];

            for (const skill of readAnswer.skills) {
                const key = placeKey(skill);
                const label = skill.title ?? skill.name;
                const row = rows.find((candidate) => candidate.key === key);

                if (skill.status !== "read" || skill.text === undefined || row === undefined) {
                    outcomes.push({
                        error:
                            skill.status === "left_out"
                                ? t`It did not fit beside the others. Import it again on its own.`
                                : (skill.reason ?? t`The computer could not read it.`),
                        key,
                        name: label,
                        warnings: [],
                    });
                    continue;
                }

                try {
                    // One at a time: each may take the next free name, and a free account's limit is met in order.
                    const { warnings } = await save({
                        markdown: skill.text,
                        place: { deviceId: deviceId as Id<"devices">, folder: skill.folder, name: skill.name },
                        ...(row.copy && { skillId: row.copy.skillId as Id<"skills"> }),
                    });

                    outcomes.push({ key, name: label, warnings });
                } catch (error) {
                    outcomes.push({
                        error: error instanceof Error && error.message ? error.message : t`The skill could not be imported.`,
                        key,
                        name: label,
                        warnings: [],
                    });
                }
            }

            setSaved(outcomes);
            setTicks({});

            if (outcomes.some((outcome) => outcome.error === undefined)) {
                onSaved();
                await queryClient.invalidateQueries({ queryKey: crpc.skills.computer_copies.listComputerCopies.queryKey({}) });
            }
        };

        saveAll().catch(() => undefined);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per answer, on what was shown when it came
    }, [readAnswer?.id]);

    const failureText: Record<CallFailure, string> = {
        busy: t`${name} is busy with other requests. Try again in a moment.`,
        denied: t`The request was denied on ${name}.`,
        disconnected: t`You are offline. Reconnect and try again.`,
        expired: t`${name} did not answer in time. Open the desktop app on it and try again.`,
        failed: t`${name} could not read the files.`,
        gone: t`This computer is no longer paired. Pair it again in Settings → Devices.`,
        limited: t`Too many requests. Please try again in a moment.`,
        offline: t`${name} is offline. Open the desktop app on it and try again.`,
        outdated: t`Update the desktop app on ${name} first.`,
        unknown: t`The request could not be sent.`,
        unreadable: t`The computer's answer could not be read. Try again, or update the desktop app on ${name}.`,
    };
    const stateText: Record<ComputerSkillState, string> = {
        changedBoth: t`Changed there and in Neore`,
        changedHere: t`Changed in Neore since`,
        changedThere: t`Changed on this computer`,
        new: t`Not in your account`,
        same: t`In your account, up to date`,
        unreadable: t`Cannot be read`,
    };
    const failure = listing.failure ?? reading.failure;

    const look = () => {
        if (!chosen) {
            return;
        }

        setChosenId(chosen._id);
        setSaved(undefined);
        setTicks({});
        reading.reset();
        listing.start(chosen._id);
    };

    const status = (): string => {
        if (listing.waiting || reading.waiting) {
            return t`Waiting for your answer in the Neore window on ${name}…`;
        }

        if (isSaving) {
            return t`Saving…`;
        }

        if (found !== undefined && rows.length === 0) {
            return t`No skills were found on ${name}. It looks in the skill folders of Claude Code, Codex, Cursor and Gemini, and in ~/.agents/skills.`;
        }

        return "";
    };

    return (
        <>
            <DialogHeader>
                <DialogTitle>{t`Skills on my computers`}</DialogTitle>
                <DialogDescription>
                    {t`See which skills your AI tools keep on a computer, and take the ones you want into your account. The computer asks you before it tells or sends anything, and nothing on it is changed.`}
                </DialogDescription>
            </DialogHeader>
            <DialogPanel>
                <div className="space-y-4">
                    {devices.isSuccess && computers.length === 0 && (
                        <p className="text-muted-foreground text-sm">{t`No computer is paired. Install the desktop app and pair it in Settings → Devices.`}</p>
                    )}
                    {devices.isError && (
                        <p className="text-destructive text-sm" role="alert">
                            {t`Your computers could not be loaded.`}
                        </p>
                    )}
                    {computers.length > 0 && (
                        <div className="space-y-2">
                            <span className="text-sm font-medium" id={computersId}>{t`Computer`}</span>
                            <RadioGroup
                                aria-labelledby={computersId}
                                disabled={busy}
                                onValueChange={(value) => {
                                    // What one computer has is not what another has.
                                    setChosenId(value as string);
                                    setSaved(undefined);
                                    listing.reset();
                                    reading.reset();
                                }}
                                value={chosen?._id ?? ""}
                            >
                                {computers.map((device) => (
                                    <Label className="flex items-center gap-2 font-normal" key={device._id}>
                                        <RadioGroupItem value={device._id} />
                                        <span>{device.name}</span>
                                        <span className="text-muted-foreground text-xs">{isDeviceOnline(device.lastSeenAt, now) ? t`Online` : t`Offline`}</span>
                                    </Label>
                                ))}
                            </RadioGroup>
                            <Button disabled={busy || !chosen || !isDeviceOnline(chosen.lastSeenAt, now)} onClick={look} type="button" variant="outline">
                                {listing.waiting && <CircleNotchIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />}
                                {found === undefined ? t`Look for skills` : t`Look again`}
                            </Button>
                        </div>
                    )}
                    <StatusMessage className="text-muted-foreground text-sm">{status()}</StatusMessage>
                    {failure && !busy && (
                        <p className="text-destructive text-sm" role="alert">
                            {failureText[failure]}
                        </p>
                    )}
                    {rows.length > 0 && (
                        <ul className="divide-border/50 divide-y">
                            {rows.map((row) => {
                                const { copy, key, skill, state } = row;
                                const selectable = isSelectable(state);
                                const ticked = isTicked(row);

                                return (
                                    <li className="py-2 first:pt-0" key={key}>
                                        <Label className="flex items-start gap-3 font-normal">
                                            <Checkbox
                                                checked={ticked}
                                                className="mt-0.5"
                                                disabled={busy || !selectable || (!ticked && picked.length >= MAX_PICKED)}
                                                onCheckedChange={(checked) =>
                                                    setTicks((current) => {
                                                        return { ...current, [key]: checked === true };
                                                    })
                                                }
                                            />
                                            <span className="min-w-0 flex-1 space-y-0.5">
                                                <span className="flex flex-wrap items-baseline gap-x-2">
                                                    <span className="text-sm font-medium break-words">{skill.title ?? skill.name}</span>
                                                    <span className="text-muted-foreground text-xs">
                                                        {stateText[state]}
                                                        {copy && ` · /${copy.slug}`}
                                                    </span>
                                                </span>
                                                {skill.description && <span className="text-muted-foreground line-clamp-2 text-xs">{skill.description}</span>}
                                                <span className="text-muted-foreground block font-mono text-xs break-all">{skill.path}</span>
                                                {skill.reason && <span className="text-muted-foreground block text-xs">{skill.reason}</span>}
                                                {skill.status === "too_large" && (
                                                    <span className="text-muted-foreground block text-xs">{t`It is larger than 48 KB.`}</span>
                                                )}
                                                {selectable && (skill.otherFiles ?? 0) > 0 && (
                                                    <span className="text-muted-foreground block text-xs">
                                                        {t`Its scripts and other files stay on the computer: only SKILL.md is taken.`}
                                                    </span>
                                                )}
                                            </span>
                                        </Label>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                    {(listing.answer?.unlisted ?? 0) > 0 && (
                        <p className="text-muted-foreground text-xs">{t`${listing.answer?.unlisted ?? 0} more skills are on this computer and not listed.`}</p>
                    )}
                    {replacesChanges && !busy && (
                        <p className="text-warning-foreground text-sm" role="alert">
                            {t`A ticked skill was also changed in Neore. Its text here is replaced; the version before stays in its history.`}
                        </p>
                    )}
                    {saved && (
                        // repo-rule-disable-next-line live-region-mounted-with-its-message -- kept empty as the last child of this `space-y-4` column it would add a gap above itself
                        <ul aria-label={t`Result`} className="surface-well space-y-1 rounded-lg p-3 text-sm" role="status">
                            {saved.map((outcome) => (
                                <li key={outcome.key}>
                                    <span className="font-medium">{outcome.name}</span>{" "}
                                    <span className={outcome.error === undefined ? "text-muted-foreground" : "text-destructive"}>
                                        {outcome.error ?? t`Saved`}
                                    </span>
                                    {outcome.warnings.map((warning) => (
                                        <span className="text-muted-foreground block text-xs" key={warning}>
                                            {warning}
                                        </span>
                                    ))}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            </DialogPanel>
            <DialogFooter className="border-border/50 border-t" variant="bare">
                <Button onClick={onClose} type="button" variant="outline">
                    {t`Close`}
                </Button>
                <DialogAction
                    disabled={busy || picked.length === 0}
                    onClick={() => {
                        setSaved(undefined);
                        reading.start(
                            deviceId,
                            picked.map(({ skill }) => skill),
                        );
                    }}
                    type="button"
                >
                    {(reading.waiting || isSaving) && <CircleNotchIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />}
                    {t`Import or update (${picked.length})`}
                </DialogAction>
            </DialogFooter>
        </>
    );
};

const ComputerSkillsDialog: FC<ComputerSkillsDialogProps> = ({ open, ...props }) => (
    <Dialog onOpenChange={(next) => !next && props.onClose()} open={open}>
        <DialogContent className="sm:max-w-2xl">{open && <ComputerSkillsDialogBody {...props} />}</DialogContent>
    </Dialog>
);

export default ComputerSkillsDialog;
