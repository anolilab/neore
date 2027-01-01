"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import type { FC } from "react";
import { useId } from "react";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import type { EntryId, MessageRole } from "./message-entry";
import { ENTRY_GROUPS, entryIcon, MAX_QUICK_ENTRIES, useEntryNames, useQuickEntries } from "./message-entry";

/** Which entries of a message's menu stand under it as buttons. A change counts at once, and the buttons behind the dialog show it. */
const QuickEntriesDialog: FC<{ onOpenChange: (open: boolean) => void; open: boolean; role: MessageRole }> = ({ onOpenChange, open, role }) => {
    const { t } = useLingui();
    const baseId = useId();
    const names = useEntryNames();
    const picked = useQuickEntries(role);
    const isFull = picked.length >= MAX_QUICK_ENTRIES;

    const pick = (id: EntryId, isPicked: boolean) => {
        const { preferences, setUserPreferences } = useUIStateStore.getState();

        setUserPreferences({ quickEntries: { ...preferences.quickEntries, [role]: isPicked ? [...picked, id] : picked.filter((other) => other !== id) } });
    };

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogContent className="max-w-sm">
                <DialogHeader>
                    <DialogTitle>{role === "reply" ? t`Buttons under a reply` : t`Buttons under your messages`}</DialogTitle>
                    <DialogDescription>
                        {role === "reply"
                            ? t`Copy and Regenerate are always there. Pick up to ${MAX_QUICK_ENTRIES} more.`
                            : t`Copy and Edit are always there. Pick up to ${MAX_QUICK_ENTRIES} more.`}
                    </DialogDescription>
                </DialogHeader>
                <DialogPanel>
                    <ul className="-my-1">
                        {ENTRY_GROUPS[role].flat().map((id) => {
                            const Icon = entryIcon(id);
                            const isPicked = picked.includes(id);
                            const inputId = `${baseId}-${id}`;

                            return (
                                <li key={id}>
                                    <label
                                        className="has-disabled:text-muted-foreground flex min-h-9 cursor-pointer items-center gap-3 text-sm has-disabled:cursor-default pointer-coarse:min-h-11"
                                        htmlFor={inputId}
                                    >
                                        <Icon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                                        <span className="min-w-0 flex-1">{names[id]}</span>
                                        <Checkbox
                                            checked={isPicked}
                                            disabled={isFull && !isPicked}
                                            id={inputId}
                                            onCheckedChange={(checked) => pick(id, checked === true)}
                                        />
                                    </label>
                                </li>
                            );
                        })}
                    </ul>
                </DialogPanel>
                <DialogFooter>
                    <p aria-live="polite" className="text-muted-foreground me-auto self-center text-xs tabular-nums" role="status">
                        {t`${picked.length} of ${MAX_QUICK_ENTRIES} picked`}
                    </p>
                    <Button onClick={() => onOpenChange(false)} type="button">
                        {t`Done`}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export default QuickEntriesDialog;
