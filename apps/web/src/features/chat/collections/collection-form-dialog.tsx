import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { DialogAction } from "@neore/ui/components/dialog-action";
import { Input } from "@neore/ui/components/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@neore/ui/components/responsive-dialog";
import type { FC, FormEvent } from "react";
import { useId, useState } from "react";

import ThreadTagColorPicker from "@/features/chat/tags/thread-tag-color-picker";
import type { ThreadTagColor } from "@/features/chat/tags/thread-tag-logic";

import { COLLECTION_NAME_MAX_LENGTH } from "./collection-limits";

interface CollectionFormDialogProps {
    /** Present when the collection is made now: it asks for a colour too. A rename keeps the colour (the menu has its own). */
    color?: ThreadTagColor;
    initialName: string;
    isPending: boolean;
    onOpenChange: (open: boolean) => void;
    onSubmit: (name: string, color: ThreadTagColor) => void;
    title: string;
}

/** A collection's name, and for a new one its colour. Mounted for one use: its draft starts from `initialName`. */
const CollectionFormDialog: FC<CollectionFormDialogProps> = ({ color, initialName, isPending, onOpenChange, onSubmit, title }) => {
    const { t } = useLingui();
    const nameId = useId();
    const [name, setName] = useState(initialName);
    const [chosen, setChosen] = useState<ThreadTagColor>(color ?? "blue");
    const trimmed = name.trim();

    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();

        if (trimmed.length > 0 && !isPending) {
            onSubmit(trimmed, chosen);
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
