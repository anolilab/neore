import { useLingui } from "@lingui/react/macro";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@neore/ui/components/dialog";

import SecondFactorCodeForm from "./second-factor-code-form";

/** Asks for a code in the sign-in already open, for something that needs the second factor proved now. */
const ConfirmSecondFactorDialog = ({
    description,
    onConfirmed,
    onOpenChange,
    open,
}: {
    description: string;
    onConfirmed: () => Promise<void> | void;
    onOpenChange: (open: boolean) => void;
    open: boolean;
}) => {
    const { t } = useLingui();

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogContent className="sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>{t`Confirm it's you`}</DialogTitle>
                    <DialogDescription>{description}</DialogDescription>
                </DialogHeader>
                <SecondFactorCodeForm onConfirmed={onConfirmed} />
            </DialogContent>
        </Dialog>
    );
};

export default ConfirmSecondFactorDialog;
