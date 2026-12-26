import { useLingui } from "@lingui/react/macro";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import type { FC } from "react";

interface TurnOffForGoodDialogProps {
    isSaving: boolean;
    onConfirm: () => Promise<void>;
    onOpenChange: (open: boolean) => void;
    open: boolean;
}

/** Asked before a rule is switched off in an organization without Team: with Team that is one click to undo, here it cannot be undone. */
const TurnOffForGoodDialog: FC<TurnOffForGoodDialogProps> = ({ isSaving, onConfirm, onOpenChange, open }) => {
    const { t } = useLingui();

    return (
        <ConfirmDialog
            confirmLabel={t`Turn off`}
            description={t`Your organization is not on the Team plan, so you cannot turn it on again until it has Team.`}
            destructive
            loading={isSaving}
            onConfirm={async () => {
                await onConfirm();
                onOpenChange(false);
            }}
            onOpenChange={onOpenChange}
            open={open}
            title={t`Turn this off?`}
        />
    );
};

export default TurnOffForGoodDialog;
