import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { DialogAction } from "@neore/ui/components/dialog-action";
import type { IconName } from "@neore/ui/components/icon-picker";
import { IconPicker } from "@neore/ui/components/icon-picker";
import { Input } from "@neore/ui/components/input";
import LucideIconByName from "@neore/ui/components/lucide-icon-by-name";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { PlusIcon } from "@phosphor-icons/react";
import type { FC, FormEvent } from "react";
import { useId, useState } from "react";

import ThreadTagColorPicker from "@/features/chat/tags/thread-tag-color-picker";
import type { ThreadTagColor } from "@/features/chat/tags/thread-tag-logic";

import { COLLECTION_NAME_MAX_LENGTH } from "./collection-limits";

interface CollectionFormDialogProps {
    /** Present when the collection is made now: it asks for a colour too. An edit keeps the colour (the menu has its own). */
    color?: ThreadTagColor;
    initialIcon?: string;
    initialName: string;
    isPending: boolean;
    onOpenChange: (open: boolean) => void;
    onSubmit: (name: string, color: ThreadTagColor, icon: string | undefined) => void;
    title: string;
}

/** A collection's name and icon, and for a new one its colour. Mounted for one use: its draft starts from `initialName`. */
const CollectionFormDialog: FC<CollectionFormDialogProps> = ({ color, initialIcon, initialName, isPending, onOpenChange, onSubmit, title }) => {
    const { t } = useLingui();
    const nameId = useId();
    const [name, setName] = useState(initialName);
    const [chosen, setChosen] = useState<ThreadTagColor>(color ?? "blue");
    const [icon, setIcon] = useState(initialIcon);
    const iconLabelId = useId();
    const trimmed = name.trim();

    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();

        if (trimmed.length > 0 && !isPending) {
            onSubmit(trimmed, chosen, icon);
        }
    };

    return (
        <Dialog onOpenChange={onOpenChange} open>
            <DialogContent className="sm:max-w-sm">
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                </DialogHeader>
                <form className="flex flex-col gap-3" onSubmit={submit}>
                    <div className="flex flex-col gap-1.5">
                        <label className="text-sm font-medium" htmlFor={nameId}>
                            {t`Name`}
                        </label>
                        <Input
                            autoFocus
                            id={nameId}
                            maxLength={COLLECTION_NAME_MAX_LENGTH}
                            onChange={(event) => setName(event.target.value)}
                            placeholder={t`e.g. Release`}
                            value={name}
                        />
                    </div>
                    <div aria-labelledby={iconLabelId} className="flex flex-col gap-1.5" role="group">
                        <span className="text-sm font-medium" id={iconLabelId}>
                            {t`Icon`}
                        </span>
                        <div className="flex items-center gap-2">
                            <IconPicker onValueChange={setIcon} value={icon as IconName | undefined}>
                                <Button
                                    aria-label={icon === undefined ? t`Choose an icon` : t`Change icon: ${icon}`}
                                    className="size-9 p-0"
                                    type="button"
                                    variant="outline"
                                >
                                    {icon === undefined ? (
                                        <PlusIcon aria-hidden="true" className="size-4" />
                                    ) : (
                                        <LucideIconByName className="size-4" name={icon} />
                                    )}
                                </Button>
                            </IconPicker>
                            {icon !== undefined && (
                                <Button onClick={() => setIcon(undefined)} size="sm" type="button" variant="ghost">
                                    {t`Remove icon`}
                                </Button>
                            )}
                        </div>
                    </div>
                    {color !== undefined && (
                        <ThreadTagColorPicker label={t`Color for the new collection`} name="collection-color-new" onChange={setChosen} value={chosen} />
                    )}
                    <DialogFooter>
                        <Button onClick={() => onOpenChange(false)} type="button" variant="outline">
                            {t`Cancel`}
                        </Button>
                        <DialogAction disabled={trimmed.length === 0 || isPending} type="submit">
                            {t`Save`}
                        </DialogAction>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
};

export default CollectionFormDialog;
