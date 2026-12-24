import { useLingui } from "@lingui/react/macro";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";

import HistoryList from "./history-list";

/** One chat's events: its owner sees all of them, anyone else the ones they are part of. */
const ThreadHistoryDialog = ({ onOpenChange, open, threadId }: { onOpenChange: (open: boolean) => void; open: boolean; threadId: string }) => {
    const { t } = useLingui();

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{t`Sharing history`}</DialogTitle>
                    <DialogDescription>{t`Who changed access to this chat.`}</DialogDescription>
                </DialogHeader>
                <DialogPanel>{open && <HistoryList scope={{ threadId, view: "thread" }} showItem={false} />}</DialogPanel>
            </DialogContent>
        </Dialog>
    );
};

export default ThreadHistoryDialog;
